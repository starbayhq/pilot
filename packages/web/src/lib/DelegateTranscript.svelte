<script lang="ts">
  import { getAbortSignal, onDestroy } from 'svelte';
  import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
  import { Transcript } from './transcript.svelte';
  import { watchConversation } from './watch-conversation';
  import { getUnauthorizedHandler, request } from './api';
  import { describeRunError } from './status-text';
  import ToolGroup from './ToolGroup.svelte';
  import TranscriptView from './TranscriptView.svelte';

  let { id: task, name, live: ongoing, failure }: {
    id: string; name: string; live: boolean; failure?: string;
  } = $props();
  // Every update of the chat passes these again. Only a different value should read the transcript again.
  const id = $derived(task), live = $derived(ongoing);
  const handleUnauthorized = getUnauthorizedHandler();
  const transcript = new Transcript();
  let error = $state('');
  let paging = $state(false);
  let retry = $state(0);
  let reconnecting = $state(false);
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());

  function report(cause: unknown) {
    if (!handleUnauthorized(cause)) error = cause instanceof Error ? cause.message : 'Could not load the transcript.';
  }
  $effect(() => {
    void retry;
    error = '';
    reconnecting = false;
    if (!live) return;
    return watchConversation(id, next => {
      reconnecting = false;
      error = '';
      transcript.apply(next);
    }, () => { reconnecting = true; error = 'Reconnecting to the transcript…'; },
    () => { reconnecting = false; error = 'Reload to use this server version.'; });
  });

  // The stream starts with a full snapshot. On a sustained failure, a GET also
  // exposes HTTP errors (including 401) that EventSource hides.
  $effect(() => {
    if (live && !reconnecting) return;
    void retry;
    const signal = getAbortSignal();
    request<ConversationSnapshot>('conversations/' + id, { signal }).then(next => {
      if (!signal.aborted) transcript.apply(next);
    }).catch(cause => { if (!signal.aborted) report(cause); });
  });

  async function loadEarlier() {
    const before = transcript.before;
    if (!before || paging) return;
    paging = true;
    try {
      const page = await transcript.fetchEarlier(id, before, lifetime.signal);
      if (!lifetime.signal.aborted) transcript.prepend(page, before);
    } catch (cause) { if (!lifetime.signal.aborted) report(cause); }
    finally { paging = false; }
  }
</script>

<section class="delegate-transcript transcript-flow" aria-label={name + ' transcript'}>
  {#if error}
    <p role="alert">{error} <button type="button" onclick={() => retry++}>Retry</button></p>
  {:else if !transcript.snapshot}
    <p role="status">Loading transcript…</p>
  {/if}
  {#if transcript.before}
    <button type="button" onclick={loadEarlier} disabled={paging}>Load earlier messages</button>
  {/if}
  <TranscriptView {transcript} assistantName={name} userName="Delegated task" waitingFor={live ? name : null} connected={live && !error}>
    {#snippet work(group)}<ToolGroup {group} follow/>{/snippet}
  </TranscriptView>
  {#if failure}<div class="error">{failure}</div>
  {:else if !live && transcript.snapshot?.error}
    <div class="error">{describeRunError(transcript.snapshot.error, transcript.snapshot.failureReason)}</div>
  {/if}
</section>

<style>
  .delegate-transcript { --entry-gap:1rem; padding-block:.8rem; border-top:1px solid var(--line); }
  .delegate-transcript p { font-size:.78rem; color:var(--muted); }
</style>
