<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { ChatMessage, Delegation } from '@starbayhq/pilot-core/contracts';
  import { ongoing, type Activity, type Row, type Transcript } from './transcript.svelte';
  import { describeCompaction, describeRetry } from './status-text';
  import ChatEntry from './ChatEntry.svelte';
  import Mark from './Mark.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { transcript, branch, assistantName, userName = 'You', anchor = false,
    waitingFor = 'response', connected, work, delegateActivity, gap, seam }: {
    transcript: Transcript; work: Snippet<[Activity]>; gap?: Snippet;
    branch?: (message: ChatMessage) => void;
    /** Rendered below each reply that has ended and each routine that could not start, with the last message there. */
    seam?: Snippet<[string]>;
    assistantName: string; userName?: string; anchor?: boolean; waitingFor?: string | null; connected: boolean;
    delegateActivity?: Snippet<[Delegation, boolean]>;
  } = $props();

  let snapshot = $derived(transcript.snapshot);
  const running = $derived(snapshot?.status === 'running');
  const question = $derived(snapshot?.pendingQuestionId);
  let delegations = $derived(snapshot?.delegations);
  // Each task stays below the turn that last mentions it, so that later messages follow it. It stays at the end while it
  // runs, and until the chat says how it ended or the owner stops it.
  let withTasks = $derived.by(() => {
    if (!delegateActivity || !delegations?.length) return transcript.rows;
    const mentions = new Map<string, { turn: number; ended: boolean; delivered: boolean }>();
    let turn = 0, first = 0;
    for (const row of transcript.rows) {
      if (row.role === 'user') turn++;
      else if (row.role === 'gap') first = ++turn;
      else if ('delegation' in row && row.delegation) {
        const key = 'result:' + row.id;
        mentions.set(row.delegation.conversationId, { turn, ended: !ongoing(row.delegation),
          delivered: row.delegation.status === 'completed' && (row.role === 'system' || !!row.delegation.artifacts?.length || transcript.stepKey(key) !== key) });
      }
    }
    // Messages that are not loaded mention the others. The first turn below them can be the end of the same one.
    const turns = Map.groupBy(delegations, task => {
      const mention = mentions.get(task.conversationId);
      return ongoing(task) || (mention && !mention.ended && task.status !== 'stopped') ? turn : mention?.turn ?? first;
    });
    const tasks = (turn: number) => (turns.get(turn) ?? []).map(task => ({ role: 'task', id: 'task:' + task.conversationId, task,
      show: task.status !== 'completed' || !mentions.get(task.conversationId)?.delivered }) as const);
    let next = 0;
    return [...transcript.rows.flatMap<Row | ReturnType<typeof tasks>[number]>(row => row.role === 'user' || row.role === 'gap' ? [...tasks(next++), row] : [row]), ...tasks(turn)];
  });
  const live = { role: 'live', id: Symbol() } as const;
  let hasLiveWork = $derived(!!transcript.live.length);
  // Keep the row stable across chunks. Only its text depends on the current snapshot.
  const draft = { role: 'assistant' as const, id: undefined, get text() { return snapshot!.partial; } };
  let rows = $derived.by(() => {
    if (!hasLiveWork) return transcript.partialKey ? [...withTasks, draft] : withTasks;
    return transcript.partialKey ? [...withTasks, live, draft] : [...withTasks, live];
  });
  // One reply can hold many notes and steps. The first names the speaker, and the last is the answer.
  let replying = $derived.by(() => {
    const continued = new Set<unknown>(), followed = new Set<unknown>();
    let last: unknown;
    for (const row of rows) {
      if (row.role === 'user' || row.role === 'gap' || row.role === 'system') last = undefined;
      else if (row.role === 'assistant') {
        if (last) { continued.add(row); followed.add(last); }
        last = row;
      }
    }
    if (last && running) followed.add(last);
    return { continued, followed, speaking: !!last };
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

{#snippet beacon()}{#if replying.speaking}<span class="pulse" aria-hidden="true"></span>{:else}<Mark size={20} />{/if}{/snippet}

{#each rows as row (row.role === 'assistant' ? transcript.assistantKey(row) : row.id)}
  {#if row.role === 'live'}
    {#each transcript.live as group (group.id)}{@render work(group)}{/each}
  {:else if row.role === 'task'}
    {@render delegateActivity?.(row.task, row.show)}
  {:else if row.role === 'gap'}
    {@render gap?.()}
  {:else if anchor && row.role === 'assistant' && row.id && row.id === question}
    <div id={'message-' + row.id} data-message-id={row.id} class="waiting-response">
      <Mark size={20} /><span><bdi>{assistantName}</bdi> has {('questions' in row && row.questions && row.questions.length > 1) ? row.questions.length + ' questions' : 'a question'} for you</span>
    </div>
  {:else if row.role === 'tools' || row.role === 'search'}
    {@render work(row)}
  {:else if delegateActivity && row.role === 'tool' && row.delegation}
    {#if !delegateIds?.has(row.delegation.conversationId)}
      {@render delegateActivity(row.delegation, true)}
    {/if}
  {:else}
    <ChatEntry msg={row} continued={replying.continued.has(row)} followed={replying.followed.has(row)} {assistantName} {userName} {anchor} branch={branch && row.id && row.branchable ? () => branch?.(row) : undefined}/>
  {/if}
  {const end = $derived(transcript.ends.get(row))}
  {#if end}{@render seam?.(end)}{/if}
{/each}
{#if snapshot}
  {#if !snapshot.partial && waitingFor && running && !snapshot.retry && !waitingOnCompaction && !snapshot.liveTools.length && !snapshot.liveSearches?.length}
    <div class="waiting-response" role="status">{@render beacon()} Waiting for {waitingFor}…</div>
  {/if}
  {#if connected}
    {#if snapshot.retry}
      <div class="waiting-response" role="timer">{@render beacon()} {describeRetry(snapshot.retry, snapshot.retry.attempt, 'Retrying the model request', now)}</div>
    {/if}
    {#each snapshot.compactions ?? [] as task}
      <div class="waiting-response" role={task.retry ? 'timer' : 'status'}>{@render beacon()} {describeCompaction(task, now)}</div>
    {/each}
  {/if}
  {#if anchor}
    {#each transcript.approvals as { name, approval } (approval.taskId)}
      <WorkspaceApproval id={snapshot.id} {name} {approval} offline={snapshot.offline}/>
    {/each}
  {/if}
{/if}
