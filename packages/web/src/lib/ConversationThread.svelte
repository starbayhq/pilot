<script lang="ts">
  import { getAbortSignal, onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { ChatMessage, Delegation } from '@starbayhq/pilot-core/contracts';
  import { api, controlTimeout, getUnauthorizedHandler } from './api';
  import { focusRequest } from './approval-focus';
  import { onMissingUpdate, setConversationResync } from './watch-conversation';
  import { createScrollFollower } from './scroll-follow';
  import { entryOf, type ChatWorkspace, type MessageTarget } from './chat-workspace.svelte';
  import { activitySummary } from './tool-summary';
  import { loadMarkdown, markdownReady } from './ChatEntry.svelte';
  import Icon from './Icon.svelte';
  import SentMessage from './SentMessage.svelte';
  import TranscriptView from './TranscriptView.svelte';
  import WebArtifact from './WebArtifact.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { workspace, onScreen, onmissing, branch, children, showActivity }: {
    workspace: ChatWorkspace; showActivity: (key: string) => void;
    branch: (message: ChatMessage) => void;
    /** Whether the page is visible with nothing over the chat. */
    onScreen: boolean;
    onmissing: () => void;
    children: Snippet;
  } = $props();
  let { preview, report } = $derived(workspace);
  // Keyed by selection, so late callbacks always refer to the old chat.
  const owner = untrack(() => workspace.active);
  const { transcript: chat, id: selected } = owner;
  setConversationResync(() => owner.watch?.resync());
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());
  const followsTranscript = createScrollFollower(72);
  let transcript: HTMLDivElement;
  let ready = $derived(!!chat.snapshot);

  $effect(() => {
    if (markdownReady()) return;
    // Preload the formatter on the first draft or alongside an existing chat's snapshot.
    const { text, attachments } = workspace.runtime.draft;
    if (selected || preview || attachments.length || (text && !text.startsWith('/'))) void loadMarkdown();
  });

  // Follow new snapshots after message rendering. Scrolling near the end alone should not move the reader.
  $effect(() => {
    if (!chat.snapshot || !untrack(() => owner.follow)) return;
    markdownReady(); // Formatting the same snapshot may change its height.
    void tick().then(() => {
      if (!lifetime.signal.aborted && owner.follow) scrollToLatest();
    });
  });
  // An update can arrive before the event of an upward scroll. Look before it changes the page, which can move the reader too.
  $effect.pre(() => {
    if (chat.snapshot && transcript && untrack(() => owner.follow)) owner.follow = followsTranscript(transcript);
  });

  // A result counts as read once its end has been on screen. A reply that ends in a hidden page, behind a dialog or an
  // open panel, or above or below the part of the chat that the reader is at stays unread.
  let replying = $derived(chat.snapshot?.status === 'running' ? chat.snapshot.responseId : undefined);
  let overlaysChanged = $state(0);
  /** The element below the message `seen`. */
  const watchEnd = (seen: string) => (end: HTMLElement) => {
    void overlaysChanged;
    // On the way to a message, the page can show others that nobody has read.
    if (!onScreen || owner.jump) return;
    const running = replying;
    // Each result gets a new observer, which first reports after layout.
    const observer = new IntersectionObserver(entries => {
      if (entries.at(-1)!.isIntersecting && !document.querySelector('dialog:modal,:popover-open')) workspace.seen(owner.id, seen, running);
    }, { root: end.closest('.transcript') });
    observer.observe(end);
    return () => observer.disconnect();
  };

  owner.place = () => {
    if (owner.follow || !transcript) return;
    const edge = transcript.getBoundingClientRect().top;
    for (const message of transcript.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const { top, bottom } = message.getBoundingClientRect();
      if (bottom > edge) return { messageId: message.dataset.messageId!, top: top - edge };
    }
  };

  export function scrollToLatest() {
    owner.jump = undefined;
    transcript.scrollTop = transcript.scrollHeight;
    // A reader can scroll before the programmatic scroll event arrives.
    followsTranscript(transcript);
    owner.follow = true;
  }
  let transcriptHeight: number | undefined;
  function resizeTranscript(height: number) {
    if (transcriptHeight !== undefined && height !== transcriptHeight && selected && transcript && owner.follow) scrollToLatest();
    transcriptHeight = height;
  }

  /** A chat can open late. Whoever has started to write by then keeps the field they are in. */
  function typing() {
    const active = document.activeElement;
    return (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) && !!active.value;
  }
  function focusApproval() {
    scrollToLatest();
    // The dialog that held the focused button is gone, so focus moves to the request.
    if (!typing() && !focusRequest(transcript)) onmissing();
  }

  type HistorySource = 'earlier' | 'gap' | 'link';
  const unauthorized = getUnauthorizedHandler();
  let pageError = $state.raw<{ source: HistorySource; text: string }>();
  let history = $state.raw<{ source: HistorySource; done: Promise<void> }>();
  let pagingDisabled = $derived(workspace.busy || !!history);

  // A replacement link cancels its predecessor. Manual reads belong to the chat.
  function loadHistory(source: HistorySource, read: (signal: AbortSignal) => Promise<void>, ownerSignal = lifetime.signal) {
    if (history) return history.done;
    pageError = undefined;
    const signal = AbortSignal.any([ownerSignal, AbortSignal.timeout(30_000)]);
    const done = read(signal).catch(cause => {
      if (ownerSignal.aborted || unauthorized(cause)) return;
      const text = cause instanceof Error ? cause.message : 'Could not load history.';
      if (source === 'link') workspace.error ||= text;
      else pageError = { source, text };
    }).finally(() => history = undefined);
    history = { source, done };
    return done;
  }

  export function loadOlder(gap = false) {
    if (gap) return loadHistory('gap', signal => chat.readExcerpt(selected, signal));
    return loadHistory('earlier', async signal => {
      const cursor = chat.before;
      if (!cursor) return;
      const page = await chat.fetchEarlier(selected, cursor, signal);
      if (signal.aborted) return;
      // Measure both values before the browser can anchor the old rows during layout.
      const { scrollTop, scrollHeight } = transcript;
      chat.prepend(page, cursor);
      await tick();
      if (signal.aborted) return;
      transcript.scrollTop = scrollTop + transcript.scrollHeight - scrollHeight;
      followsTranscript(transcript);
    });
  }

  async function loadLater({ currentTarget: button, detail }: MouseEvent & { currentTarget: HTMLButtonElement }) {
    const gap = button.parentElement!;
    // A trailing tool may be replaced by a group as this page joins the previous one.
    const flow = gap.parentElement!;
    const index = detail === 0 ? Array.prototype.indexOf.call(flow.children, gap) : -1;
    const top = transcript.scrollTop;
    const following = owner.follow;
    await loadHistory('gap', signal => chat.readExcerpt(selected, signal));
    await tick();
    if (lifetime.signal.aborted || owner.jump) return;
    // A send or a jump to Latest can resume following while this page loads.
    if (!following && owner.follow) return scrollToLatest();
    // Disabling the button during the request does not always move focus to the body.
    const active = document.activeElement;
    if (index < 0 || transcript.scrollTop !== top || (active !== document.body && active !== button)) return;
    const first = flow.children[index] ?? flow.lastElementChild;
    if (first instanceof HTMLElement && first !== gap) {
      first.tabIndex = -1;
      first.focus();
    } else button.focus(); // A page can contain only internal entries.
  }

  // Only the latest destination should take focus when the first snapshot arrives.
  $effect(() => {
    if (!owner.jump || !ready) return;
    if (owner.jump === 'approval') focusApproval();
    else void jumpToMessage(owner.jump, getAbortSignal());
  });

  async function jumpToMessage({ messageId: id, top, end, file }: MessageTarget, signal: AbortSignal) {
    const trigger = document.activeElement;
    await tick();
    if (history) await history.done;
    // A result can end in a tool call, which has no ID of its own. Its end has one.
    const anchor = () => document.getElementById((end ? 'end-' : 'message-') + id);
    if (!signal.aborted && !anchor()) {
      await loadHistory('link', request => chat.readExcerpt(selected, request, id, end), signal);
      await tick();
    }
    // Page while the formatter loads. Position the link once the layout settles.
    if (!signal.aborted && !markdownReady()) {
      await loadMarkdown();
      await tick();
    }
    if (signal.aborted) return;
    owner.jump = undefined;
    // A specialist's result is shown with its task in the parent, even when its own transcript is closed.
    const place = file && 'artifact' in file ? document.getElementById('message-' + file.artifact.id + '.0')
      ?? document.getElementById('task:' + file.artifact.conversationId) : anchor();
    let target = end ? place?.previousElementSibling as HTMLElement | null | undefined : place;
    if (target && file && 'index' in file) {
      const disclosure = target.querySelectorAll('.sent-files li')[file.index]?.querySelector('details');
      if (disclosure) { disclosure.open = true; target = disclosure; }
    }
    // Back and Forward return to the reading position. Only a link points out its message.
    if (top !== undefined) {
      if (!target) return scrollToLatest();
      transcript.scrollTop += target.getBoundingClientRect().top - transcript.getBoundingClientRect().top - top;
      owner.follow = followsTranscript(transcript);
      return;
    }
    const active = document.activeElement;
    const restoreFocus = active === document.body || (active === trigger && !typing());
    if (target) {
      // Show a message that is taller than the page from its beginning.
      target.scrollIntoView({ block: target.offsetHeight > transcript.clientHeight ? 'start' : 'center' });
      owner.follow = followsTranscript(transcript);
      target.tabIndex = -1;
      if (restoreFocus) target.focus({ preventScroll: true });
      target.animate([{ outline: '2px solid var(--pilot-accent)' }, { outline: '2px solid transparent' }], 1900);
    } else {
      scrollToLatest();
      workspace.error ||= 'Could not show that message in this chat.';
      if (restoreFocus) onmissing();
    }
  }

  const expandedDelegates = new SvelteSet<string>();
  const cancellingDelegates = new SvelteSet<string>();
  async function cancelDelegation({ conversationId, assignmentId }: Delegation) {
    const id = selected;
    if (!id || !assignmentId || cancellingDelegates.has(assignmentId)) return;
    workspace.error = '';
    cancellingDelegates.add(assignmentId);
    try {
      await api(`conversations/${id}/delegations/${conversationId}/cancel`, 'POST', { assignmentId }, controlTimeout());
      onMissingUpdate(owner.watch?.resync, () => !!owner.delegations?.some(task =>
        task.conversationId === conversationId && task.assignmentId === assignmentId &&
        (task.status === 'running' || task.status === 'waiting')));
    } catch (cause) { if (!lifetime.signal.aborted) report(cause); }
    finally { cancellingDelegates.delete(assignmentId); }
  }
</script>

{#snippet delegateActivity(child: Delegation, live: boolean, result?: string)}
  {const { title: name, conversationId, assignmentId, status } = $derived(child)}
  {const expanded = $derived(expandedDelegates.has(conversationId))}
  {const waiting = $derived(live && !!child.approvals?.length)}
  <div class="delegation" id={'task:' + conversationId}>
    <div class="delegation-head">
      <button type="button" aria-expanded={expanded} onclick={() => {
        if (expanded) expandedDelegates.delete(conversationId);
        else expandedDelegates.add(conversationId);
      }}><span class="disclosure"><Icon name="chevron"/></span><span class="delegate-title" title={name}>{name}<span class="visually-hidden"> transcript</span></span> <span class={['delegate-status', { attention: waiting }]}>· {waiting ? 'waiting for approval' : status}</span></button>
      {#if live && assignmentId}
        {#key assignmentId}
          <button class="delegate-cancel" type="button" aria-label={'Cancel task: ' + name} disabled={cancellingDelegates.has(assignmentId)} onclick={() => cancelDelegation(child)}>Cancel</button>
        {/key}
      {/if}
    </div>
    {#if expanded}
      {#key conversationId}
        {#await import('./DelegateTranscript.svelte') then { default: DelegateTranscript }}
          <DelegateTranscript id={conversationId} {name} {live} failure={status === 'failed' ? result : undefined}/>
        {/await}
      {/key}
    {:else if waiting}
      <div class="delegate-approvals">
        {#each child.approvals ?? [] as { name, approval } (approval.taskId)}
          <WorkspaceApproval id={conversationId} {name} {approval}/>
        {/each}
      </div>
    {/if}
  </div>
  {#each child.artifacts ?? [] as artifact (artifact.id)}<WebArtifact {artifact} anchor/>{/each}
{/snippet}

<!-- Dialogs and popovers belong to many components. Their events do not bubble. -->
<svelte:document onclosecapture={() => overlaysChanged++} ontogglecapture={() => overlaysChanged++}/>

<div class="thread-area" data-assistant-name={workspace.runtime.agent?.assistantName ?? ''}>
  <div data-pilot-region="transcript" data-pilot-message-links class="transcript" bind:this={transcript}
    bind:clientHeight={null, resizeTranscript} onscroll={() => {
      // A queued scroll from the previous location must not resume following during a jump. After a change of height,
      // the reader has not scrolled either. One can also arrive after the chat has closed.
      if (transcript && !owner.jump && transcript.clientHeight === transcriptHeight) owner.follow = followsTranscript(transcript);
    }}>
    {#if !selected && !preview}
      {@render children()}
    {:else}
      <div class="thread transcript-flow">
        {#if chat.before}
          <button disabled={pagingDisabled} onclick={() => loadOlder()}>{history?.source === 'earlier' ? 'Loading earlier messages…' : 'Load earlier messages'}</button>
          {#if pageError?.source === 'earlier'}<p role="alert" class="error">{pageError.text}</p>{/if}
        {/if}
        <TranscriptView transcript={chat} branch={workspace.controlsDisabled ? undefined : branch} assistantName={workspace.runtime.agent?.assistantName || 'Pilot'} {delegateActivity} connected={owner.connection === 'Connected'} anchor>
          {#snippet work(group)}
            {const line = $derived(activitySummary(group))}
            <button class="activity-line" aria-haspopup="dialog" aria-controls="side-panel" onclick={() => showActivity(line.key)}>
              <Icon name="chevron"/><span><bdi>{line.text}</bdi>{#if line.problem}<span class="error">{" · "}{line.problem}</span>{/if}</span>
            </button>
          {/snippet}
          {#snippet seam(seen: string)}
            <div id={'end-' + entryOf(seen)} style:margin="0" {@attach watchEnd(seen)}></div>
          {/snippet}
          {#snippet gap()}
            <div class="history-gap">
              <button disabled={pagingDisabled} onclick={loadLater}>{history?.source === 'gap' ? 'Loading messages…' : 'Load messages in between'}</button>
              {#if pageError?.source === 'gap'}<span role="alert" class="error">{pageError.text}</span>{/if}
            </div>
          {/snippet}
        </TranscriptView>
        {#if preview}
          <article class="user">
            <SentMessage speaker="You" text={preview.text} pendingFiles={preview.files}
              delivery={preview.messageId ? 'Sent' : workspace.pending?.retrying ? 'No answer yet. Sending again…' : 'Sending…'}/>
          </article>
        {/if}
      </div>
    {/if}
  </div>
  {#if ready && !owner.follow}
    <button class="jump" title="Latest message" aria-label="Latest message" onclick={scrollToLatest}>
      <Icon name="down"/><span>Latest message</span>
    </button>
  {/if}
</div>
