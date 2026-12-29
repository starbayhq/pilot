<script module lang="ts">
  import type { Routine } from '@starbayhq/pilot-core/contracts';

  // A completed one-off lives only in the chat. One that failed or waits still needs the owner.
  export const listedRoutine = (item: Routine) => item.state !== 'finished' || item.lastRun?.status !== 'completed';

  // Keep the clock sample with its own request until the list is accepted. Older hosts omit it.
  export function routineRequest(signal: AbortSignal) {
    let now = 0;
    return {
      signal,
      onHeaders(headers: Headers) { now = Number(headers.get('X-Pilot-Now')); },
      get serverNow() { return Number.isSafeInteger(now) && now > 0 ? now : Date.now(); }
    };
  }
</script>

<script lang="ts">
  import { formatRoutineTime } from './routine-schedule';
  import { describeRoutineRun } from './status-text';

  let { item, serverNow, labelId, history, open }: {
    item: Routine; serverNow: number; labelId: string; history?: boolean; open: (message?: string) => void;
  } = $props();
</script>

{#if item.nextRunAt !== null}
  {const due = $derived(item.nextRunAt <= serverNow)}
  <p class="status">{item.condition ? (due ? 'Check due' : 'Next check') : (due ? 'Due' : 'Next run')} · {formatRoutineTime(item.nextRunAt, item.schedule.timezone)}{due ? ' · waiting to start' : ''}</p>
{/if}
<!-- A waiting run's workspace request shows in its chat, on the request's tool or a delegated task. -->
{#snippet runStatus(run: NonNullable<Routine['lastRun']>, latest = false)}
  <p class="status">{latest ? 'Last run · ' : ''}{formatRoutineTime(run.scheduledAt, item.schedule.timezone)} ·
    {#if run.status === 'waiting'}
      <strong class="waiting">{describeRoutineRun(run)}</strong>
      <button class="message-link" aria-describedby={labelId} onclick={() => open()}>Open chat</button>
    {:else}
      {describeRoutineRun(run)}
      {#if run.messageId}
        <button class="message-link" aria-describedby={labelId}
          data-report={history && run.status !== 'running' ? run.scheduledAt + ':' + run.messageId : undefined}
          onclick={() => open(run.messageId)}>View in chat</button>
      {/if}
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
