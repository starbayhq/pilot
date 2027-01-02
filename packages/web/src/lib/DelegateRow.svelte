<script lang="ts">
  import { untrack } from 'svelte';
  import type { Delegation } from '@starbayhq/pilot-core/contracts';
  import type { ChatWorkspace } from './chat-workspace.svelte';
  import { api, controlTimeout } from './api';
  import { onMissingUpdate } from './watch-conversation';
  import Icon from './Icon.svelte';
  import { now, runningTime } from './MessageActions.svelte';

  let { child, workspace, open, expanded }: {
    child: Delegation; workspace: ChatWorkspace; open: () => void; expanded?: boolean;
  } = $props();
  const { title: name, conversationId, assignmentId, status } = $derived(child);
  const model = $derived(child.model && (workspace.runtime.models.find(({ id }) => id === child.model)?.name ?? child.model));
  const waiting = $derived(!!child.approvals?.length);
  const owner = untrack(() => workspace.active), cancellingDelegates = owner.cancelling;
  async function cancelDelegation({ conversationId, assignmentId }: Delegation) {
    const id = owner.id;
    if (!id || !assignmentId || cancellingDelegates.has(assignmentId)) return;
    workspace.error = '';
    cancellingDelegates.add(assignmentId);
    try {
      await api(`conversations/${id}/delegations/${conversationId}/cancel`, 'POST', { assignmentId }, controlTimeout());
      onMissingUpdate(owner.watch?.resync, () => !!owner.delegations?.some(task =>
        task.conversationId === conversationId && task.assignmentId === assignmentId &&
        (task.status === 'running' || task.status === 'waiting')));
    } catch (cause) { if (owner === workspace.active) workspace.report(cause); }
    finally { cancellingDelegates.delete(assignmentId); }
  }
</script>

<div class="delegation-head">
  <button type="button" aria-expanded={expanded} data-child={conversationId} onclick={open}>
    <span class="disclosure"><Icon name="chevron"/></span>
    <span class="delegate-title" title={name}>{name}<span class="visually-hidden"> transcript</span></span>
    <span class={['delegate-status', { attention: waiting, failed: status === 'failed' }]}>
      {expanded === undefined ? '' : '· '}{model ? model + ' · ' : ''}{waiting ? 'waiting for approval' : status === 'running' ? runningTime(child.startedAt, $now) : status}
    </span>
  </button>
  {#if (status === 'running' || status === 'waiting') && assignmentId}
    {#key assignmentId}
      <button class="delegate-cancel" type="button" aria-label={'Cancel task: ' + name} disabled={cancellingDelegates.has(assignmentId)} onclick={() => cancelDelegation(child)}>Cancel</button>
    {/key}
  {/if}
</div>
