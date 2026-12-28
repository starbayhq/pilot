<script lang="ts">
  import { onMount } from 'svelte';
  import type { McpServerView } from '@starbayhq/pilot-core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { finishMcpEntry, readMcpInput, type McpDraft } from './mcp-entry';
  import { confirmPasskey, passkeyError } from './passkey';
  import Icon from './Icon.svelte';
  import MessageActions from './MessageActions.svelte';

  let { ready, servers, passkeyMode, reload, done, cancel, dirty = $bindable() }: {
    /** A ready entry asks for less than the field that takes anything. */
    ready?: 'discourse';
    servers: McpServerView[];
    passkeyMode: boolean;
    reload: () => Promise<void>;
    done: (name: string) => void;
    cancel: () => void;
    dirty: boolean;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  let text = $state('');
  let problem = $state('');
  let drafts = $state<(McpDraft & { skip?: boolean; error?: string })[]>([]);
  let chosen = $derived(drafts.filter(draft => !draft.skip));
  let unfilled = $derived(chosen.some(draft => draft.fields.some(field => field.hint && !field.value.trim())));
  let field: HTMLTextAreaElement | undefined = $state();
  let site = $state('');
  let write = $state(false);
  let signIn = $state.raw<{ url: string; code: string; name: string }>();
  let busy = $state(false);
  let error = $state('');
  $effect(() => { dirty = !!(text.trim() || site.trim()) && !signIn; });

  function understand() {
    const result = readMcpInput(text);
    // A pasted JSON leaves the field at its last lines. Show its start beside what Pilot understood.
    if (!drafts.length && typeof result !== 'string') field!.scrollTop = 0;
    [drafts, problem] = typeof result === 'string' ? [[], result] : [result, ''];
    error = '';
  }

  async function send<T>(path: string, data: unknown) {
    if (passkeyMode) await confirmPasskey({ mcp: true }, () => true);
    return api<T>(path, 'POST', data);
  }

  async function add() {
    busy = true;
    error = '';
    let added = '';
    for (const draft of [...chosen]) {
      if (servers.some(server => server.name === draft.name)) { draft.error = 'This name is taken. Choose another one.'; continue; }
      try {
        await send('mcp/servers', { name: draft.name, entry: finishMcpEntry($state.snapshot(draft)) });
        added = draft.name;
        draft.skip = true;
      } catch (e) {
        if (handleUnauthorized(e)) return;
        draft.error = passkeyError(e);
      }
    }
    busy = false;
    if (added && !chosen.length) done(added);
    else if (added) await reload();
  }

  async function connect() {
    busy = true;
    error = '';
    try { signIn = await send('mcp/discourse', { site: /^https?:\/\//i.test(site.trim()) ? site.trim() : 'https://' + site.trim(), write }); }
    catch (e) { if (!handleUnauthorized(e)) error = passkeyError(e); }
    finally { busy = false; }
  }

  // The forum tells Pilot when the owner has approved. Until then the server waits for the sign-in.
  onMount(() => {
    const timer = setInterval(() => { if (signIn) void reload(); }, 2000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    const server = signIn && servers.find(item => item.name === signIn!.name);
    if (server && server.state !== 'signin') done(server.name);
  });
</script>

{#if signIn}
  <p>Open your forum, sign in there and approve Pilot. Pilot never sees your password.</p>
  <a class="continue" href={signIn.url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open {new URL(signIn.url).host} <Icon name="external"/></a>
  <p>If the forum asks for a code, give it this one:</p>
  <div class="code"><code>{signIn.code}</code><MessageActions text={signIn.code}/></div>
  <p role="status">Waiting for you on the forum…</p>
  <div class="actions"><button type="button" onclick={cancel}>Finish later</button></div>
{:else if ready}
  <form onsubmit={event => { event.preventDefault(); void connect(); }}>
    <fieldset disabled={busy}>
      <p>Pilot searches and reads your forum with your own account. You sign in on the forum, so nobody has to create a key.</p>
      <label>Forum address
        <input bind:value={site} required inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://forum.example.com">
      </label>
      <label class="option"><input type="checkbox" bind:checked={write} aria-describedby="mcp-write-hint">Let Pilot write posts</label>
      <p id="mcp-write-hint" class="metadata">Pilot asks you each time before it posts or changes something.</p>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="actions">
        <button type="button" onclick={cancel}>Cancel</button>
        <button class="primary">{busy ? 'Asking the forum…' : 'Connect'}</button>
      </div>
    </fieldset>
  </form>
{:else}
  <form onsubmit={event => { event.preventDefault(); void add(); }}>
    <fieldset disabled={busy}>
      <label for="mcp-paste">Web address, command or JSON</label>
      <p id="mcp-paste-hint">Paste what the server’s page tells you to use. Pilot shows what it understood before it adds anything.</p>
      <textarea id="mcp-paste" bind:this={field} bind:value={text} oninput={understand} rows="3" aria-describedby="mcp-paste-hint mcp-understood"
        autocapitalize="off" autocomplete="off" spellcheck="false"
        placeholder={'https://mcp.example.com/mcp\nnpx -y @example/mcp --site https://forum.example\n{ "mcpServers": { … } }'}></textarea>
      <div id="mcp-understood" aria-live="polite">
        {#if text.trim() && problem}<p>{problem}</p>{/if}
        {#each drafts as draft, index (index)}
          {const program = $derived('command' in draft.entry)}
          <fieldset class="understood">
            <legend>{program ? 'Program' : 'Web server'}</legend>
            {#if drafts[1]}<label class="option"><input type="checkbox" bind:checked={() => !draft.skip, add => draft.skip = !add}>Add this server</label>{/if}
            <code>{'command' in draft.entry ? [draft.entry.command, ...draft.entry.args].join(' ') : draft.entry.url}</code>
            {#if program}<p>Pilot will run this program on the machine where Pilot runs. Add it only if you trust where it comes from.</p>{/if}
            <label>Name
              <input bind:value={draft.name} oninput={() => draft.error = ''} disabled={draft.skip} required pattern="[A-Za-z0-9_\-]+" maxlength="64"
                autocapitalize="off" autocomplete="off" spellcheck="false" title="Letters, digits, hyphens and underscores">
            </label>
            {#each draft.fields as field (field.list + field.key)}
              <label><span>{field.label}{#if field.prefix.trim()}<small> after “{field.prefix.trim()}”</small>{/if}</span>
                <input type={field.hint ? 'password' : 'text'} bind:value={field.value} disabled={draft.skip} required={!!field.hint} placeholder={field.hint}
                  autocapitalize="off" autocomplete="off" spellcheck="false">
              </label>
            {/each}
            {#if draft.error}<p class="error" role="alert">{draft.error}</p>{/if}
          </fieldset>
        {/each}
      </div>
      <div class="actions">
        <button type="button" onclick={cancel}>Cancel</button>
        <button class="primary" disabled={!chosen.length || unfilled}>{busy ? 'Adding…' : chosen.length > 1 ? 'Add ' + chosen.length + ' servers' : 'Add server'}</button>
      </div>
    </fieldset>
  </form>
{/if}

<style>
  p { margin:.4rem 0 0; color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; }
  .error { color:var(--danger); }
  fieldset { display:grid; gap:.7rem; margin:.7rem 0 0; padding:0; border:0; min-width:0; }
  fieldset p { margin:-.4rem 0 0; }
  label { display:grid; gap:.35rem; font-size:.8rem; font-weight:600; }
  label small { color:var(--muted); font-weight:400; }
  input:not([type=checkbox]),textarea { width:100%; min-width:0; padding:.5rem .65rem; border-color:var(--control-border);
    background:var(--pilot-background); font:400 .875rem/1.45 var(--pilot-font); }
  textarea { resize:vertical; min-height:4.6rem; font-family:var(--pilot-font-mono); font-size:.8rem; }
  .option { display:flex; align-items:center; gap:.55rem; cursor:pointer; font-size:.84rem; font-weight:550; }
  .option input { flex:none; width:1rem; height:1rem; margin:0; accent-color:var(--pilot-accent); }
  fieldset .metadata { margin:-.6rem 0 0 1.55rem; }
  #mcp-understood { display:grid; gap:.7rem; }
  #mcp-understood:empty { display:none; }
  #mcp-understood > p { margin:-.4rem 0 0; }
  .understood { margin:0; padding:.2rem .85rem .85rem; border:1px solid var(--control-border); background:var(--surface); }
  .understood:has(input[type=checkbox]:not(:checked)) > :not(.option,legend) { opacity:.55; }
  legend { padding:0 .35rem; margin-inline-start:-.35rem; font-size:.74rem; font-weight:650; }
  code { font-size:.78rem; line-height:1.5; overflow-wrap:anywhere; }
  .actions { display:flex; gap:.5rem; margin-top:.2rem; }
  button,.continue { font-size:.8rem; }
  .continue { display:inline-flex; align-items:center; gap:.4rem; margin:.8rem 0 .5rem; padding:.6rem .85rem; background:var(--pilot-accent); color:var(--palette-on); text-decoration:none; font-weight:600; }
  .code { display:flex; align-items:center; gap:.5rem; margin:.3rem 0 .6rem; }
  .code code { font-size:1.15rem; font-weight:600; letter-spacing:.06em; }
  .continue + p,.code + p { margin-top:.6rem; }
  [role=status] + .actions { margin-top:.9rem; }
  @media (pointer:coarse) {
    input:not([type=checkbox]),textarea { font-size:1rem; }
    .option,.continue { min-height:44px; }
  }
</style>
