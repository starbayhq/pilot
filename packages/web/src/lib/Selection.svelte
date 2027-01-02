<script>
  import { onMount } from 'svelte';
  import { isUiCommandAvailable } from './ui-extensions';

  /** Quote and the actions of add-ons for the text selected in a chat. A link that an action returns takes its place. */
  let { context, actions } = $props();
  const offered = $derived(actions.filter(action => isUiCommandAvailable(action, context)));
  let clip = $state.raw(null), clipBusy = $state.raw();
  let clipTimer, tracking = false, disposed = false;

  const transcript = () => document.querySelector('[data-pilot-region="transcript"]');
  const portal = element => {
    // Put Quote before the composer in tab order. Focusing the composer clears the selection.
    const dialog = document.getSelection()?.anchorNode?.parentElement?.closest('#side-panel');
    if (dialog) dialog.append(element); else transcript()?.after(element);
    return () => element.remove();
  };

  async function loadCapture() {
    try { return await import('./capture.js'); }
    catch (cause) { console.warn('Could not load the tools for selected text.', cause); }
  }

  function selectionChanged() {
    clip = null;
    const selection = document.getSelection();
    tracking = selection && !selection.isCollapsed
      && (transcript()?.contains(selection.anchorNode) || selection.anchorNode?.parentElement?.closest('[data-pilot-region="activity"] .tool-activity'));
    if (tracking) reposition();
    else clearTimeout(clipTimer);
  }

  function reposition() {
    if (!tracking || clipBusy) return;
    clearTimeout(clipTimer);
    clipTimer = setTimeout(async () => {
      const capture = await loadCapture();
      if (capture && tracking && !disposed && !clipBusy) clip = capture.captureSelection(context.conversationId, clip);
    }, 120);
  }

  function quoteSelection() {
    if (!clip || clipBusy || !context.canEditDraft || clip.conversationId !== context.conversationId) return;
    context.setDraft(clip.quote() + '\n\n' + context.draft);
    document.getSelection()?.removeAllRanges();
    clip = null;
  }

  async function act(action) {
    if (!clip || clipBusy || clip.conversationId !== context.conversationId) return;
    clipBusy = action;
    const captured = clip;
    captured.id ??= crypto.randomUUID();
    try {
      const link = await action.run({ id:captured.id, body:captured.body, source:captured.source }, context);
      if (disposed || clip !== captured || captured.conversationId !== context.conversationId) return;
      if (link) {
        clip = { ...captured, error:'', links:new Map(captured.links).set(action, link) };
        return;
      }
      document.getSelection()?.removeAllRanges();
      clip = null;
    } catch (cause) {
      if (clip === captured) clip = { ...captured, error:cause.message };
    } finally {
      clipBusy = undefined;
      if (!disposed) reposition();
    }
  }

  onMount(() => {
    const events = new AbortController();
    const options = { signal:events.signal };
    document.addEventListener('selectionchange', selectionChanged, options);
    selectionChanged(); // Text can be selected before Pilot has loaded this.
    window.addEventListener('resize', reposition, options);
    document.addEventListener('scroll', reposition, { ...options, capture:true, passive:true });
    return () => {
      disposed = true;
      clearTimeout(clipTimer);
      events.abort();
    };
  });
</script>

{#if clip && !clip.hidden && clip.conversationId === context.conversationId && (context.canEditDraft || offered.length)}
  <div {@attach portal} class="save-clip" style:--x={clip.left + 'px'} style:top={clip.top + 'px'}>
    {#if context.canEditDraft}
      <button type="button" disabled={!!clipBusy} title="Quote in reply" onmousedown={e => e.preventDefault()} onclick={quoteSelection}>Quote</button>
    {/if}
    {#each offered as action (action)}
      {const link = $derived(clip.links?.get(action))}
      {#if link}
        <a href={link.url} target="_blank" rel="noreferrer">{link.label}</a>
      {:else}
        <button type="button" disabled={!!clipBusy} onmousedown={e => e.preventDefault()} onclick={() => act(action)}>{clipBusy === action ? 'Saving…' : action.label}</button>
      {/if}
    {/each}
    {#if clip.error}<span role="alert">{clip.error}</span>{/if}
  </div>
{/if}

<style>
  .save-clip { display:grid; grid-template-columns:repeat(3,auto); position:fixed; z-index:8; left:0; translate:clamp(8px,var(--x) - 50%,100vw - 100% - 8px);
    background:var(--surface); border-radius:var(--radius-sm); color:var(--pilot-foreground); }
  .save-clip button { min-height:var(--eclipse-control,30px); font-size:var(--eclipse-ui,.8125rem); border-color:var(--control-border); }
  .save-clip button:has(+ button) { border-end-end-radius:0; border-start-end-radius:0; }
  .save-clip button + button { margin-inline-start:-1px; border-start-start-radius:0; border-end-start-radius:0; }
  .save-clip a { display:grid; place-items:center; min-height:var(--eclipse-control,30px); padding:.25rem .55rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); color:inherit; font-size:var(--eclipse-ui,.8125rem); }
  .save-clip span { grid-column:1 / -1; max-width:13rem; font-size:var(--eclipse-meta,.75rem); }
  @media (pointer:coarse), (max-width:760px) {
    .save-clip :is(button,a) { min-height:44px; }
  }
</style>
