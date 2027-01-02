<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { visibleArguments } from '@starbayhq/pilot-core/contracts';
  import type { McpServerView } from '@starbayhq/pilot-core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { commandLine, discourseHint, finishMcpEntry, logbookAddress, readMcpInput, type McpDraft } from './mcp-entry';
  import { confirmPasskey, passkeyError } from './passkey';

  let { logbook, servers, unconfined, passkeyMode, current, reload, done, cancel, dirty = $bindable() }: {
    logbook: boolean;
    servers: McpServerView[];
    unconfined?: boolean;
    passkeyMode: boolean;
    current: () => boolean;
    reload: () => Promise<void>;
    done: (name: string) => void;
    cancel: () => void;
    dirty: boolean;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  let text = $state('');
  let key = $state('');
  const url = $derived(logbook && logbookAddress(text));
  let problem = $state('');
  let drafts = $state<(McpDraft & { skip?: boolean; error?: string })[]>([]);
  let suggested: string | undefined, renamed: string | undefined, afterScheme = '';
  let chosen = $derived(drafts.filter(draft => !draft.skip));
  let unfilled = $derived(chosen.some(draft => draft.fields.some(field => field.hint && !field.value.trim())));
  let field: HTMLTextAreaElement | undefined = $state();
  let busy = $state(false);
  $effect(() => { dirty = !!(text.trim() || key); });

  let termLlm = $state(false), reading = $state(false), unread = $state('');
  onMount(() => { if (!logbook) api<{ found: boolean }>('mcp/term-llm').then(({ found }) => { termLlm = found; }, () => {}); });
  async function readTermLlm() {
    reading = true;
    unread = '';
    try {
      // The file can hold secrets.
      if (passkeyMode) await confirmPasskey({ mcp: true }, current);
      if (!current()) return;
      ({ text } = await api<{ text: string }>('mcp/term-llm', 'POST'));
      understand();
    } catch (e) {
      if (handleUnauthorized(e)) return;
      unread = passkeyError(e);
    } finally { reading = false; }
    await tick();
    field?.setSelectionRange(0, 0);
    field?.focus();
  }

  function understand() {
    if (logbook) {
      problem = key.includes('${') ? 'Paste the key itself, without an environment variable.'
        : key && text.trim() && !url ? 'Enter a web address like https://notes.example.com.' : '';
      drafts = url && key.trim() && !problem
        ? [{ name: 'logbook', entry: { url, headers: { Authorization: 'Bearer ' + key.trim() } }, fields: [] }] : [];
      return;
    }
    const input = text.trim(), result = readMcpInput(input);
    if (/^https?:\/\/\S+$/i.test(input) && typeof result !== 'string') {
      afterScheme = input.slice(input.indexOf('//') + 2);
      suggested = result[0].name;
      result[0].name = renamed ?? suggested;
    } else {
      suggested = undefined;
      // The owner can retype the whole URL starting with “h”, or just replace the scheme.
      const scheme = input && ('https'.startsWith(input.toLowerCase()) || /^https?:/i.test(input));
      if (!scheme && (/\s/.test(input) || !input.endsWith(afterScheme))) renamed = undefined;
    }
    // A pasted JSON leaves the field at its last lines. Show its start beside what Pilot understood.
    if (!drafts.length && typeof result !== 'string') field!.scrollTop = 0;
    [drafts, problem] = typeof result === 'string' ? [[], result] : [result, discourseHint(input) ?? ''];
  }

  async function add() {
    busy = true;
    let added = '';
    for (const draft of [...chosen]) {
      if (servers.some(server => server.name === draft.name)) { draft.error = 'This name is taken. Choose another one.'; continue; }
      try {
        if (passkeyMode) await confirmPasskey({ mcp: true }, current);
        if (!current()) return;
        await api('mcp/servers', 'POST', { name: draft.name, entry: finishMcpEntry($state.snapshot(draft)) });
        if (!current()) return; // Don't start another add after Settings closed.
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
</script>

<form onsubmit={event => { event.preventDefault(); void add(); }}>
  <fieldset disabled={busy || reading}>
    <!-- Browsers ignore "off" for passwords and could fill in Pilot's own access token. -->
    {#if logbook}
      <label>Logbook address
        <input bind:value={text} oninput={understand} inputmode="url" required placeholder="https://notes.example.com"
          aria-describedby="logbook-address" autocapitalize="off" autocomplete="off" spellcheck="false">
      </label>
      <p id="logbook-address">{#if url}Pilot connects to <strong>{url}</strong>{:else}Use the address where you open Logbook.{/if}</p>
      <label>Agent key
        <input type="password" bind:value={key} oninput={understand} required aria-describedby="logbook-key" autocomplete="new-password">
      </label>
      <p id="logbook-key">Make a key in Logbook under <strong>Settings → Agents</strong>. Saving passages needs search, read and write access.</p>
      <p>Your model provider sees the notes the agent reads.</p>
      {#if problem || drafts[0]?.error}<p class="error" role="alert">{problem || drafts[0].error}</p>{/if}
    {:else}
      <label for="mcp-paste">Web address, command or JSON</label>
      <p id="mcp-paste-hint">Paste what the server’s page tells you to use, or type a name such as Linear or Notion. Pilot shows what it understood before it adds anything.</p>
      <textarea id="mcp-paste" bind:this={field} bind:value={text} oninput={understand} rows="3" aria-describedby="mcp-paste-hint mcp-understood"
        autocapitalize="off" autocomplete="off" spellcheck="false"
        placeholder={'https://mcp.example.com/mcp\nnpx -y @example/mcp --site https://forum.example\n{ "mcpServers": { … } }'}></textarea>
      {#if termLlm && !text.trim()}
        <div class="actions"><button type="button" onclick={readTermLlm}>Use the servers from term-llm</button></div>
        {#if unread}<p class="error" role="alert">{unread}</p>{/if}
      {/if}
      <div id="mcp-understood" aria-live="polite">
        {#if text.trim() && problem}<p>{problem}</p>{/if}
        {#each drafts as draft, index (index)}
          {const program = $derived('command' in draft.entry)}
          <fieldset class="understood">
            <legend>{program ? 'Program' : 'Web server'}</legend>
            {#if drafts[1]}<label class="option"><input type="checkbox" bind:checked={() => !draft.skip, add => draft.skip = !add}>Add this server</label>{/if}
            {#if draft.entry.enabled === false}<p>This server will stay turned off.</p>{/if}
            {#if 'command' in draft.entry && draft.entry.cwd}<p>This program can read and change files in <code>{visibleArguments(JSON.stringify(draft.entry.cwd)).arguments}</code>.</p>{/if}
            <code class="exact">{commandLine(draft)}</code>
            {const own = $derived(JSON.stringify([draft.entry, draft.fields]).match(/\$\{[A-Za-z_]\w*\}/g))}
            {#if own}<p>Pilot fills in {[...new Set(own)].join(', ')} from its own environment. Add it only if this server may have that value.</p>{/if}
            {#if program}<p>Pilot will run this program on the machine where Pilot runs. Add it only if you trust where it comes from.{#if unconfined}{' '}On this system it can read everything that Pilot can, such as your chats and keys.{/if}</p>{/if}
            <label>Name
              <input bind:value={draft.name} oninput={() => {
                draft.error = '';
                if (suggested) renamed = draft.name === suggested ? undefined : draft.name;
              }} disabled={draft.skip} required pattern="[A-Za-z0-9_\-]+" maxlength="64"
                autocapitalize="off" autocomplete="off" spellcheck="false" title="Letters, digits, hyphens and underscores">
            </label>
            {#each draft.fields as field, at (at)}
              <label><span>{field.label}{#if field.prefix.trim()}{' '}<small>after “{field.prefix.trim()}”</small>{/if}{#if field.suffix.trim()}{' '}<small>before “{field.suffix.trim()}”</small>{/if}</span>
                <input type={field.hint ? 'password' : 'text'} bind:value={field.value} disabled={draft.skip} required={!!field.hint} placeholder={field.hint}
                  autocapitalize="off" autocomplete={field.hint ? 'new-password' : 'off'} spellcheck="false">
              </label>
            {/each}
            {#if draft.error}<p class="error" role="alert">{draft.error}</p>{/if}
          </fieldset>
        {/each}
      </div>
    {/if}
    <div class="actions">
      <button type="button" onclick={cancel}>Cancel</button>
      <button class="primary" disabled={!chosen.length || unfilled}>{busy ? 'Adding…' : logbook ? 'Connect' : chosen.length > 1 ? 'Add ' + chosen.length + ' servers' : 'Add server'}</button>
    </div>
  </fieldset>
</form>

<style>
  #mcp-understood { display:grid; gap:.7rem; }
  #mcp-understood:empty { display:none; }
  .understood { margin:0; padding:.2rem .85rem .85rem; border:1px solid var(--control-border); background:var(--surface); }
  .understood code { white-space:pre-wrap; }
  .understood:has(input[type=checkbox]:not(:checked)) > :not(.option,legend) { opacity:.55; }
  legend { padding:0 .35rem; margin-inline-start:-.35rem; font-size:.74rem; font-weight:650; }
  .understood legend + p { margin-top:0; }
</style>
