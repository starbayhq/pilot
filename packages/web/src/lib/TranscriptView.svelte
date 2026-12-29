<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { ChatMessage, Delegation } from '@starbayhq/pilot-core/contracts';
  import type { Row, Transcript } from './transcript.svelte';
  import { describeCompaction, describeRetry } from './status-text';
  import ChatEntry from './ChatEntry.svelte';
  import Mark from './Mark.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import ToolGroup from './ToolGroup.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { transcript, branch, assistantName, userName = 'You', anchor = false,
    waitingFor = 'response', connected, delegateActivity, gap, seam }: {
    transcript: Transcript; gap?: Snippet;
    branch?: (message: ChatMessage) => void;
    /** Rendered below each reply that has ended and each routine that could not start, with the last message there. */
    seam?: Snippet<[string]>;
    assistantName: string; userName?: string; anchor?: boolean; waitingFor?: string | null; connected: boolean;
    delegateActivity?: Snippet<[Delegation, boolean, string?]>;
  } = $props();

  let snapshot = $derived(transcript.snapshot);
  let delegations = $derived(snapshot?.delegations);
  const ongoing = ({ status }: Delegation) => status === 'running' || status === 'waiting' || status === 'stopping';
  // Each task stays below the turn that last mentions it, so that later messages follow it. It stays at the end while it
  // runs, and until the chat says how it ended or the owner stops it.
  let withTasks = $derived.by(() => {
    if (!delegateActivity || !delegations) return transcript.rows;
    const mentions = new Map<string, { turn: number; ended: boolean }>();
    let turn = 0, first = 0;
    for (const row of transcript.rows) {
      if (row.role === 'user') turn++;
      else if (row.role === 'gap') first = ++turn;
      else if ('delegation' in row && row.delegation) mentions.set(row.delegation.conversationId, { turn, ended: !ongoing(row.delegation) });
    }
    // Messages that are not loaded mention the others. The first turn below them can be the end of the same one.
    const turns = Map.groupBy(delegations, task => {
      const mention = mentions.get(task.conversationId);
      return ongoing(task) || (mention && !mention.ended && task.status !== 'stopped') ? turn : mention?.turn ?? first;
    });
    const tasks = (turn: number) => (turns.get(turn) ?? []).map(task => ({ role: 'task', id: 'task:' + task.conversationId, task }) as const);
    let next = 0;
    return [...transcript.rows.flatMap<Row | ReturnType<typeof tasks>[number]>(row => row.role === 'user' || row.role === 'gap' ? [...tasks(next++), row] : [row]), ...tasks(turn)];
  });
  const live = { role: 'live', id: Symbol() } as const;
  let searching = $derived(!!snapshot?.liveSearches?.length);
  // Keep the row stable across chunks. Only its text depends on the current snapshot.
  const draft = { role: 'assistant' as const, id: undefined, get text() { return snapshot!.partial; } };
  let rows = $derived.by(() => {
    if (!searching) return transcript.partialKey ? [...withTasks, draft] : withTasks;
    return transcript.partialKey ? [...withTasks, live, draft] : [...withTasks, live];
  });
  let delegateIds = $derived(delegations && new Set(delegations.map(child => child.conversationId)));
  let waitingOnCompaction = $derived(snapshot?.compactions?.some(task => task.blocking));
  let scheduled = $derived(!!(snapshot?.retry || snapshot?.compactions?.some(task => task.retry)));
  let now = $state(Date.now());

  // The host sends the backoff once. Count it down locally until the next snapshot.
  $effect(() => {
    if (!connected || !scheduled) return;
    now = Date.now();
    const timer = window.setInterval(() => { now = Date.now(); }, 1000);
    return () => window.clearInterval(timer);
  });
</script>

{#each rows as row (row.role === 'assistant' ? transcript.assistantKey(row) : row.id)}
  {#if row.role === 'live'}
    {#if snapshot?.liveSearches?.length}<SearchActivity searches={snapshot.liveSearches} live/>{/if}
  {:else if row.role === 'task'}
    {@render delegateActivity?.(row.task, ongoing(row.task))}
  {:else if row.role === 'gap'}
    {@render gap?.()}
  {:else if row.role === 'assistant' && row.id && row.id === snapshot?.pendingQuestionId}
    <div id={'message-' + row.id} data-message-id={row.id} class="waiting-response">
      <Mark size={20} /><span><bdi>{assistantName}</bdi> has {('questions' in row && row.questions && row.questions.length > 1) ? row.questions.length + ' questions' : 'a question'} for you</span>
    </div>
  {:else if row.role === 'tools'}
    <ToolGroup calls={row.calls} {transcript}/>
  {:else if delegateActivity && row.role === 'tool' && row.delegation}
    {#if !delegateIds?.has(row.delegation.conversationId)}
      {@render delegateActivity(row.delegation, false, row.text)}
    {/if}
  {:else}
    <ChatEntry msg={row} {assistantName} {userName} {anchor}
      branch={branch && row.id && row.branchable && (row.role === 'assistant' || transcript.before || row !== transcript.rows[0])
        ? () => branch?.(row) : undefined}/>
  {/if}
  {const end = $derived(transcript.ends.get(row))}
  {#if end}{@render seam?.(end)}{/if}
{/each}
{#if snapshot}
  {#if !snapshot.partial && waitingFor && snapshot.status === 'running' && !snapshot.retry && !waitingOnCompaction && !snapshot.liveTools.length && !snapshot.liveSearches?.length}
    <div class="waiting-response" role="status"><Mark size={20} /> Waiting for {waitingFor}…</div>
  {/if}
  {#if connected}
    {#if snapshot.retry}
      <div class="waiting-response" role="timer"><Mark size={20} /> {describeRetry(snapshot.retry, snapshot.retry.attempt, 'Retrying the model request', now)}</div>
    {/if}
    {#each snapshot.compactions ?? [] as task}
      <div class="waiting-response" role={task.retry ? 'timer' : 'status'}><Mark size={20} /> {describeCompaction(task, now)}</div>
    {/each}
  {/if}
  {#each snapshot.liveTools as tool, index (transcript.liveToolKey(index))}
    {#if tool.approval}
      {#key tool.approval.taskId}
        <WorkspaceApproval id={snapshot.id} name={tool.name} approval={tool.approval}/>
      {/key}
    {:else if !transcript.liveCall(tool)}
      <ToolActivity name={tool.name} status={tool.status} output={tool.output}/>
    {/if}
  {/each}
{/if}
