<script lang="ts">
  import { getAbortSignal, tick } from 'svelte';
  import { billingLabels, listedRoutine, modelFailureReasons, workspaceName, type ConversationSnapshot, type McpServerView, type ModelBilling, type Routine, type SessionInfo } from '@starbayhq/pilot-core/contracts';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import { controlTimeout, getUnauthorizedHandler, request } from './api';
  import Icon from './Icon.svelte';
  import RoutineStatus, { guardReportPress, routineRequest } from './RoutineStatus.svelte';

  let { chat, runtime, summary, visible, mcp, routinesEnabled, managing, waiting, manage, open }: {
    chat?: ConversationSnapshot; runtime: ChatRuntime; summary: string; visible: boolean; mcp: boolean; routinesEnabled: boolean; managing: boolean; waiting: boolean;
    manage: (id: string) => void; open: (message?: string) => void;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const { id, contextWindow: usage, status, messages, responseId: run, archived, offline } =
    $derived<Partial<ConversationSnapshot>>(chat ?? {});
  let info = $state.raw<SessionInfo>();
  let servers = $state.raw<McpServerView[]>();
  const ready = $derived(servers?.filter(s => s.state === 'ready' && (!offline || s.offline)).map(s => s.name));
  let error = $state(''), loading = $state(false), refresh = $state(0);
  const count = new Intl.NumberFormat();
  const percent = new Intl.NumberFormat(undefined, { style:'percent', maximumFractionDigits:1 });
  const dollars = new Intl.NumberFormat(undefined, { style:'currency', currency:'USD', minimumFractionDigits:3 });
  const seconds = new Intl.NumberFormat(undefined, { style:'unit', unit:'second', unitDisplay:'narrow', maximumFractionDigits:1 });
  let other = $derived(info ? info.messages.total - info.messages.user - info.messages.assistant - info.messages.toolResults : 0);
  function duration(ms: number | null) { return ms === null ? 'Unavailable' : seconds.format(ms / 1000); }
  function cost(value: number, ...billing: (ModelBilling | undefined)[]) {
    const kinds = new Set(billing.filter(kind => kind !== undefined));
    const amount = value > 0 && value < .001 ? '<' + dollars.format(.001) : dollars.format(value);
    if (!kinds.size) return amount;
    if (value) return amount + ' (partial)';
    return billingLabels[kinds.size === 1 ? [...kinds][0] : 'unknown'];
  }
  const chatBilling = $derived(info?.models.map(item => item.billing) ?? []);
  const totalCost = $derived(info && cost(info.cost + (info.specialists?.cost ?? 0), ...chatBilling, info.specialists?.billing));

  // A reply can span many tool calls. Only its end warrants another scan of the ledger.
  let ended = $state<string>();
  $effect(() => { if (status && status !== 'running') ended = messages?.at(-1)?.id; });
  $effect(() => {
    if (!visible || !id) return;
    void ended; void refresh;
    const signal = getAbortSignal();
    loading = true;
    request<SessionInfo>('conversations/' + id + '/session-info', { signal: controlTimeout(signal) })
      .then(result => { if (!signal.aborted) { info = result; error = ''; } })
      .catch(e => { if (!signal.aborted && !handleUnauthorized(e)) error = e.message; })
      .finally(() => { if (!signal.aborted) loading = false; });
  });
  $effect(() => {
    if (!visible || !mcp || !id) return;
    void refresh;
    const signal = getAbortSignal();
    request<{ servers: McpServerView[] }>('mcp/servers', { signal: controlTimeout(signal) })
      .then(result => { if (!signal.aborted) servers = result.servers; })
      .catch(e => { if (!signal.aborted && !handleUnauthorized(e)) servers = undefined; });
  });

  let routines = $state.raw<Routine[]>(), stale = $state('');
  let serverNow = $state(0);
  // A routine can fail to start in the middle of a different reply.
  const failure = $derived(messages?.findLast(m => m.role === 'system' && m.failed)?.id);
  $effect(() => {
    if (!visible || !id || managing || !routinesEnabled) return;
    void run; void waiting; void ended; void failure; void archived; void refresh;
    const signal = getAbortSignal();
    let timer: ReturnType<typeof setTimeout>;
    let firstRead = 0;
    function failed(e: Error) { if (!signal.aborted && !handleUnauthorized(e)) stale = e.message; }
    async function load(previous = 0) {
      const init = routineRequest(signal);
      const items = await request<Routine[]>('conversations/' + id + '/routines', init);
      if (signal.aborted) return;
      const target = !routines && document.activeElement;
      const link = document.activeElement?.closest<HTMLElement>('.session [data-report]');
      const report = link?.dataset.report;
      const manage = link?.closest('.routine')?.querySelector('button');
      routines = items.filter(listedRoutine);
      serverNow = init.serverNow;
      firstRead ||= serverNow;
      stale = '';
      // Service checks run one at a time and unchanged results send no chat event.
      // A delayed probe may be running when Info opens or a report finishes.
      // Allow its full five-second timeout without extending the retry on timer reads.
      const checkGrace = 6000;
      const lastProbe = Math.max(...routines.map(item => item.lastCheck?.checkedAt ?? 0));
      let next = Infinity;
      for (const { nextRunAt, condition, lastCheck } of routines) {
        if (nextRunAt === null) continue;
        let at = nextRunAt;
        if (condition && (!lastCheck || lastCheck.checkedAt < at)) {
          at = Math.max(at, lastProbe) + checkGrace;
          if (at <= serverNow) at = Math.max(at, firstRead) + checkGrace;
        }
        if (at > serverNow) next = Math.min(next, at);
      }
      // A long wait can exceed the browser timer limit. Never rearm from the same clock sample.
      function schedule(delay: number) {
        const step = Math.min(delay, 2_147_483_647);
        timer = setTimeout(() => {
          if (delay > step) schedule(delay - step);
          else void load(serverNow).catch(failed);
        }, step);
      }
      if (next < Infinity && serverNow !== previous) schedule(next - serverNow);
      // Info shows no history. Keep focus with the routine if its selected report disappears.
      if (link) {
        await tick();
        if (signal.aborted || (document.activeElement !== link && document.activeElement !== document.body)) return;
        if (!link.isConnected || link.dataset.report !== report) {
          (manage?.isConnected ? manage : document.getElementById('session-title'))?.focus();
        }
      }
      // A direct jump can arrive before the list above it.
      if (target && target.matches('#session-title, #summary-title') && routines.length) {
        await tick();
        if (target === document.activeElement) target.scrollIntoView({ block: 'start' });
      }
    }
    void load().catch(failed);
    return () => clearTimeout(timer);
  });
</script>

<div class="session" {@attach guardReportPress}>
  {#if routinesEnabled && stale}<p class="error" role="alert">{routines ? 'Routines may be out of date.' : 'Could not load routines.'} {stale}</p>{/if}
  {#if routinesEnabled && routines?.length}
    <h2 class="title-row">Routines in this chat</h2>
    {#each routines as item (item.id)}
      {const labelId = $derived('info-routine-' + item.id)}
      <div class="routine">
        <div class="title-row">
          <h3 id={labelId}><bdi>{item.name}</bdi> <span>· {item.state}</span></h3>
          <button aria-describedby={labelId} onclick={() => manage(item.id)}>Manage</button>
        </div>
        <RoutineStatus {item} {serverNow} {labelId} {open}/>
      </div>
    {/each}
  {/if}
  {#if summary}
    <h2 id="summary-title" tabindex="-1">Earlier messages summarized</h2>
    <p class="plain">{summary}</p>
  {/if}
  <div class="title-row">
    <h2 id="session-title" tabindex="-1">Context and usage</h2>
    {#if id}<button class="dialog-close" aria-label="Refresh statistics" title="Refresh statistics" aria-disabled={loading}
      onclick={() => { if (!loading) refresh++; }}><Icon name="refresh"/></button>{/if}
  </div>
  {#if !chat || !usage}
    <p>Send a message to start a session.</p>
  {:else}
    {#if chat.lastCompactionFailure}
      <p class="error"><strong>Last compaction failure</strong><br/>{modelFailureReasons[chat.lastCompactionFailure.reason]}</p>
    {/if}
    <dl class="rows">
      <dt>Model</dt><dd>{runtime.activeModel?.name ?? chat.model}</dd>
      {#if chat.thinkingLevel}<dt>Thinking</dt><dd>{chat.thinkingLevel}</dd>{/if}
      {#if chat.location || chat.project}<dt>Workspace</dt><dd>{chat.location ? workspaceName(chat.location, chat.project) : chat.project}{chat.workspaceUnavailable ? ' (unavailable)' : ''}</dd>{/if}
      {#if chat.location && chat.location !== 'none' || runtime.agent?.workspace}<dt>Workspace approvals</dt><dd>{chat.yolo ? 'YOLO' : 'Ask'}</dd>{/if}
      {#if runtime.agent?.web || chat.offline}<dt>Web access</dt><dd>{chat.offline ? 'Off' : 'On'}</dd>{/if}
      {#if mcp}<dt>Ready MCP servers</dt><dd>{ready ? ready.join(', ') || 'None' : 'Unavailable'}</dd>{/if}
      {#if info}<dt>Estimated total cost</dt><dd>{totalCost}</dd>{/if}
      <dt>{usage.source === 'estimated' ? 'Estimated context' : 'Context'}</dt>
      <dd>
        {count.format(usage.used)}
        {#if usage.limit}
          {const fraction = $derived(usage.used / usage.limit)}
          of {count.format(usage.limit)} (<bdi>{fraction > 0 && fraction < .001 ? '<0.1%' : percent.format(fraction)}</bdi>)
        {:else}
          (limit unknown)
        {/if}
      </dd>
    </dl>
    {#if usage.limit}<progress aria-label="Context window used" max={usage.limit} value={usage.used}></progress>{/if}
    {#if error}<p role="alert" class="error">{info ? 'Statistics may be out of date. ' : ''}{error}</p>{/if}
    {#if loading && !info}<p role="status">Loading session info…</p>{/if}
    <details>
      <summary>All figures</summary>
      <section>
        <h3>Current context</h3>
        <p>{chat.model} · {usage.source}</p>
        <dl class="rows">
          <dt>In context</dt><dd>{count.format(usage.used)}</dd>
          <dt>Free</dt><dd>{usage.limit === null ? 'Unknown' : count.format(Math.max(0, usage.limit - usage.used))}</dd>
          <dt>Window</dt><dd>{usage.limit === null ? 'Unknown' : count.format(usage.limit)}</dd>
        </dl>
      </section>
      {#if info}
        <section>
          <h3>Time</h3>
          <dl class="rows">
            <dt>Recorded</dt><dd>{duration(info.timing.modelMs === null || info.timing.toolMs === null ? null : info.timing.modelMs + info.timing.toolMs)}</dd>
            <dt>Model</dt><dd>{duration(info.timing.modelMs)}</dd>
            <dt>Tools</dt><dd>{duration(info.timing.toolMs)}</dd>
          </dl>
        </section>
        <section>
          <h3>{info.specialists ? 'Tokens in this chat' : 'Cumulative tokens'}</h3>
          <dl class="rows">
            <dt>Input</dt><dd>{count.format(info.tokens.input)}</dd>
            <dt>Cached</dt><dd>{count.format(info.tokens.cached)}{#if info.tokens.input}{' ('}{percent.format(info.tokens.cached / info.tokens.input)}){/if}</dd>
            <dt>Uncached</dt><dd>{count.format(info.tokens.uncached)}</dd>
            <dt>Output</dt><dd>{count.format(info.tokens.output)}</dd>
            <dt>Total tokens</dt><dd>{count.format(info.tokens.total)}</dd>
          </dl>
        </section>
        {#if info.specialists}
          <section>
            <h3>Chat and delegated task usage</h3>
            <div class="table-wrap"><table aria-label="Chat and delegated task usage">
              <thead><tr><th>Conversation</th><th>Tokens</th><th>Est. cost</th></tr></thead>
              <tbody>
                <tr><th scope="row">This chat</th><td>{count.format(info.tokens.total)}</td><td>{cost(info.cost, ...chatBilling)}</td></tr>
                <tr><th scope="row">Delegated tasks ({info.specialists.count})</th><td>{count.format(info.specialists.tokens)}</td><td>{cost(info.specialists.cost, info.specialists.billing)}</td></tr>
                <tr><th scope="row">Total</th><td>{count.format(info.tokens.total + info.specialists.tokens)}</td><td>{totalCost}</td></tr>
              </tbody>
            </table></div>
          </section>
        {/if}
        <section>
          <h3>Messages</h3>
          <dl class="rows">
            <dt>Total</dt><dd>{count.format(info.messages.total)}</dd>
            <dt>User</dt><dd>{count.format(info.messages.user)}</dd>
            <dt>Assistant</dt><dd>{count.format(info.messages.assistant)}</dd>
            <dt>Tool calls</dt><dd>{count.format(info.messages.toolCalls)}</dd>
            <dt>Tool results</dt><dd>{count.format(info.messages.toolResults)}</dd>
            {#if other > 0}<dt>System / other</dt><dd>{count.format(other)}</dd>{/if}
          </dl>
        </section>
        <section>
          <h3>Cache activity estimates</h3>
          <dl class="rows">
            <dt>Re-billed tokens</dt><dd>{count.format(info.cacheRebilled.tokens)}</dd>
            <dt>Cache misses</dt><dd>{count.format(info.cacheRebilled.misses)}</dd>
            <dt>Re-billed cost in total</dt><dd>{info.cacheRebilled.cost === null ? 'Unavailable' : cost(info.cacheRebilled.cost)}</dd>
          </dl>
        </section>
        {#if info.models.length || info.tools?.length}
          <section>
            <h3 id="session-usage">Usage in this chat</h3>
            <div class="table-wrap">
              <table aria-labelledby="session-usage">
                <thead><tr><th>{info.tools?.length ? 'Model or tool' : 'Model'}</th><th>Fresh input</th><th>Cache read</th><th>Cache write</th><th>Output</th><th>Est. cost</th></tr></thead>
                <tbody>
                  {#each [...info.models, ...(info.tools ?? [])] as item}
                    <tr><th scope="row">{'model' in item ? item.model : 'Tool · ' + item.tool}</th><td>{count.format(item.input)}</td><td>{count.format(item.cached)}</td>
                      <td>{count.format(item.cacheWrite)}</td><td>{count.format(item.output)}</td><td>{cost(item.cost, 'model' in item ? item.billing : undefined)}</td></tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </section>
        {/if}
        <section>
          <h3>Session storage</h3>
          <dl class="rows identity"><dt>File</dt><dd>{info.storage}</dd><dt>ID</dt><dd>{info.id}</dd></dl>
        </section>
        <p>Costs use reported charges or API prices. Partial estimates exclude usage without prices. Totals exclude automatic chat titles and side questions.</p>
      {/if}
    </details>
  {/if}
</div>

<style>
  .session { padding:.125rem 1rem 1rem; overflow-wrap:anywhere; }
  .routine { padding-bottom:.8rem; margin-bottom:.5rem; border-bottom:1px solid var(--line); line-height:1.5; }
  .routine .title-row { flex-wrap:wrap; gap:.25rem; }
  .routine h3 { flex:1 1 8rem; }
  .routine span { color:var(--muted); font-weight:400; }
  .routine button { padding:.35rem; font-size:.8rem; color:var(--accent-text); background:none; border:0; }
  .title-row { display:flex; align-items:center; justify-content:space-between; gap:.5rem; min-height:44px; }
  h2 { font-size:.9375rem; scroll-margin-top:1rem; }
  button { min-width:44px; min-height:44px; }
  details { margin:.35rem 0 0; padding:0; border:0; background:none; font-size:inherit; }
  summary { min-height:44px; align-content:center; color:var(--accent-text); font-size:.8rem; }
  details::details-content { padding-inline-start:.625rem; border-inline-start:1px solid var(--line); }
  section + section { margin-top:.9rem; }
  h3 { margin:0; font-size:.85rem; }
  .rows { display:grid; grid-template-columns:fit-content(50%) minmax(0,1fr); gap:.25rem .75rem; margin:.5rem 0 0; font-size:.8rem; line-height:1.5; }
  p { margin:.65rem 0; font-size:.8rem; }
  dt,p { color:var(--muted); }
  dd,td { font-variant-numeric:tabular-nums; }
  dd { margin:0; overflow-wrap:anywhere; }
  .rows dd { text-align:end; }
  .identity dd { text-align:start; }
  .table-wrap { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; margin:.55rem 0 .25rem; font-size:.74rem; }
  th,td { padding:.4rem .5rem; text-align:right; white-space:nowrap; }
  th:first-child { padding-left:0; text-align:left; }
  th:last-child,td:last-child { padding-right:0; }
  th { font-weight:500; }
  thead th { color:var(--muted); border-bottom:1px solid var(--line); }
  progress { display:block; appearance:none; width:100%; height:6px; margin:.55rem 0 0; border:0; background:var(--line); }
  progress::-webkit-progress-bar { background:var(--line); }
  progress::-webkit-progress-value { background:var(--pilot-accent); }
  progress::-moz-progress-bar { background:var(--pilot-accent); }
</style>
