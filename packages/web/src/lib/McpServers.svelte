<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { McpServerView, McpState } from '@starbayhq/pilot-core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { confirmDiscard } from './lazy-dialog';
  import { confirmPasskey, passkeyError } from './passkey';
  import Icon from './Icon.svelte';
  import McpAdd from './McpAdd.svelte';

  let { adding, passkeyMode, dirty = $bindable() }: { adding: boolean; passkeyMode: boolean; dirty: boolean } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  const states: Record<McpState, { icon: 'check' | 'dots' | 'alert' | 'minus'; label: string }> = {
    ready: { icon: 'check', label: 'Ready' },
    starting: { icon: 'dots', label: 'Starting…' },
    down: { icon: 'alert', label: 'Not reachable' },
    denied: { icon: 'alert', label: 'Access refused' },
    signin: { icon: 'alert', label: 'Sign-in needed' },
    failed: { icon: 'alert', label: 'Could not start' },
    off: { icon: 'minus', label: 'Turned off' }
  };
  const few = 8;

  let servers = $state.raw<McpServerView[]>();
  // svelte-ignore state_referenced_locally
  let view = $state<'list' | 'add' | 'discourse'>(adding ? 'add' : 'list');
  let busy = $state(false);
  let feedback = $state<{ role: 'status' | 'alert'; text: string; name?: string }>();
  let opened = $state('');
  let allTools = $state<Record<string, true>>({});
  let signIn = $state<Record<string, string>>({});
  let section: HTMLElement;
  let timer: ReturnType<typeof setTimeout>;

  async function load() {
    clearTimeout(timer);
    try {
      ({ servers } = await api<{ servers: McpServerView[] }>('mcp/servers'));
      // A first install can take a minute, and a sign-in ends on another page.
      if (servers.some(server => server.state === 'starting' || signIn[server.name])) timer = setTimeout(load, 2000);
    } catch (e) {
      if (!handleUnauthorized(e)) feedback = { role: 'alert', text: passkeyError(e) };
    }
  }
  onMount(() => {
    void load();
    if (adding) section.querySelector('textarea')?.focus();
    return () => clearTimeout(timer);
  });

  async function show(next: typeof view, name = '') {
    view = next;
    opened = name;
    feedback = name ? { role: 'status', text: 'Added ' + name + '. Every chat can use its tools from the next message.' } : undefined;
    if (next === 'list') await load();
    await tick();
    section.querySelector<HTMLElement>(name ? '[open] > summary' : next === 'list' ? 'h3' : 'textarea, input')?.focus();
  }

  /** `confirm`: the change gives the server more access, so a passkey confirms it. */
  async function act({ name }: McpServerView, request: (path: string) => Promise<unknown>, done = '', confirm = false) {
    busy = true;
    feedback = undefined;
    try {
      if (confirm && passkeyMode) await confirmPasskey({ mcp: true }, () => true);
      await request('mcp/servers/' + encodeURIComponent(name));
      await load();
      const kept = servers?.some(server => server.name === name);
      if (done) feedback = { role: 'status', text: done, name: kept ? name : undefined };
      if (!kept) { await tick(); section.querySelector('h3')?.focus(); }
    } catch (e) {
      if (handleUnauthorized(e)) return;
      feedback = { role: 'alert', text: passkeyError(e), name };
      await load();
    } finally { busy = false; }
  }
</script>

<section aria-labelledby="mcp-title" aria-busy={busy} bind:this={section}>
  <h3 id="mcp-title" tabindex="-1">{view === 'add' ? 'Add an MCP server' : view === 'discourse' ? 'Discourse forum' : 'MCP servers'}</h3>
  {#if view !== 'list'}
    <McpAdd ready={view === 'discourse' ? view : undefined} servers={servers ?? []} {passkeyMode} reload={load} bind:dirty
      done={name => show('list', name)} cancel={() => { if (confirmDiscard(dirty)) void show('list'); }}/>
  {:else}
    <p>An MCP server gives Pilot more tools, such as your forum, your notes or your tickets. Every chat can use them.</p>
    {#if servers}
      <div class="actions">
        <button type="button" class="primary" onclick={() => show('add')}><Icon name="plus"/> Add a server</button>
        <button type="button" onclick={() => show('discourse')}>Discourse forum</button>
      </div>
      {#if !servers.length}<p class="empty">No server yet.</p>{/if}
      {#each servers as server (server.name)}
        {const { name, state, tools, message } = $derived(server)}
        {const asking = $derived(server.approval === 'never' ? 0 : tools.filter(tool => tool.asks).length)}
        {const own = $derived(server.source === 'settings')}
        <details open={opened === name} class={state}>
          <summary>
            <span class="mark"><Icon name={states[state].icon}/></span>
            <span class="title"><strong>{name}</strong>
              <span>{[states[state].label, ...tools.length ? [tools.length + (tools.length === 1 ? ' tool' : ' tools'),
                (asking || 'none') + (asking === 1 ? ' asks first' : ' ask first')] : [], ...own ? [] : ['from Pilot’s configuration']].join(' · ')}</span>
            </span>
            <span class="caret"><Icon name="chevron"/></span>
          </summary>
          <div class="body">
            {#if message}<p class="message">{message}</p>
            {:else if state === 'starting' && server.kind === 'program'}<p role="status">A first start can take a minute while the program is installed.</p>{/if}
            {#if signIn[name] && state === 'signin'}
              <a class="continue" href={signIn[name]} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open the sign-in page <Icon name="external"/></a>
            {:else if state === 'signin'}
              <button type="button" class="primary" disabled={busy} onclick={() => act(server, async path => { signIn[name] = (await api<{ url: string }>(path + '/sign-in', 'POST')).url; })}>Sign in</button>
            {/if}
            <h4>{server.kind === 'program' ? 'Program on Pilot’s machine' : 'Web address'}</h4>
            <code>{server.target}</code>
            {#if server.secrets?.length}<p>Pilot keeps {server.secrets.join(', ')} for it and never shows {server.secrets.length === 1 ? 'it' : 'them'} again.</p>{/if}
            {#if own}
              <label class="option">
                <input type="checkbox" checked={server.approval !== 'never'} disabled={busy} aria-describedby={'mcp-ask-' + name}
                  onchange={({ currentTarget: box }) => {
                    if (box.checked || window.confirm('Let Pilot use every tool of ' + name + ' without asking you?')) {
                      void act(server, path => api(path, 'PATCH', { approval: box.checked ? null : 'never' }), '', !box.checked);
                    } else box.checked = true;
                  }}>Ask before changes
              </label>
              <p id={'mcp-ask-' + name} class="metadata">Pilot asks you before it uses a tool that can change something. Tools that only read never ask.</p>
              <label class="option">
                <input type="checkbox" checked={!!server.offline} disabled={busy} aria-describedby={'mcp-offline-' + name}
                  onchange={({ currentTarget: box }) => act(server, path => api(path, 'PATCH', { offline: box.checked }), '', box.checked)}>Keep in chats without web access
              </label>
              <p id={'mcp-offline-' + name} class="metadata">For a server on your own machine or network. Leave it off for one that reaches the web.</p>
            {:else}
              <p>This server is set in the file that <code>[mcp] config</code> names in Pilot’s configuration. Change it there, then restart Pilot.</p>
            {/if}
            {#if tools.length}
              <h4>Tools</h4>
              <ul>
                {#each allTools[name] ? tools : tools.slice(0, few) as tool (tool.name)}
                  <li><strong>{tool.title || tool.name}</strong>{#if tool.asks && asking}<small>asks first</small>{/if}
                    {#if tool.description}<span>{tool.description}</span>{/if}</li>
                {/each}
              </ul>
              {#if tools.length > few && !allTools[name]}
                <button type="button" onclick={() => allTools[name] = true}>Show all {tools.length} tools</button>
              {/if}
            {/if}
            <div class="actions">
              <button type="button" disabled={busy || state === 'off'} onclick={() => act(server, path => api(path + '/refresh', 'POST'), 'Pilot is reading the tools of ' + name + ' again.')}>Read again</button>
              {#if own}
                <button type="button" disabled={busy} onclick={() => act(server, path => api(path, 'PATCH', { enabled: state === 'off' }))}>{state === 'off' ? 'Turn on' : 'Turn off'}</button>
                <button type="button" class="delete" disabled={busy} onclick={() => {
                  if (window.confirm('Remove ' + name + '? Pilot forgets its address and its keys.')) void act(server, path => api(path, 'DELETE'), 'Removed ' + name + '.');
                }}>Remove</button>
              {/if}
            </div>
            {#if feedback?.name === name}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
          </div>
        </details>
      {/each}
    {:else if !feedback}<p role="status">Loading servers…</p>
    {:else}<button type="button" onclick={() => { feedback = undefined; void load(); }}>Retry</button>{/if}
    {#if feedback && !feedback.name}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
  {/if}
</section>

<style>
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  h4 { margin:.9rem 0 .25rem; font-size:.74rem; font-weight:650; }
  p,summary span,li span { color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; }
  p { margin:.4rem 0 0; }
  .error { color:var(--danger); }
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
  .message { margin-top:.7rem; padding:.5rem .7rem; border-inline-start:2px solid var(--danger); background:var(--pilot-background);
    color:var(--pilot-foreground); font-family:var(--pilot-font-mono); font-size:.74rem; white-space:pre-wrap; max-height:11rem; overflow:auto; }
  code { font-size:.78rem; line-height:1.5; overflow-wrap:anywhere; }
  .option { display:flex; align-items:center; gap:.55rem; margin-top:.8rem; cursor:pointer; font-size:.84rem; font-weight:550; }
  .option input { flex:none; width:1rem; height:1rem; margin:0; accent-color:var(--pilot-accent); }
  .metadata { margin:.1rem 0 0 1.55rem; }
  ul { margin:0 0 .6rem; padding:0; list-style:none; }
  li { padding:.4rem 0; }
  li + li { border-top:1px solid var(--line); }
  li strong { display:inline; font-family:var(--pilot-font-mono); font-size:.76rem; }
  li small { margin-inline-start:.5rem; padding:0 .3rem; border:1px solid var(--control-border); font-size:.68rem; white-space:nowrap; }
  li span { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2; overflow:hidden; }
  .actions { display:flex; flex-wrap:wrap; gap:.5rem; margin-top:.9rem; }
  button,.continue { display:flex; align-items:center; gap:.4rem; font-size:.8rem; }
  .delete { margin-inline-start:auto; color:var(--danger); }
  .continue { width:fit-content; margin-top:.7rem; padding:.6rem .85rem; background:var(--pilot-accent); color:var(--palette-on); text-decoration:none; font-weight:600; }
  .body > .primary,section > button { margin-top:.7rem; }
  @media (prefers-reduced-motion:reduce) { .caret { transition:none; } }
  @media (pointer:coarse) { summary,.option,.continue { min-height:44px; } }
</style>
