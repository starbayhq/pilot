<script lang="ts">
  import { untrack } from 'svelte';
  import { api, ApiError, getUnauthorizedHandler } from './api';
  import type { ChatWorkspace } from './chat-workspace.svelte';
  import Markdown from './Markdown.svelte';

  let { chat, model, useAnswer }: {
    chat: ChatWorkspace['active']; model: string; useAnswer?: (answer: string) => void;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const draft = untrack(() => chat.sideQuestion);
  // Another tab can choose a model of another provider meanwhile. The server then refuses the question once.
  draft.expectedModel ||= untrack(() => model);
  // The chat keeps the request too, so another tab of the sidebar can open while the model answers.
  const asking = $derived(draft.asking);
  let input: HTMLInputElement;

  function suggestHandover() {
    draft.question = 'Write a short handover for a new chat. Include the goal, decisions, open work and next step. Leave out secrets.';
    input.focus();
  }

  async function ask(event: SubmitEvent) {
    event.preventDefault();
    if (asking) return;
    const { signal } = draft.asking = new AbortController();
    draft.expectedModel ||= model;
    draft.error = '';
    try {
      const { question, expectedModel } = draft;
      const { answer } = await api<{ answer: string }>('conversations/' + chat.id + '/side-questions', 'POST',
        { question, expectedModel }, signal);
      if (!signal.aborted) Object.assign(draft, { question: '', asked: question, answer });
    } catch (e) {
      if (signal.aborted || handleUnauthorized(e)) return;
      if (e instanceof ApiError && e.status === 409) draft.expectedModel = '';
      draft.error = e instanceof Error ? e.message : 'Could not answer.';
    } finally { draft.asking = undefined; }
  }
</script>

<div class="side">
  <h2>Side question</h2>
  <p id="side-hint">The model answers from what this chat has so far. The work goes on, and the chat keeps neither the question nor the answer.</p>
  <form onsubmit={ask}>
    <input id="side-question" bind:this={input} bind:value={draft.question} readonly={!!asking} required autocomplete="off"
      aria-label="Question" aria-describedby="side-hint" placeholder="Ask about this chat…"
      onkeydown={event => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}>
    <button class={{ primary: !asking }} type={asking ? 'button' : 'submit'}
      onclick={event => { if (asking) { event.preventDefault(); asking.abort(); } }}>{asking ? 'Cancel' : 'Ask'}</button>
  </form>
  {#if draft.error}<p role="alert" class="error">{draft.error}</p>{/if}
  <div role="status">
    {#if asking}Asking…
    {:else if draft.answer}<h3 dir="auto">{draft.asked}</h3><Markdown text={draft.answer}/>{/if}
  </div>
  {#if !asking && draft.answer}
    <button disabled={!useAnswer} aria-describedby="draft-hint" onclick={() => useAnswer?.(draft.answer)}>Use in new chat</button>
    <p id="draft-hint">Opens a draft in this tab with web access off.</p>
  {:else if !asking && !draft.question}
    <button onclick={suggestHandover}>Handover for a new chat</button>
  {/if}
</div>

<style>
  .side { padding:1rem; font-size:.875rem; line-height:1.5; overflow-wrap:anywhere; }
  h2 { font-size:.9375rem; margin-top:0; }
  h3 { color:var(--accent-text); font-size:.8125rem; margin:0 0 .4rem; }
  p { margin:.5rem 0 .9rem; font-size:.8rem; }
  #side-hint, #draft-hint, input::placeholder { color:var(--muted); }
  .side > button { margin-top:.75rem; font-size:.8125rem; }
  form { display:flex; flex-wrap:wrap; gap:.5rem; }
  input { flex:1 1 8rem; min-width:0; padding:.5rem; }
  [role=status] { margin-top:1rem; }
  @media (max-width:960px), (pointer:coarse) { input,button { min-height:44px; } input { font-size:1rem; } }
</style>
