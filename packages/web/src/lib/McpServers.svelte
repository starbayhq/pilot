<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { McpServerView, McpState } from '@starbayhq/pilot-core/contracts';
  import { api, ApiError, controlTimeout, getUnauthorizedHandler, setUnauthorizedHandler, Unreachable } from './api';
  import { confirmDiscard } from './lazy-dialog';
  import { confirmPasskey, passkeyError } from './passkey';
  import Icon from './Icon.svelte';
  import McpAdd from './McpAdd.svelte';
  import McpSignIn from './McpSignIn.svelte';
  import './mcp.css';

  let { adding, passkeyMode, dirty = $bindable(), removing = $bindable() }: {
    adding: boolean; passkeyMode: boolean; dirty: boolean; removing: boolean;
  } = $props();

  const states: Record<McpState, { icon: 'check' | 'dots' | 'alert' | 'minus'; label: string }> = {
    ready: { icon: 'check', label: 'Ready' },
    starting: { icon: 'dots', label: 'Starting…' },
    down: { icon: 'alert', label: 'Not reachable' },
    denied: { icon: 'alert', label: 'Access refused' },
    signin: { icon: 'alert', label: 'Sign-in needed' },
    failed: { icon: 'alert', label: 'Could not start' },
    off: { icon: 'minus', label: 'Turned off' }
  };
  const titles = { list: 'MCP servers', add: 'Add an MCP server' };
  const few = 8;

  let servers = $state.raw<McpServerView[]>();
  let unconfined = $state<boolean>();
  // svelte-ignore state_referenced_locally
  let view = $state<keyof typeof titles>(adding ? 'add' : 'list');
  let busy = $state(false);
  type Feedback = { role: 'status' | 'alert'; text: string; name?: string };
  let feedback = $state<Feedback>();
  let loadError = $state('');
  const unconfirmed = new SvelteSet<string>();
  let reads = 0, applied = 0;
  let opened = $state<Record<string, boolean>>({});
  let allTools = $state<Record<string, true>>({});
  let section: HTMLElement;
  let timer: ReturnType<typeof setTimeout>;

  // Settings can already be closed while its close event is still waiting to unmount this list.
  const current = () => !!section?.closest('dialog:modal');
  const unauthorized = getUnauthorizedHandler();
  const handleUnauthorized = setUnauthorizedHandler(error => !current() || unauthorized(error));

  // Several rows can be waiting for a client ID at the same time.
  const clientEdits = $state<Record<string, boolean>>({});
  $effect(() => { if (view === 'list') dirty = Object.values(clientEdits).some(Boolean); });

  async function load() {
    if (!current()) return;
    // A poll can overlap a change. Accept each answer until a newer one has arrived.
    const id = ++reads;
    let poll;
    clearTimeout(timer);
    try {
      const list = await api<{ servers: McpServerView[]; unconfined?: true }>('mcp/servers');
      if (id < applied || !current()) return;
      ({ servers, unconfined } = list);
      loadError = '';
      if (feedback?.name && unconfirmed.has(feedback.name)) feedback = undefined;
      unconfirmed.clear();
      // A first install can take a minute.
      poll = servers.some(server => server.state === 'starting');
    } catch (e) {
      if (id < applied || handleUnauthorized(e)) return;
      loadError = passkeyError(e);
    }
    applied = id;
    clearTimeout(timer);
    if (poll) timer = setTimeout(load, 2000);
  }
  onMount(() => {
    // The way back from a sign-in opens the server that the owner left for.
    try {
      opened = { [sessionStorage.getItem('pilot.mcp-sign-in') ?? '']: true };
      sessionStorage.removeItem('pilot.mcp-sign-in');
    } catch { /* Storage is optional. */ }
    void load();
    if (adding) section.querySelector('textarea')?.focus();
    return () => clearTimeout(timer);
  });

  async function show(next: typeof view, name = '') {
    if (view === 'list' && !confirmDiscard(dirty) || !current()) return;
    dirty = false;
    view = next;
    opened = { [name]: true };
    feedback = name ? { role: 'status', text: 'Added ' + name + '. Once it is ready, chats with web access can use its tools from the next message.' } : undefined;
    if (next === 'list') await load();
    await tick();
    if (view !== next || section?.contains(document.activeElement)) return;
    section?.querySelector<HTMLElement>(name ? '[open] > summary' : next === 'list' ? 'h3' : 'textarea')?.focus();
  }

  /** `confirm`: the change gives the server more access, so a passkey confirms it. */
  async function act({ name }: McpServerView, request: (path: string) => Promise<unknown>, done = '', confirm = false) {
    busy = true;
    feedback = undefined;
    let result: Feedback | undefined = done ? { role: 'status', text: done } : undefined;
    try {
      if (confirm && passkeyMode) await confirmPasskey({ mcp: true }, current);
      if (!current()) return;
      await request('mcp/servers/' + encodeURIComponent(name));
    } catch (e) {
      if (handleUnauthorized(e)) return;
      result = { role: 'alert', text: passkeyError(e) };
    }
    // A poll or Back to servers can still have a list from before this change.
    applied = reads + 1;
    // Show an unconfirmed revocation as soon as the server disappears, even on a slow refresh.
    feedback = result && { ...result, name };
    if (!servers?.some(server => server.name === name)) { await tick(); section?.querySelector('h3')?.focus(); }
    await load();
    busy = false;
  }

  async function remove({ name, kind }: McpServerView) {
    // A list from before the removal must not bring the server back.
    clearTimeout(timer);
    applied = reads + 1;
    let warning;
    removing = true;
    try { await api('mcp/servers/' + encodeURIComponent(name), 'DELETE', undefined, controlTimeout()); }
    catch (e) {
      if (e instanceof Unreachable && kind === 'web') {
        throw new Unreachable(e, 'Could not confirm removal of ' + name + '. Check your account settings on the service and revoke Pilot’s access if it’s still listed.');
      }
      // It may already be gone. Pilot reports failed revocation after local removal.
      if (!(e instanceof ApiError) || e.status !== 404 && e.status !== 502) throw e;
      if (e.status === 502) warning = e;
    } finally { removing = false; }
    servers = servers?.filter(row => row.name !== name);
    loadError = '';
    if (warning) throw warning;
  }

  async function patch(server: McpServerView, change: object, confirm: boolean) {
    let unanswered = false;
    await act(server, async path => {
      unanswered = true;
      const saved = await api<McpServerView>(path, 'PATCH', change);
      unanswered = false;
      // PATCH returns the whole row. Keep it even if refreshing the list fails.
      servers = servers?.map(row => row.name === saved.name ? saved : row);
    }, '', confirm);
    if (unanswered && loadError) unconfirmed.add(server.name);
  }

  // Even a refresh can replace this row's unfinished sign-in while Pilot reads the tools.
  async function restart(server: McpServerView, change?: { enabled?: boolean; offline?: boolean; approval?: 'never' | null }) {
    if (!confirmDiscard(clientEdits[server.name] === true)) return;
    if (!change) return act(server, path => api(path + '/refresh', 'POST'), 'Pilot is reading the tools of ' + server.name + ' again.');
    if (change.approval && !window.confirm('Let Pilot use every tool of ' + server.name + ' without asking you?')) return;
    await patch(server, change, !!(change.enabled || change.offline || change.approval));
  }
</script>

<section class="mcp" aria-labelledby="mcp-title" aria-busy={busy} bind:this={section}>
  <h3 id="mcp-title" tabindex="-1">{titles[view]}</h3>
  {#if view === 'add'}
    <McpAdd servers={servers ?? []} {unconfined} {passkeyMode} {current} reload={load} bind:dirty
      done={name => void show('list', name)} cancel={() => { if (confirmDiscard(dirty)) void show('list'); }}/>
  {:else}
    {#if feedback && !servers?.some(row => row.name === feedback?.name)}
      <p class={{ error: feedback.role === 'alert' }} role={feedback.role} {@attach el => el.scrollIntoView({ block: 'center' })}>{feedback.text}</p>
    {/if}
    <p>An MCP server gives Pilot tools for your notes, mail or tickets. Logbook and Discourse connect under <strong>Add-ons</strong>. Chats without web access keep only the servers you choose.</p>
    {#if servers}
      <div class="actions">
        <button type="button" class="primary" disabled={busy} onclick={() => show('add')}><Icon name="plus"/> Add a server</button>
      </div>
      {#if !servers.length}<p class="empty">No server yet.</p>{/if}
      {#each servers as server (server.name)}
        {const { name, state, message } = $derived(server)}
        {const unknown = $derived(unconfirmed.has(name))}
        {const tools = $derived(unknown ? [] : server.tools.toSorted((a, b) => +b.asks - +a.asks))}
        {const asking = $derived(tools.filter(tool => tool.asks).length)}
        {const own = $derived(server.source === 'settings' && !unknown)}
        <details bind:open={opened[name]} class={state}>
          <summary>
            <span class="mark"><Icon name={states[state].icon}/></span>
            <span class="title"><strong>{name}</strong>
              <span>{unknown ? 'Settings unconfirmed' : [states[state].label,
                ...tools.length ? [tools.length + (tools.length === 1 ? ' tool' : ' tools'),
                server.approval === 'never' ? 'never asks' : (asking || 'none') + (asking === 1 ? ' asks first' : ' ask first')] : [], ...server.source === 'file' ? ['from Pilot’s configuration'] : []].join(' · ')}</span>
            </span>
            <span class="caret"><Icon name="chevron"/></span>
          </summary>
          <div class="body">
            {#if message}
              <p class={['message', { problem: state !== 'signin' }]}>{message}</p>
            {:else if state === 'starting' && server.kind === 'program'}<p role="status">A first start can take a minute while the program is installed.</p>{/if}
            {#if state === 'signin'}<McpSignIn {name} {passkeyMode} {current} disabled={busy || unknown} bind:dirty={clientEdits[name]}/>{/if}
            <h4>{server.kind === 'program' ? 'Program on Pilot’s machine' : 'Web address'}</h4>
            <code>{server.target}</code>
            {#if server.unconfined}<p>On this system it can read everything that Pilot can, such as your chats and keys.</p>{/if}
            {#if server.secrets?.length}<p>Pilot keeps {server.secrets.join(', ')} for it and never shows {server.secrets.length === 1 ? 'it' : 'them'} again.</p>{/if}
            {#if own}
              <label class="option">
                <input type="checkbox" checked={server.approval !== 'never'} disabled={busy} aria-describedby={'mcp-ask-' + name}
                  onchange={({ currentTarget: box }) => restart(server, { approval: box.checked ? null : 'never' })
                    .then(() => box.checked = server.approval !== 'never')}>Ask before changes
              </label>
              <p id={'mcp-ask-' + name} class="metadata">
                {server.approval === 'never' ? 'Pilot can use every tool on this server without asking, including tools that change data.'
                  : 'Pilot asks before each call, even in YOLO mode, unless the server says the tool only reads'
                    + (server.addonAsks ? ' or its add-on lets the call through.' : '.')}
              </p>
              <label class="option">
                <input type="checkbox" checked={!!server.offline} disabled={busy} aria-describedby={'mcp-offline-' + name}
                  onchange={({ currentTarget: box }) => restart(server, { offline: box.checked })
                    .then(() => box.checked = !!server.offline)}>Keep in chats without web access
              </label>
              <p id={'mcp-offline-' + name} class="metadata">For a server on your own machine or network. Leave it off for one that reaches the web.</p>
            {:else if !unknown}
              <p>This server is set in the file that <code>[mcp] config</code> names in Pilot’s configuration. Change it there, then restart Pilot.</p>
            {/if}
            {#if tools.length}
              <h4>Tools</h4>
              <ul>
                {#each allTools[name] ? tools : tools.slice(0, few) as tool (tool.name)}
                  <li><strong>{tool.title || tool.name}</strong>{#if tool.asks}<small>asks first</small>{/if}
                    {#if tool.description}<span>{tool.description}</span>{/if}</li>
                {/each}
              </ul>
              {#if tools.length > few && !allTools[name]}
                <button type="button" onclick={() => allTools[name] = true}>Show all {tools.length} tools</button>
              {/if}
            {/if}
            <div class="actions">
              {#if !unknown}
                <button type="button" disabled={busy || state === 'off'} onclick={() => restart(server)}>Read again</button>
              {/if}
              {#if own}<button type="button" disabled={busy} onclick={() => restart(server, { enabled: state === 'off' })}>{state === 'off' ? 'Turn on' : 'Turn off'}</button>{/if}
              {#if own}
                <button type="button" class="delete" disabled={busy} onclick={() => {
                  if (window.confirm('Remove ' + name + '? Pilot forgets its address and its keys' +
                    (server.kind === 'program' ? ' and deletes what the program saved in its own folder.' : '.'))) void act(server, () => remove(server), 'Removed ' + name + '.');
                }}>Remove</button>
              {/if}
            </div>
            {#if feedback?.name === name}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
          </div>
        </details>
      {/each}
    {:else if !loadError}<p role="status">Loading servers…</p>{/if}
    {#if loadError}
      <p class="error" role="alert">Could not refresh the list. {loadError}</p>
      <button type="button" class="retry" disabled={busy} onclick={() => { loadError = ''; void load(); }}>Retry</button>
    {/if}
  {/if}
</section>

<style>
  summary span,li span { color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; }
  .empty { margin:.9rem 0; padding:.9rem; border:1px dashed var(--control-border); text-align:center; }
  details { margin:.4rem 0 0; padding:0; }
  .actions + details { margin-top:.9rem; }
  summary { display:flex; align-items:center; gap:.7rem; padding:.45rem .8rem; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary:focus-visible { outline-offset:-2px; }
  summary:hover { background:var(--tint); }
  .mark { display:grid; place-items:center; flex:none; width:1.5rem; height:1.5rem; border:1px solid currentColor; color:var(--muted); }
  .ready .mark { color:var(--syntax-green); }
  :is(.down,.denied,.failed) .mark { color:var(--danger); }
  .signin .mark { color:var(--syntax-gold); }
  .title { flex:1; min-width:0; }
  strong { display:block; font-size:.85rem; font-weight:600; overflow-wrap:anywhere; }
  .caret { display:grid; color:var(--muted); transition:transform .12s; }
  [open] > summary .caret { transform:rotate(90deg); }
  .body { padding:.2rem .8rem .85rem; border-top:1px solid var(--line); }
  .message { margin-top:.7rem; white-space:pre-wrap; }
  .problem { padding:.5rem .7rem; border-inline-start:2px solid var(--danger); background:var(--pilot-background);
    color:var(--pilot-foreground); font-family:var(--pilot-font-mono); font-size:.74rem; max-height:11rem; overflow:auto; }
  .option { margin-top:.8rem; }
  .code code { flex:1; white-space:break-spaces; }
  .code button { font-size:.8rem; }
  ul { margin:0 0 .6rem; padding:0; list-style:none; }
  li { padding:.4rem 0; }
  li + li { border-top:1px solid var(--line); }
  li strong { display:inline; font-family:var(--pilot-font-mono); font-size:.76rem; }
  li small { display:inline-block; margin-inline-start:.5rem; padding:0 .3rem; border:1px solid var(--control-border); font-size:.68rem; white-space:nowrap; }
  li span { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2; overflow:hidden; }
  ul + button,.retry { font-size:.8rem; }
  .retry { margin-top:.7rem; }
  .delete { margin-inline-start:auto; color:var(--danger); }
  @media (prefers-reduced-motion:reduce) { .caret { transition:none; } }
  @media (pointer:coarse) { summary { min-height:44px; } }
</style>
