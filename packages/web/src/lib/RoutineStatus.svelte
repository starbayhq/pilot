<script module lang="ts">
  import { controlTimeout } from './api';
  // A refresh can put another report or even a different chat's controls under a finger.
  export function guardReportPress(panel: HTMLElement) {
    let pressed: string | undefined;
    const report = (event: MouseEvent) => (event.target as HTMLElement).dataset.report;
    function guard(event: MouseEvent) {
      if (event.detail && pressed !== report(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (event.type === 'click') pressed = undefined;
    }
    panel.addEventListener('pointerdown', event => pressed = report(event), true);
    panel.addEventListener('mousedown', guard, true); // A tap moves focus before the click.
    panel.addEventListener('click', guard, true);
  }

  // Keep the clock sample with its own request until the list is accepted. Older hosts omit it.
  export function routineRequest(signal: AbortSignal) {
    let now = 0;
    return {
      signal: controlTimeout(signal),
      onHeaders(headers: Headers) { now = Number(headers.get('X-Pilot-Now')); },
      get serverNow() { return Number.isSafeInteger(now) && now > 0 ? now : Date.now(); }
    };
  }
</script>

<script lang="ts">
  import type { Routine } from '@starbayhq/pilot-core/contracts';
  import { formatRoutineTime } from './routine-schedule';
  import { describeRoutineRun } from './status-text';

  let { item, serverNow, labelId, history, open }: {
    item: Routine; serverNow: number; labelId: string; history?: boolean; open: (message?: string) => void;
  } = $props();
</script>

{#if item.nextRunAt !== null}
  {const due = $derived(item.nextRunAt <= serverNow)}
  <p class="status">{item.condition ? (due ? 'Check due' : 'Next check') : (due ? 'Due' : 'Next run')} · {formatRoutineTime(item.nextRunAt, item.schedule.timezone, item.utcOffsets?.[item.nextRunAt])}{due ? ' · waiting to start' : ''}</p>
{/if}
<!-- A waiting run's workspace request shows in its chat, on the request's tool or a delegated task. -->
{#snippet runStatus(run: NonNullable<Routine['lastRun']>, latest = false)}
  {const report = $derived(labelId + ':' + run.scheduledAt + ':' + (run.promptId ?? run.messageId ?? ''))}
  {const waiting = $derived(run.status === 'waiting')}
  <p class="status">{latest ? 'Last run · ' : ''}{formatRoutineTime(run.scheduledAt, item.schedule.timezone, item.utcOffsets?.[run.scheduledAt])} ·
    {#if waiting}
      <strong class="waiting">{describeRoutineRun(run)}</strong>
    {:else}
      {describeRoutineRun(run)}
    {/if}
    {#if waiting || run.messageId}
      <button class="message-link" aria-describedby={labelId} data-report={report}
        onclick={() => open(waiting ? undefined : run.messageId)}>{waiting ? 'Open chat' : 'View in chat'}</button>
    {/if}
  </p>
{/snippet}
{#if item.lastRun}{@render runStatus(item.lastRun, true)}{/if}
{#if history && item.previousRuns?.length}
  <details class="status">
    <summary>Previous runs</summary>
    {#each item.previousRuns as run}
      {@render runStatus(run)}
    {/each}
  </details>
{/if}

<style>
  .status { margin-top:.3rem; color:var(--muted); font-size:.8rem; overflow-wrap:anywhere; }
  summary { color:var(--accent-text); }
  .waiting { color:var(--pilot-foreground); font-weight:650; }
  .message-link { padding:0 .25rem; border:0; background:transparent; color:var(--accent-text); text-decoration:underline; text-underline-offset:.2em; }
  @media (pointer:coarse), (max-width:960px) {
    .message-link { display:block; margin-inline-start:-.25rem; min-height:44px; }
  }
</style>
