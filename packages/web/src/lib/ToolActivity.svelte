<script lang="ts">
  import { visibleArguments } from '@starbayhq/pilot-core/contracts';
  import type { Step } from './transcript.svelte';
  import { apiPath } from './api';
  import FileLink from './FileLink.svelte';
  import { requestedEdit } from './approval-text';
  import EditReview from './EditReview.svelte';
  import Icon from './Icon.svelte';
  import { now, runningTime } from './MessageActions.svelte';
  import { createScrollFollower } from './scroll-follow';
  import { describeToolStatus } from './status-text';
  import { mcpTitle, pictureLabel, splitDiagnostics, toolLabel, toolOutcome, toolPurpose, toolText } from './tool-summary';

  let { call, followLive }: { call: Step; followLive: boolean } = $props();
  const { name, status, output, pictures, arguments: args } = $derived(call);
  // Saving a step rebuilds every call. Only parse a large result when its own fields change.
  let purpose = $derived(toolPurpose(name, args, mcpTitle({ name, status, output })));
  // A running or failed command is read from its end.
  let fromEnd = $derived(status === 'running' || status === 'failed');
  let open = $derived(followLive && (name === 'bash' || name === 'powershell') && fromEnd);
  let compact = $derived(!open && (status === 'completed' || status === 'done' || status === 'result'));
  let argsOnly = $derived(status === 'call' || status === 'outcome unknown' || status === 'result not loaded' || status === 'not run');
  let body = $derived(toolText(argsOnly && args ? visibleArguments(args).arguments : output));
  let [text, notes] = $derived(status === 'failed' ? splitDiagnostics(body) : [body, []]);
  const redundant = $derived(compact && !!purpose && ['write', 'edit', 'read', 'workspace_read', 'ls', 'workspace_list', 'publish_file'].includes(name));
  let preview = $derived(!open && !argsOnly && !redundant && body ? toolOutcome(name, body, status === 'failed') : '');
  let shown = '';
  let box = $state<HTMLPreElement>();
  let follow = $state(true);
  const trackScroll = createScrollFollower(20);

  $effect(() => {
    if (!open || !box) { shown = ''; follow = true; return; }
    if (!fromEnd) follow = true;
    if (shown !== text) {
      // Append in place to preserve selections. Hold rewrites while reading earlier lines.
      if (box.firstChild instanceof Text && text.startsWith(shown)) {
        box.firstChild.appendData(text.slice(shown.length));
      } else if (follow) box.textContent = text;
      else return;
      shown = text;
    }

    if (!fromEnd) {
      box.scrollTop = 0;
    } else if (follow) {
      box.scrollTop = box.scrollHeight;
      trackScroll(box);
    }
  });
</script>

<details class="tool-activity" data-step={call.key} bind:open>
  <summary class={['activity-heading', { compact }]}>
    <span class="caret"><Icon name="chevron"/></span>
    <span class={['tool', { 'visually-hidden': redundant }]} title={name}>{open ? name : toolLabel(name)}
      <span class={['status', { 'visually-hidden': compact, failed: status === 'failed' || status === 'outcome unknown',
        attention: status === 'running' || status === 'waiting for approval' }]}>
        · {status === 'running' ? runningTime(call.startedAt, $now) : describeToolStatus(status)}
      </span>
    </span>
    {#if purpose || preview}
      <span class="milestone">
        {#if purpose}<strong>{purpose}</strong>{/if}
        {#if preview}<span class="preview">{name.startsWith('mcp__') ? JSON.stringify(preview) : preview}</span>{/if}
      </span>
    {/if}
    {#if !open && pictures}<span class="count">{pictureLabel(pictures.count)}</span>{/if}
  </summary>
  {#if open}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable output needs keyboard focus.) -->
    <pre hidden={!text && (notes.length > 0 || !!pictures)} bind:this={box} tabindex="0" onscroll={(event) => {
      if (open && fromEnd) follow = trackScroll(event.currentTarget);
    }}></pre>
    {#if notes.length}<p class="failed">{notes.join('\n').replace(/^\[\w+\] /gm, '')}</p>{/if}
    {#if pictures}
      <div class="pictures">
        {#each { length: pictures.count } as _, i}
          <FileLink url={apiPath(pictures.path + i)} alt={`Picture ${i + 1} of ${pictures.count} from ${toolLabel(name)}`}/>
        {/each}
      </div>
    {/if}
  {/if}
  {#if open && args && !argsOnly}
    {#if name === 'edit' && (status === 'completed' || status === 'failed')}
      {const edit = $derived(requestedEdit(args))}
      {#if edit}<EditReview {edit}/>{/if}
    {/if}
    <details class="arguments">
      <summary class="activity-heading"><span class="caret"><Icon name="chevron"/></span>Arguments</summary>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The complete arguments need keyboard scrolling.) -->
      <pre class="exact" tabindex="0">{visibleArguments(args).arguments}</pre>
    </details>
  {/if}
</details>

<style>
  .tool-activity { line-height:1.5; overflow-wrap:anywhere; }
  .activity-heading { gap:.5rem; }
  summary:hover { background:var(--tint); }
  pre:focus-visible { outline-offset:-2px; }
  .caret { flex:none; color:var(--muted); }
  .milestone { flex:1; display:grid; gap:.12rem; min-width:0; }
  .milestone > * { display:-webkit-box; -webkit-line-clamp:2; line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
  .tool-activity[open] .milestone > * { display:block; }
  .milestone strong { color:var(--pilot-foreground); font-weight:550; }
  .preview, .tool { color:var(--muted); }
  summary:not(.compact) .tool:has(+ .milestone), .tool:has(+ .milestone > strong) { order:1; flex:none; max-width:38%; font-size:.72rem; text-align:end; }
  .compact .tool, .compact .milestone { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .compact .tool:has(+ .milestone) { max-width:40%; font-family:var(--pilot-font); }
  .compact .tool:not(:has(+ .milestone > strong)) { color:var(--pilot-foreground); }
  .compact .milestone > * { display:inline; font-weight:400; }
  .compact strong + .preview::before { content:' · '; }
  .status.attention { color:var(--accent-text); font-weight:600; }
  .status, .count { color:var(--muted); }
  .tool .status { display:inline-block; font-family:var(--pilot-font); font-size:.75rem; }
  .count { flex:none; }
  .failed { color:var(--danger); }
  .pictures { display:grid; grid-template-columns:minmax(0,1fr); gap:.5rem; padding:.5rem .7rem; }
  p { padding:.45rem .7rem; white-space:pre-wrap; }
  .tool-activity > pre { margin-inline-start:1.95rem; }
  .tool-activity pre { border:0; padding:.6rem .7rem; max-height:min(24rem,50dvh); white-space:pre-wrap; }
  .arguments { margin:0 0 .4rem 1.95rem; border:0; background:none; }
  .arguments .activity-heading { color:var(--muted); }
</style>
