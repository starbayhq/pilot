<script lang="ts">
  import { tick } from 'svelte';
  import type { Activity } from './transcript.svelte';
  import { activitySummary, elapsed, stepCount } from './tool-summary';
  import Icon from './Icon.svelte';
  import ToolGroup from './ToolGroup.svelte';

  let { rows, open, toggle, onfocus, showInTasks }: {
    /** The rows that share this line, oldest first. */
    rows: Activity[]; open: boolean; toggle: () => void; onfocus: () => void; showInTasks: (key: string) => void;
  } = $props();
  const id = $props.id();
  let button: HTMLButtonElement;
  let steps = $state<HTMLElement>();
  /** Moves the steps to Tasks, to the one being read there. Focus returns to the line when the sidebar closes. */
  async function moveToTasks() {
    const key = steps?.querySelector<HTMLElement>('details[data-step][open]')?.dataset.step ?? line.key;
    toggle();
    button.focus();
    await tick(); // The chat settles before the sidebar narrows it.
    showInTasks(key);
  }
  const line = $derived(activitySummary(rows));
  // Only Pilot's own words can start a line like this. What the model wrote has a label before it.
  const count = $derived(/^\d+ steps(?= · )/.exec(line.text)?.[0] ?? '');
  const single = $derived(rows.length === 1 && stepCount(rows[0]) === 1);
  const startedAt = $derived(line.startedAt);
  let now = $state(Date.now());
  $effect(() => {
    if (startedAt === undefined) return;
    now = Date.now();
    const timer = window.setInterval(() => { now = Date.now(); }, 1000);
    return () => window.clearInterval(timer);
  });
  const time = $derived(elapsed(line.running ? startedAt && now - startedAt : line.durationMs));
</script>

<div class={['activity', { open }]}>
  <button bind:this={button} class="activity-line" aria-expanded={open} aria-controls={open ? id : undefined} {onfocus} onclick={toggle}>
    <span class="caret"><Icon name="chevron"/></span>
    <bdi>{#if count}<b>{count}</b>{/if}{line.text.slice(count.length)}</bdi>
    {#if line.notes}<span class="notes">{line.notes}</span>{/if}
    <!-- A screen reader would read the ticking time again and again. -->
    {#if time}<span class="time" title={line.running ? 'Running time' : 'Time in tools'} aria-hidden={line.running}>{time}</span>{/if}
    {#if line.problem}<span class="error">{line.problem}</span>{/if}
  </button>
  {#if open}
    <div class="steps transcript-flow" {id} bind:this={steps}>
      {#each rows as group (group.id)}<ToolGroup {group} oldestFirst bare={single}/>{/each}
      <button class="in-tasks" aria-haspopup="dialog" aria-controls="side-panel" onclick={moveToTasks}>Open in Tasks</button>
    </div>
  {/if}
</div>

<style>
  /* The bar is as wide as the text and the message box. */
  .activity { border:1px solid var(--line); border-radius:var(--radius); background:color-mix(in srgb,var(--surface) 50%,var(--pilot-background)); }
  .activity > .activity-line { width:100%; flex-wrap:wrap; column-gap:.65rem; row-gap:0; padding:.35rem .75rem; border-radius:inherit; }
  .activity > .activity-line:hover { background:var(--tint); }
  .open > .activity-line { border-end-start-radius:0; border-end-end-radius:0; }
  .caret { display:inline-flex; flex:none; }
  .open > .activity-line .caret { transform:rotate(90deg); }
  /* A basis of zero keeps a long text on the line of the count and the time. */
  bdi { flex:1 1 0; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; word-spacing:.05em; }
  b { font-weight:600; color:var(--pilot-foreground); }
  .notes, .time { flex:none; }
  .time { font-size:.75rem; font-variant-numeric:tabular-nums; }
  .error { flex:0 0 100%; margin:0; padding-inline-start:calc(12px + .65rem); font-size:inherit; }
  .steps { padding:.25rem .75rem .5rem; border-top:1px solid var(--line); font-size:.8125rem; }
  .steps :global(:is(.tool-activity,.search-activity)) { margin:0; border:0; border-radius:0; background:none; }
  .steps.steps.steps :global(summary.activity-heading) { padding-inline:0; }
  .steps :global(details:is(.tool-activity,.search-activity):not(.bare) > :not(summary)) {
    margin-inline:6.5px 0; padding-inline:calc(6.5px + .5rem) 0; border:0; border-inline-start:1px solid var(--line); border-radius:0; background:none;
  }
  .steps :global(> button) { margin-block-start:.25rem; min-height:var(--activity-height,1.8rem); padding:.2rem 0; border:0; background:none; color:var(--muted); font-size:.75rem; }
  .steps :global(> button:hover) { color:var(--pilot-foreground); text-decoration:underline; }
</style>
