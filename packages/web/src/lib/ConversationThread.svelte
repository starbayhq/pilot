<script lang="ts">
  import { getAbortSignal, onDestroy, tick, untrack, type Snippet } from 'svelte';
  import DelegateRow from './DelegateRow.svelte';
  import type { ChatMessage, Delegation } from '@starbayhq/pilot-core/contracts';
  import { getUnauthorizedHandler } from './api';
  import { focusRequest } from './approval-focus';
  import { setConversationResync } from './watch-conversation';
  import { createScrollFollower } from './scroll-follow';
  import { entryOf, type ChatWorkspace, type MessageTarget } from './chat-workspace.svelte';
  import type { TaskTarget } from './transcript.svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import ActivityGroup from './ActivityGroup.svelte';
  import { foldSteps } from './tool-summary';
  import { loadMarkdown, markdownReady } from './ChatEntry.svelte';
  import Icon from './Icon.svelte';
  import SentMessage from './SentMessage.svelte';
  import TranscriptView from './TranscriptView.svelte';
  import WebArtifact from './WebArtifact.svelte';
  import WorkspaceApproval, { delayDecisions } from './WorkspaceApproval.svelte';

  let { workspace, onScreen, onmissing, branch, children, showActivity, viewing }: {
    workspace: ChatWorkspace; showActivity: (target: TaskTarget) => void; viewing?: TaskTarget['child'];
    branch: (message: ChatMessage) => void;
    /** Whether the page is visible with nothing over the chat. */
    onScreen: boolean;
    onmissing: () => void;
    children: Snippet;
  } = $props();
  let { preview } = $derived(workspace);
  // Keyed by selection, so late callbacks always refer to the old chat.
  const owner = untrack(() => workspace.active);
  const { transcript: chat, id: selected } = owner;
  let focusedActivity: string | undefined;
  const openActivity = new SvelteSet<string>();
  const lines = $derived.by(() => {
    const rows = chat.rows;
    // Only saved results can be finished. Streaming output doesn't change these groups.
    return untrack(() => foldSteps(rows, focusedActivity, openActivity));
  });
  function toggleActivity(id: string) {
    if (!openActivity.delete(id)) openActivity.add(id);
    void keepPlace();
  }
  /** Opening steps moves the end of the chat away from a reader who has not scrolled. The next update must not pull them there. */
  async function keepPlace() {
    await tick();
    if (!lifetime.signal.aborted && !owner.jump) owner.follow = followsTranscript(transcript, true);
  }
  setConversationResync(() => owner.watch?.resync());
  $effect(() => { if (onScreen) untrack(delayDecisions); });
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());
  const followsTranscript = createScrollFollower(72);
  let transcript: HTMLDivElement;
  let ready = $derived(!!chat.snapshot);
  let atStart = $state(false);
  // On narrow screens the jump buttons resize the transcript. Keep the pressed target
  // under the pointer even when the last scroll event arrives during the press.
  let pressedFollow = $state<boolean>();
  function release() { pressedFollow = undefined; }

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
  // One observer for all replies. Recheck the visible ends when an overlay closes or the reply ends.
  const endObserver: IntersectionObserver | undefined = $derived.by(() => {
    void overlaysChanged;
    // On the way to a message, the page can show others that nobody has read.
    if (!onScreen || owner.jump) return;
    const running = replying;
    // A rounded scroll offset can leave the end a fraction of a pixel below the transcript.
    return new IntersectionObserver((entries, observer) => {
      if (lifetime.signal.aborted || observer !== endObserver || document.querySelector('dialog:modal,:popover-open')) return;
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting && target.isConnected) workspace.seen(owner.id, target.getAttribute('data-end')!, running);
      }
    }, { root: transcript, rootMargin: '0px 0px 1px' });
  });
  function watchEnd(end: HTMLElement) {
    const observer = endObserver;
    if (!observer) return;
    observer.observe(end);
    return () => observer.unobserve(end);
  }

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

  type HistorySource = 'earlier' | 'start' | 'gap' | 'link' | 'olderSteps' | 'laterSteps';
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

  // Tasks shares the chat's history request. Only the control that started it reports an error.
  export const activityHistory = {
    get disabled() { return pagingDisabled; },
    get loading() { return history?.source; },
    get error() { return pageError; },
    load: loadOlder
  };

  function loadOlder(source: 'earlier' | 'olderSteps' | 'laterSteps' = 'earlier', gap = false) {
    if (gap) return loadHistory(source, signal => chat.readExcerpt(selected, signal));
    return loadHistory(source, async signal => {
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

  // The steps of a long reply can fill the first page. Load the message that they answer too.
  let loadedPrompt = false;
  $effect(() => {
    if (loadedPrompt || !chat.before || pagingDisabled || owner.jump || chat.rows.some(row => row.role === 'user')) return;
    loadedPrompt = true;
    untrack(() => void loadOlder());
  });

  /** Loads what is left of the chat and shows its beginning. */
  function goToStart() {
    const trigger = document.activeElement, following = owner.follow;
    return loadHistory('start', async signal => {
      await chat.readStart(selected, signal, () => !owner.jump && (following || !owner.follow));
      await tick();
      if (signal.aborted || owner.jump) return;
      if (!following && owner.follow) return scrollToLatest();
      if (chat.before) return;
      transcript.scrollTop = 0;
      owner.follow = followsTranscript(transcript, true);
      // The button goes away at the start.
      const active = document.activeElement, first = transcript.querySelector<HTMLElement>('[data-message-id]');
      if (!first || (active !== document.body && active !== trigger) || typing()) return;
      first.tabIndex = -1;
      first.focus({ preventScroll: true });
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
    const anchor = () => file && 'artifact' in file
      ? document.getElementById('task:' + file.artifact.conversationId) ?? document.getElementById('message-' + file.artifact.id + '.0')
      : document.getElementById((end ? 'end-' : 'message-') + id);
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
    const place = anchor();
    let target = end ? place?.previousElementSibling as HTMLElement | null | undefined : place;
    if (target && file && 'index' in file) {
      const disclosure = target.querySelectorAll('.sent-files li')[file.index]?.querySelector('details');
      if (disclosure) { disclosure.open = true; target = disclosure; }
    }
    // Back and Forward return to the reading position. Only a link points out its message.
    if (top !== undefined) {
      if (!target) return scrollToLatest();
      transcript.scrollTop += target.getBoundingClientRect().top - transcript.getBoundingClientRect().top - top;
      owner.follow = followsTranscript(transcript, true);
      return;
    }
    const active = document.activeElement;
    const restoreFocus = active === document.body || (active === trigger && !typing());
    if (target) {
      // Show a message that is taller than the page from its beginning.
      target.scrollIntoView({ block: target.offsetHeight > transcript.clientHeight ? 'start' : 'center' });
      owner.follow = followsTranscript(transcript, true);
      target.tabIndex = -1;
      if (restoreFocus) target.focus({ preventScroll: true });
      target.animate([{ outline: '2px solid var(--pilot-accent)' }, { outline: '2px solid transparent' }], 1900);
    } else {
      scrollToLatest();
      workspace.error ||= 'Could not show that message in this chat.';
      if (restoreFocus) onmissing();
    }
  }

</script>

{#snippet delegateActivity(child: Delegation, show: boolean)}
  {#if show}
    <div class="delegation" id={'task:' + child.conversationId}>
      <DelegateRow {child} {workspace} expanded={viewing?.conversationId === child.conversationId && viewing.assignmentId === child.assignmentId} open={() => showActivity({ child, direct: true })}/>
      {#if child.approvals?.length}
        <div class="delegate-approvals">
          {#each child.approvals as { name, approval } (approval.taskId)}
            <WorkspaceApproval id={child.conversationId} {name} {approval}/>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
  {#each child.artifacts ?? [] as artifact (artifact.id)}<WebArtifact {artifact} anchor/>{/each}
{/snippet}

<!-- Dialogs and popovers belong to many components. Their events do not bubble. -->
<svelte:window onpointerupcapture={release} onpointercancelcapture={release} onblur={release}/>
<svelte:document onclosecapture={() => overlaysChanged++} ontogglecapture={({ target }) => {
  if (target instanceof HTMLElement && target.matches('[popover]:not(:popover-open)')) overlaysChanged++;
}}/>

<div class="thread-area" data-assistant-name={workspace.runtime.agent?.assistantName ?? ''}>
  <!-- svelte-ignore a11y_no_static_element_interactions (Only holds the jump button still while a pointer is down.) -->
  <div data-pilot-region="transcript" data-pilot-message-links class="transcript" bind:this={transcript}
    onpointerdowncapture={() => pressedFollow = owner.follow}
    ontogglecapture={({ target }) => {
      // Look after the step itself has heard this event, because only then it shows what is inside.
      if (target instanceof Element && target.closest('.activity,.bubble')) target.addEventListener('toggle', keepPlace, { once: true });
    }}
    bind:clientHeight={null, resizeTranscript} onscroll={() => {
      // A queued scroll from the previous location must not resume following during a jump. After a change of height,
      // the reader has not scrolled either. One can also arrive after the chat has closed.
      if (transcript && !owner.jump && transcript.clientHeight === transcriptHeight) owner.follow = followsTranscript(transcript);
      atStart = transcript.scrollTop < 72;
    }}>
    {#if !selected && !preview}
      {@render children()}
    {:else}
      <div class="thread transcript-flow">
        {#if chat.before}
          <div class="earlier">
            <button disabled={pagingDisabled} onclick={() => loadOlder()}>{history?.source === 'earlier' ? 'Loading earlier messages…' : 'Load earlier messages'}</button>
            <button disabled={pagingDisabled} onclick={goToStart}>{history?.source === 'start' ? 'Loading all messages…' : 'Go to first message'}</button>
          </div>
          {#if pageError?.source === 'earlier' || pageError?.source === 'start'}<p role="alert" class="error">{pageError.text}</p>{/if}
        {/if}
        <TranscriptView transcript={chat} branch={workspace.controlsDisabled ? undefined : branch} assistantName={workspace.runtime.agent?.assistantName || 'Pilot'} {delegateActivity} connected={owner.connection === 'Connected'} anchor>
          {#snippet work(group)}
            {const rows = $derived(lines.get(group))}
            {#if rows !== null}
              <ActivityGroup rows={rows ?? [group]} open={openActivity.has(group.id)} toggle={() => toggleActivity(group.id)}
                onfocus={() => focusedActivity = group.id} showInTasks={key => showActivity({ key })}/>
            {/if}
          {/snippet}
          {#snippet seam(seen: string)}
            {#key seen}<div id={'end-' + entryOf(seen)} data-end={seen} style:margin="0" {@attach watchEnd}></div>{/key}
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
              delivery={preview.messageId ? 'Sent' : workspace.pending?.copying ? 'Making a separate copy of the project…' : workspace.pending?.retrying ? 'No answer yet. Sending again…' : 'Sending…'}/>
          </article>
        {/if}
      </div>
    {/if}
  </div>
  {#if ready && !(pressedFollow ?? owner.follow)}
    <div class="jump">
      {#if !atStart}
        <button title="First message" aria-label="First message" disabled={pagingDisabled} onclick={goToStart}><Icon name="send"/><span>First message</span></button>
      {/if}
      <button title="Latest message" aria-label="Latest message" onclick={scrollToLatest}><Icon name="down"/><span>Latest message</span></button>
    </div>
  {/if}
</div>
