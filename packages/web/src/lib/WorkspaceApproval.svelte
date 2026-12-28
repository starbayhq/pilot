<script module lang="ts">
  // Shared by all cards, so that a press on one also delays the card that moves into its place.
  let presses = $state(0);
  // The blocks of Hebrew, Arabic and the other scripts that Unicode writes from right to left.
  const rightToLeft = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
</script>

<script lang="ts">
  import Icon from './Icon.svelte';
  import { onMount, tick } from 'svelte';
  import { visibleArguments, type WorkspaceApprovalRequest } from '@starbayhq/pilot-core/contracts';
  import { api, controlTimeout, getUnauthorizedHandler, Unreachable } from './api';
  import { followRequests } from './approval-focus';
  import { getConversationResync, onMissingUpdate } from './watch-conversation';
  import { multilineArguments, requestedEdit } from './approval-text';
  import EditReview from './EditReview.svelte';
  import { describeSchedule } from './routine-schedule';
  import { localShellHint } from './workspace-choice';

  let { id, name, approval }: {
    id: string; name: string; approval: WorkspaceApprovalRequest;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  // Each request of a task has its own park. Approving a stale request asks again under the current workspace,
  // with the same task ID and the next park.
  let request = $derived(approval.taskId + '#' + approval.park + (approval.stale ? ':stale' : ''));
  const resync = getConversationResync();
  let confirmed = $state('');
  let decided = $state('');
  let error = $state('');
  let pending = $derived(decided === request && !error);
  let routine = $derived(approval.routine);
  let source = $derived(routine?.prompt ?? approval.arguments);
  let text = $derived(visibleArguments(source).arguments);
  let edit = $derived(name === 'edit' && requestedEdit(text));
  let reviewing = $state(false);
  let multiline = $derived(name === 'edit' || routine ? [] : multilineArguments(text));
  let box: HTMLPreElement;
  let more = $state(false);
  let actions: HTMLDivElement;
  // A request takes a decision once it has been on screen for a moment. Otherwise the second click of a
  // double-click, or a held key, would decide a request that has only just appeared.
  let ready = $state(false);

  $effect(() => {
    void request;
    void presses;
    ready = false;
    let timer: number | undefined;
    const observer = new IntersectionObserver(entries => {
      window.clearTimeout(timer);
      ready = false;
      if (entries.at(-1)!.isIntersecting) timer = window.setTimeout(() => ready = true, 700);
    });
    observer.observe(actions);
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  });

  onMount(() => {
    const transcript = actions.closest('.thread')!, flow = actions.closest('.delegation, .transcript-flow')!;
    return () => { if (decided) void tick().then(() => followRequests(transcript, flow)); };
  });

  function measure() {
    more = box.scrollHeight - box.scrollTop - box.clientHeight > 2;
  }
  $effect(() => {
    void text;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (confirmed === request) return onMissingUpdate(resync);
  });

  async function decide(allow: boolean) {
    const accepted = ready && !pending;
    presses++;
    if (!accepted) return;
    // The decision names the request this card shows. Core refuses it when the task waits on another request.
    const { taskId, park } = approval;
    const key = request;
    decided = key;
    error = '';
    try {
      await api(`conversations/${id}/workspace-approvals/${taskId}`, 'POST', { allow, park }, controlTimeout());
      if (key === request) confirmed = key;
    } catch (cause) {
      if (!handleUnauthorized(cause) && key === request) error = (cause instanceof Error && cause.message) || 'Could not send the decision.';
      // The decision may have arrived. The stream can be on the same dead connection.
      if (cause instanceof Unreachable) resync();
    }
  }
</script>

<section aria-label="Workspace approval">
  <strong>
    {#if routine}{name === 'update_routine' ? 'Save this changed routine' : name === 'pause_routine' ? 'Resume this routine' : 'Schedule this routine'}?
    {:else if approval.external}Approve {name}?
    {:else}Approve {name} in {approval.workspaceName ?? 'this workspace'}?{/if}
  </strong>
  {#if routine}
    <p>{routine.name}<br>{describeSchedule(routine.schedule)}</p>
    <p class="note">
      {#if routine.workspaceName}Workspace · {routine.workspaceName}.{/if}
      {#if routine.condition}On that schedule, Pilot checks the {routine.condition.scope ?? 'system'} service {routine.condition.name} and sends this prompt when it starts or stops:
      {:else}Pilot sends this prompt on that schedule:{/if}
    </p>
  {:else if approval.external}
    <p class="note">
      {#if name === 'service_logs'}This reads logs on the computer that runs Pilot. They can contain secrets, and the model provider receives what it returns.
      {:else if name === 'search_chats'}This looks for any of these words in your other chats. The model provider of this chat receives messages from up to five of them.
      {:else}This tool works outside the project and may change data there.{/if}
      YOLO does not cover it.
    </p>
  {/if}
  {#if approval.location === 'local' && (name === 'bash' || name === 'bash_background')}
    <p class="note">{localShellHint}</p>
  {/if}
  {#if approval.hiddenCharacters || text !== source}
    <p class="warning">This request contains hidden or direction-changing characters, shown as \u escapes. Review it carefully before approving.</p>
  {/if}
  {#if routine && rightToLeft.test(text)}
    <p class="note">This prompt has right-to-left text. Names, numbers and symbols beside it can appear in another order than Pilot sends them.</p>
  {/if}
  {#if approval.stale}
    <p class="note">{approval.external ? 'The tool has changed since this request, or is unavailable. Deny ends it. Approve can run the call at once, make Pilot ask again, or fail.'
      : 'The workspace has changed since this request, or is unavailable. Deny ends it. Approve runs nothing yet: Pilot asks again if it can, and otherwise the call fails.'}</p>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The tool arguments must be keyboard-scrollable.) -->
  <pre bind:this={box} class={{ exact: !routine }} dir={routine ? 'auto' : undefined} tabindex="0" onscroll={measure}>{text}</pre>
  {#if more}<p class="note"><span aria-hidden="true">↓ </span>More below. Scroll to review the whole request.</p>{/if}
  {#if decided === request && error}<p class="error" role="alert">{error}</p>{/if}
  {#if edit}
    <details class="review" bind:open={reviewing}>
      <summary class="activity-heading"><span class="caret"><Icon name="chevron"/></span>Review {edit.edits.length} replacement{edit.edits.length === 1 ? '' : 's'}</summary>
      {#if reviewing}<EditReview {edit} pending/>{/if}
    </details>
  {:else if multiline.length}
    <details>
      <summary class="activity-heading"><span class="caret"><Icon name="chevron"/></span>Read multiline arguments</summary>
      {#each multiline as field}
        <h3>{field.name}</h3>
        <pre class="exact">{field.text}</pre>
      {/each}
    </details>
  {/if}
  <!-- The buttons keep focus, and see an early press, while they are unavailable. -->
  <div bind:this={actions}>
    <button type="button" aria-disabled={!ready || pending} onclick={() => decide(true)}>Approve</button>
    <button type="button" aria-disabled={!ready || pending} onclick={() => decide(false)}>Deny</button>
  </div>
</section>

<style>
  section { display:grid; gap:.6rem; min-width:0; padding:.75rem; border:1px solid var(--line); border-radius:var(--radius); }
  pre { max-height:15rem; margin:0; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; }
  h3 { margin:.6rem 0 .2rem; font-size:.8rem; }
  .warning { padding:.5rem .65rem; border:1px solid var(--danger); border-inline-start-width:4px; color:var(--danger); font-size:.86rem; font-weight:650; }
  .review { scroll-margin-block-end:5rem; }
  .note { color:var(--muted); font-size:.8rem; }
  .error { margin:0; }
  p { overflow-wrap:anywhere; }
  div { display:flex; gap:.5rem; }
</style>
