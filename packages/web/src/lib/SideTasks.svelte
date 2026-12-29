<script lang="ts">
  import { tick } from 'svelte';
  import type { Delegation } from '@starbayhq/pilot-core/contracts';
  import type { ChatWorkspace } from './chat-workspace.svelte';
  import { ongoing, type Activity, type Row, type TaskTarget } from './transcript.svelte';
  import DelegateRow from './DelegateRow.svelte';
  import DelegateTranscript from './DelegateTranscript.svelte';
  import ToolGroup from './ToolGroup.svelte';

  let { workspace, target = $bindable(), earlier, modal, back }: {
    workspace: ChatWorkspace; target?: TaskTarget; earlier: (gap: boolean) => void;
    modal: boolean; back: () => void;
  } = $props();
  const transcript = $derived(workspace.active.transcript);
  const tasks = $derived.by(() => {
    const records = new Map<string, Delegation>();
    const results = new Map<string, string>();
    for (const row of transcript.rows) {
      if (!('delegation' in row) || !row.delegation) continue;
      const child = row.delegation;
      records.set(child.conversationId, child);
      if (row.role === 'tool' && !ongoing(child)) results.set(child.conversationId, row.text);
      else results.delete(child.conversationId);
    }
    for (const child of workspace.active.delegations ?? []) {
      const last = records.get(child.conversationId);
      if (last?.title !== child.title || last.status !== child.status) results.delete(child.conversationId);
      records.set(child.conversationId, child);
    }
    return { records, results, groups: Map.groupBy(records.values(), ongoing) };
  });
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
    // Keep the newest steps first in the DOM. Chromium skips <details> when tabbing through a reversed reading-flow.
    return { work: rows.slice(start, end).filter(isWork).reverse(), gap: start && rows[start - 1].role === 'gap',
      partial: !start && transcript.before, more: rows[end]?.role === 'gap' };
  });

  export function beforeLeave(escape: boolean) {
    if (!escape || !target?.child || (target.direct && modal)) return true;
    const { child } = target;
    target = { key: pinned };
    void tick().then(() => body?.querySelector<HTMLButtonElement>('[data-child="' + CSS.escape(child.conversationId) + '"]')?.focus());
    return false;
  }

  const requested = $derived(target?.key && transcript.stepKey(target.key));
  // Follow a deliberate jump once. A tool update must never move focus or reopen a closed row.
  $effect(() => {
    if (target?.child) { void tick().then(() => body?.querySelector('button')?.focus()); return; }
    const request = target && requested;
    if (!request) return;
    void tick().then(() => {
      if (request !== key) return;
      const row = body?.querySelector<HTMLDetailsElement>('[data-step="' + CSS.escape(request) + '"]');
      if (!row) return;
      row.querySelector('summary')?.focus({ preventScroll: true });
      // The output mounts on the native toggle. Measuring the closed heading leaves the result below the fold.
      const reveal = async () => {
        await tick();
        if (row.isConnected && row.open && key === request) row.scrollIntoView({ block: row.offsetHeight > body.clientHeight ? 'start' : 'nearest' });
      };
      if (row.open) void reveal();
      else { row.addEventListener('toggle', reveal, { once: true }); row.open = true; }
    });
  });
</script>

{#snippet list(live: boolean)}
  {#each tasks.groups.get(live) ?? [] as child (child.conversationId)}
    <DelegateRow {child} {workspace} open={() => target = { child, key: pinned }}/>
    {const result = $derived(tasks.results.get(child.conversationId))}
    {#if result}<div class="plain">{result}</div>{/if}
  {/each}
{/snippet}

<div class={['tasks transcript-flow', { transcript: !!target?.child }]} data-pilot-region="activity" bind:this={body}>
  {#if target?.child}
    {const child = $derived(tasks.records.get(target.child.conversationId))}
    <button class="back" aria-label="Back" onclick={back}>‹ Back</button>
    {#if child && child.assignmentId === target.child.assignmentId}
      {#key child.conversationId}
        <DelegateTranscript id={child.conversationId} name={child.title} live={!!child.assignmentId && ongoing(child)}
          failure={child.status === 'failed' ? tasks.results.get(child.conversationId) : undefined}/>
      {/key}
    {:else}<p>This assignment is no longer available.</p>{/if}
  {:else}
    {@render list(true)}
    <h2>Activity for this reply</h2>
    {#if reply?.more}<button onclick={() => earlier(true)}>Load messages in between</button>{/if}
    <div class="transcript-flow" onfocusin={event => {
      const step = (event.target as HTMLElement).closest<HTMLElement>('[data-step]')?.dataset.step;
      if (step && !pinned) pinned = step;
    }}>
      {#each reply?.work ?? [] as group (group.id)}
        <ToolGroup {group} target={key}/>
      {:else}
        <p>{target?.key ? 'This activity is no longer loaded.' : 'Searches, commands and other steps of a reply appear here.'}</p>
      {/each}
    </div>
    {#if reply?.gap || reply?.partial || (!reply && transcript.before)}
      <button onclick={() => earlier(!!reply?.gap)}>Load earlier messages</button>
    {/if}
    {#if tasks.groups.has(false)}<h2>Finished tasks</h2>{/if}
    {@render list(false)}
  {/if}
</div>

<style>
  .tasks { overflow:auto; padding:1rem; font-size:.8125rem; overflow-wrap:anywhere; }
  .back { position:sticky; top:0; z-index:1; }
  .plain { padding-bottom:.8rem; line-height:1.6; white-space:pre-wrap; }
  .tasks :global(:is(.delegation-head,.tool-activity,.search-activity)) { margin:0; border:0; border-radius:0; background:none; }
  /* Continue the chevron down the gutter. Every detail starts at its parent's text, even in a transcript. */
  .tasks :global(.transcript-flow summary.activity-heading) { padding-inline:0; }
  .tasks :global(:is(.tool-activity,.search-activity) > :not(summary)), .plain {
    margin-inline:6px 0; padding-inline:calc(5px + .5rem) 0; border:0; border-inline-start:1px solid var(--line); border-radius:0; background:none;
  }
  /* Where a long title leaves no room beside it, the status takes a line of its own. */
  .tasks :global(.delegation-head > button:first-child) { padding-inline:0; flex-wrap:wrap; gap:.5rem; }
  .tasks :global(.delegate-title) { flex:1 1 50%; max-width:max-content; white-space:normal; }
  .tasks :global(.delegate-status) { max-width:none; }
  .tasks > .transcript-flow { border-top:1px solid var(--line); }
  h2 { font-size:.9375rem; font-weight:600; margin:0 0 .6rem; }
  h2:not(:first-child) { margin-top:1.25rem; }
  p { color:var(--muted); }
  button, .tasks :global(.transcript-flow > button) { min-height:44px; align-self:start; }
</style>
