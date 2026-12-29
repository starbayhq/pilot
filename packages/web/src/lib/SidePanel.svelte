<script lang="ts">
  import type { Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import Icon from './Icon.svelte';

  let { title, actions, children, close }: { title: string; actions?: Snippet; children: Snippet; close: () => void } = $props();
  let dialog: HTMLDialogElement;
  const narrow = new MediaQuery('(max-width: 960px)');
  $effect(() => {
    if (narrow.current) dialog.showModal(); else dialog.show();
    return () => dialog.close();
  });
  function dismiss() { dialog.close(); close(); }
</script>

<dialog class="side-panel" bind:this={dialog} aria-label={title} oncancel={close}
  onkeydown={e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); dismiss(); } }}>
  <header>
    <h2>{title}</h2>
    {@render actions?.()}
    <button class="dialog-close" aria-label={'Close ' + title} onclick={dismiss}><Icon name="close"/></button>
  </header>
  <div>{@render children()}</div>
</dialog>

<style>
  dialog { position:fixed; inset:0 0 0 auto; width:clamp(320px,42vw,720px); height:100dvh; max-width:100%; max-height:none;
    margin:0; padding:0; border:0; border-left:1px solid var(--line); background:var(--surface); color:var(--pilot-foreground); z-index:5; }
  dialog[open] { display:flex; flex-direction:column; }
  header { display:flex; align-items:center; gap:.25rem; min-height:48px; border-bottom:1px solid var(--line); padding:0 .5rem 0 1rem; }
  h2 { font-size:.95rem; margin-right:auto; }
  header :global(button) { min-width:32px; min-height:32px; font-size:.8rem; }
  div { overflow:auto; overscroll-behavior:contain; }
  @media (min-width:961px) { :global(body:has(dialog.side-panel) .shell) { margin-right:clamp(320px,42vw,720px); } }
  @media (max-width:960px) {
    dialog { width:100%; border:0; padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
    header :global(button) { min-width:44px; min-height:44px; }
  }
</style>
