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
  import { elapsed, finished, pictureLabel, splitDiagnostics, toolIcon, toolLabel, toolOutcome, toolPurpose, toolTarget, toolText } from './tool-summary';

  let { call, followLive, bare }: { call: Step; followLive: boolean; bare: boolean } = $props();
  const { name, status, output, pictures, arguments: args } = $derived(call);
  // A running or failed command is read from its end.
  let fromEnd = $derived(status === 'running' || status === 'failed');
  let open = $derived(followLive && (name === 'bash' || name === 'powershell') && fromEnd);
  // The first step may grow a heading when another arrives. Keep its output open and mounted.
  $effect.pre(() => { if (bare) open = true; });
  const settled = $derived(finished(status)), failed = $derived(status === 'failed');
  const target = $derived(toolTarget(name, args, !open));
  // Saving a step rebuilds every call. Only parse a large result when its own fields change.
  const purpose = $derived(target?.target ?? toolPurpose(name, args, settled ? { status, output } : undefined));
  // The icon and the purpose say it all. An open step has room for the name.
  const named = $derived(open || !purpose || !toolIcon(name));
  let argsOnly = $derived(status === 'call' || status === 'outcome unknown' || status === 'result not loaded' || status === 'not run');
  let body = $derived(toolText(argsOnly && args ? visibleArguments(args).arguments : output));
  let [text, notes] = $derived(status === 'failed' ? splitDiagnostics(body) : [body, []]);
  const redundant = $derived(!open && settled && !failed && !!purpose && (['write', 'edit', 'read', 'workspace_read', 'ls', 'workspace_list', 'publish_file'].includes(name)
    // The first of many matches is chance. That there are none is an answer.
    || (['find', 'grep'].includes(name) && !body.startsWith('No matches'))));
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

{#snippet contents()}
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
  {#if args && !argsOnly}
    {#if name === 'edit' && (status === 'completed' || failed)}
      {const edit = $derived(requestedEdit(args))}
      {#if edit}<EditReview {edit}/>{/if}
    {/if}
    <details class="arguments">
      <summary class="activity-heading">Arguments<span class="caret"><Icon name="chevron"/></span></summary>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The complete arguments need keyboard scrolling.) -->
      <pre class="exact" tabindex="0">{visibleArguments(args).arguments}</pre>
    </details>
  {/if}
{/snippet}

<details class={['tool-activity', { bare }]} data-step={call.key} bind:open>
  {#if bare}<summary hidden></summary>
  {:else}
    <summary class={['activity-heading', { compact: !open }]}>
      <span class={['kind', { failed }]} title={name}><Icon name={toolIcon(name) ?? 'action'}/></span>
      <span class={['tool', { 'visually-hidden': !named && settled }]} title={name}>
        <span class={{ 'visually-hidden': !named }}>{open ? name : toolLabel(name)}</span>
        <span class={['status', { 'visually-hidden': settled, failed: status === 'outcome unknown',
          running: status === 'running', waiting: status === 'waiting for approval' }]}>
          {status === 'running' ? runningTime(call.startedAt, $now) : describeToolStatus(status)}
        </span>
      </span>
      {#if purpose || preview}
        <span class="milestone">
          {#if target}<strong>{target.verb}</strong> <bdi class="target">{target.target}</bdi>{#if target.place}{' in '}<bdi class="target">{target.place}</bdi>{/if}
          {:else if purpose}<strong>{purpose}</strong>{/if}
          {#if preview}<span class="preview">{name.startsWith('mcp__') ? JSON.stringify(preview) : preview}</span>{/if}
        </span>
      {/if}
      {#if !open && pictures}<span class="count">{pictureLabel(pictures.count)}</span>{/if}
      {#if settled}
        {const time = $derived(elapsed(call.durationMs))}
        {#if time}<span class="time">{time}</span>{/if}
        <span class={['mark', { failed }]}><Icon name={failed ? 'close' : 'check'}/></span>
      {/if}
    </summary>
  {/if}
  {#if open}{@render contents()}{/if}
</details>

<style>
  .tool-activity { line-height:1.5; overflow-wrap:anywhere; }
  .activity-heading { gap:.5rem; }
  summary:hover { background:var(--tint); }
  pre:focus-visible { outline-offset:-2px; }
  .caret, .kind { flex:none; color:var(--muted); }
  .mark { color:var(--syntax-green); }
  .kind, .mark { display:inline-flex; }
  .kind :global(svg), .mark :global(svg) { width:14px; height:14px; }
  .milestone { flex:1; min-width:0; color:var(--muted); }
  .milestone strong { font-weight:550; color:var(--pilot-foreground); }
  /* What Pilot did is in the font of the page. What it did it to, and what came back, are from the computer. */
  .target, .preview { font-family:var(--pilot-font-mono); font-size:.75rem; font-variant-ligatures:none; word-spacing:normal; }
  .preview, .tool, .count, .time { color:var(--muted); }
  /* The purpose comes first. The name of the tool, the time and the outcome line up at the end. */
  .tool:has(+ .milestone > strong) { order:1; max-width:38%; font-size:.72rem; text-align:end; }
  .count, .time, .mark { order:2; flex:none; }
  .time { font-size:.72rem; font-variant-numeric:tabular-nums; }
  .mark { margin-inline-start:auto; }
  .time + .mark, .milestone ~ .mark { margin-inline-start:0; }
  /* Shorten the name before it can push a running status, picture count or time off the row. */
  .compact .tool { display:flex; align-items:baseline; gap:.35rem; min-width:0; }
  .compact .tool:has(.status:not(.visually-hidden)) { max-width:60%; }
  .compact .tool > span, .compact .milestone { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .compact .tool .status { flex:none; max-width:100%; }
  .compact .tool:not(:has(+ .milestone > strong)) { max-width:60%; color:var(--pilot-foreground); }
  .milestone:has(.target) { word-spacing:.35rem; }
  /* Space sets a result apart. Its font already says what it is. */
  * + .preview { margin-inline-start:.65rem; }
  * + .preview::before { content:' '; }
  .status.running { color:var(--accent-text); }
  .status.running, .status.waiting { font-weight:600; }
  .status { color:var(--muted); }
  .tool .status { display:inline-block; font-family:var(--pilot-font); font-size:.75rem; }
  .failed, .kind.failed, .mark.failed, .status.failed { color:var(--danger); }
  .pictures { display:grid; grid-template-columns:minmax(0,1fr); gap:.5rem; padding-block:.5rem; }
  p { padding-block:.45rem; white-space:pre-wrap; }
  .tool-activity pre { border:0; padding:.1rem 0 .4rem; background:none; max-height:min(24rem,50dvh); white-space:pre-wrap; }
  .bare > pre { margin-block:1em; }
  .arguments { margin-block:0 .4rem; }
  .arguments .activity-heading { color:var(--muted); width:fit-content; }
</style>
