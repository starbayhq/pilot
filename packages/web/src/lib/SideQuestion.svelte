<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { api, ApiError, getUnauthorizedHandler } from './api';
  import Icon from './Icon.svelte';
  import Markdown from './Markdown.svelte';

  let { id, model, close }: { id: string; model: string; close: () => void } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const controller = new AbortController();
  // Another tab can choose a model of another provider meanwhile. The server then refuses the question once.
  let expectedModel: string | undefined = untrack(() => model);
  let dialog: HTMLDialogElement;
  let question = $state('');
  let answer = $state('');
  let error = $state('');
  let asking = $state(false);

  async function ask(event: SubmitEvent) {
    event.preventDefault();
    if (asking) return;
    asking = true;
    expectedModel ??= model;
    answer = error = '';
    try {
      ({ answer } = await api<{ answer: string }>('conversations/' + id + '/side-questions', 'POST',
        { question, expectedModel }, controller.signal));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) expectedModel = undefined;
      if (!controller.signal.aborted && !handleUnauthorized(e)) error = e instanceof Error ? e.message : 'Could not answer.';
    } finally { asking = false; }
  }
  onMount(() => {
    dialog.showModal();
    return () => controller.abort();
  });
</script>

<dialog class="workspace-dialog side" closedby="any" bind:this={dialog} aria-labelledby="side-title" onclose={close}>
  <div class="title-row">
    <h2 id="side-title">Side question</h2>
    <button class="dialog-close" aria-label="Close side question" onclick={() => dialog.close()}><Icon name="close"/></button>
  </div>
  <p id="side-hint">The model answers from what this chat has so far. The work goes on, and the chat keeps neither the question nor the answer.</p>
  <form onsubmit={ask}>
    <!-- svelte-ignore a11y_autofocus -->
    <input bind:value={question} readonly={asking} required autofocus autocomplete="off" aria-label="Question" aria-describedby="side-hint" placeholder="Which file are you changing?">
    <button class="primary" aria-disabled={asking}>{asking ? 'Asking…' : 'Ask'}</button>
  </form>
  <div role="status">{#if answer}<Markdown text={answer}/>{/if}</div>
  {#if error}<p role="alert" class="error">{error}</p>{/if}
</dialog>

<style>
  .side { width:min(40rem,calc(100% - 2rem)); padding:1.15rem 1.4rem calc(1.2rem + var(--dialog-bottom,0px)); }
  .title-row,form { display:flex; align-items:center; gap:.6rem; }
  h2 { margin-right:auto; font-size:1rem; }
  p { margin:.5rem 0 .9rem; font-size:.8rem; }
  p:not(.error) { color:var(--muted); }
  input { flex:1; min-width:0; }
  [role=status]:not(:empty) { margin-top:1rem; overflow-wrap:anywhere; }
  @media (max-width:760px) { .side { width:100%; padding:1.1rem 1rem calc(1rem + var(--dialog-bottom,0px)); } }
</style>
