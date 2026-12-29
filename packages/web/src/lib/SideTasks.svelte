<script lang="ts">
  import { tick } from 'svelte';
  import type { Activity, Row, Transcript } from './transcript.svelte';
  import ToolGroup from './ToolGroup.svelte';

  let { transcript, target, earlier }: {
    transcript: Transcript; target?: { key: string }; earlier: (gap: boolean) => void;
  } = $props();
  let body: HTMLDivElement;
  let pinned = $derived(target?.key);
  const key = $derived(pinned && transcript.stepKey(pinned));
  $effect(() => {
    const chat = transcript;
    chat.readingActivity = !!pinned;
    return () => { chat.readingActivity = false; };
  });
  const running = $derived(transcript.snapshot?.status === 'running');
  const isWork = (row: Row): row is Activity => row.role === 'tools' || row.role === 'search';
  const reply = $derived.by(() => {
    const rows = [...transcript.rows, ...transcript.live];
    const at = key ? rows.findIndex(row => isWork(row) && (row.role === 'search' ? row.id === key : row.calls.some(c => c.key === key)))
      : running ? rows.length : rows.findLastIndex(isWork);
    if (at < 0) return;
    let start = at, end = at;
    const boundary = (row: Row) => row.role === 'user' || row.role === 'gap';
    while (start && !boundary(rows[start - 1])) start--;
    while (end < rows.length && !boundary(rows[end])) end++;
    return { work: rows.slice(start, end).filter(isWork), gap: start && rows[start - 1].role === 'gap', partial: !start && transcript.before };
  });

  const requested = $derived(target && transcript.stepKey(target.key));
  // Follow a deliberate jump once. A tool update must never move focus or reopen a closed row.
  $effect(() => {
    const request = target && requested;
    if (!request) return;
    void tick().then(() => {
      if (request !== key) return;
      const row = body?.querySelector<HTMLDetailsElement>('[data-step="' + CSS.escape(request) + '"]');
      if (!row) return;
      row.open = true;
      row.querySelector('summary')?.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
    });
  });
</script>

<div class="tasks" data-pilot-region="activity" bind:this={body}>
  <h2>Activity for this reply</h2>
  {#if reply?.gap || reply?.partial || (!reply && transcript.before)}
    <button onclick={() => earlier(!!reply?.gap)}>Load earlier messages</button>
  {/if}
  <div class="transcript-flow" onfocusin={event => {
    const step = (event.target as HTMLElement).closest<HTMLElement>('[data-step]')?.dataset.step;
    if (step && !pinned) pinned = step;
  }}>
    {#each reply?.work ?? [] as group (group.id)}
      <ToolGroup {group} target={key}/>
    {:else}
      <p>{target ? 'This activity is no longer loaded.' : 'Tool calls and web searches appear here.'}</p>
    {/each}
  </div>
</div>

<style>
  .tasks { overflow:auto; padding:1rem; font-size:.8125rem; overflow-wrap:anywhere; }
  h2 { font-size:inherit; font-weight:600; margin:0 0 .8rem; }
  p { color:var(--muted); }
  button, .tasks :global(.transcript-flow > button) { min-height:44px; }
</style>
