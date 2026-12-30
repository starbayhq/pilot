<script lang="ts">
  import type { ChatPlan } from '@starbayhq/pilot-core/contracts';
  import Icon from './Icon.svelte';

  let { plan, running }: { plan: ChatPlan; running: boolean } = $props();
  // A reply can end in the middle of a step. The line above the message box says so too.
  const at = $derived(plan.steps.findIndex(step => step.status === 'in_progress'));
  const stopped = $derived(running ? -1 : at < 0 ? plan.steps.findIndex(step => step.status === 'pending') : at);
  const labels = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed' };
  const done = $derived(plan.steps.filter(step => step.status === 'completed').length);
</script>

<section aria-label="Plan">
  <h2>Plan <small>{done} of {plan.steps.length} done</small></h2>
  {#if plan.explanation}<p><bdi>{plan.explanation}</bdi></p>{/if}
  <ol>
    {#each plan.steps as { step, status }, i}
      <li class={[status, { stopped: i === stopped }]} aria-current={status === 'in_progress' || i === stopped ? 'step' : undefined}>
        <span class="mark">{#if status === 'completed'}<Icon name="check"/>{/if}</span>
        <bdi>{step}</bdi>
        <span class={['status', { 'visually-hidden': status !== 'in_progress' && i !== stopped }]}>{i === stopped ? 'Stopped here' : labels[status]}</span>
      </li>
    {/each}
  </ol>
</section>

<style>
  section { margin-bottom:1.25rem; }
  h2 { display:flex; align-items:baseline; gap:.5rem; margin:0; padding-bottom:.6rem; border-bottom:1px solid var(--line); font-size:.9375rem; font-weight:600; }
  small { font-size:.75rem; font-weight:400; color:var(--muted); }
  p { margin:.6rem 0 0; color:var(--muted); }
  ol { margin:.35rem 0 0; padding:0; list-style:none; }
  li { display:flex; align-items:baseline; gap:.6rem; padding-block:.35rem; line-height:1.5; }
  bdi { flex:1; min-width:0; }
  .mark { flex:none; display:inline-grid; place-items:center; align-self:start; width:14px; height:14px; margin-top:.2rem; border:1px solid var(--control-line); border-radius:50%; }
  .mark :global(svg) { width:14px; height:14px; }
  .completed { color:var(--muted); }
  .completed .mark { border:0; }
  .in_progress { font-weight:550; }
  .in_progress .mark { border:4px solid var(--accent-text); }
  .status { flex:none; font-size:.75rem; font-weight:600; color:var(--accent-text); }
  .stopped { font-weight:550; }
  .stopped .mark { border:4px solid var(--muted); }
  .stopped .status { color:var(--muted); }
</style>
