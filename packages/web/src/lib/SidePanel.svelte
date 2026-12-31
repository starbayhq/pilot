<script module lang="ts">
  import type { Snippet } from 'svelte';
  import type { PanelComponent, UiContext, UiPanel } from './ui-extensions';

  export type PanelView = { id: string } & (UiPanel | { title: string; content: Snippet });
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import SidebarResizer from './SidebarResizer.svelte';

  let { views: tabs, active, chatKey, context, back, modal, notice, returnToChat, panel, resize }: {
    views: PanelView[]; active: PanelView; chatKey: object; context: UiContext; back: () => void;
    modal: boolean; notice: string; returnToChat: () => void;
    panel: { width: number; save: (width: number) => void }; resize: (width: number) => void;
  } = $props();
  let dialog: HTMLDialogElement;
  let view = $state<ReturnType<PanelComponent>>();
  export function focus() { dialog.querySelector<HTMLElement>('header [aria-selected=true]')?.focus(); }
  // A view that never answers must not keep the phone's sheet over an approval. Notes keeps its unsaved text.
  export async function mayLeave(back: boolean) {
    const leaving = view?.beforeLeave?.(back) ?? true;
    if (typeof leaving === 'boolean') return leaving;
    return Promise.race([leaving, new Promise<boolean>(done => setTimeout(done, 5000, true))]);
  }
  const activeId = $derived(active.id);
  let cursor = $derived(activeId);
  // Another session can remove the selected view or the tab reached with the arrow keys.
  $effect.pre(() => {
    if (!tabs.some(tab => tab.id === cursor)) cursor = activeId;
    const focused = document.activeElement;
    if (dialog?.contains(focused)) void tick().then(() => {
      if (!focused?.isConnected && dialog?.open && document.activeElement === document.body) focus();
    });
  });
  $effect(() => {
    if (modal) dialog.showModal();
    else dialog.open = true; // Restoring the dock must not take focus from the chat.
    return () => dialog.close();
  });

  function navigate(event: KeyboardEvent, index: number) {
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = tabs.length - 1;
    else if (event.key === 'ArrowRight') index++;
    else if (event.key === 'ArrowLeft') index--;
    else return;
    event.preventDefault();
    cursor = tabs[(index + tabs.length) % tabs.length].id;
    document.getElementById('side-tab-' + cursor)?.focus();
  }
  function cancel(event: Event) {
    event.preventDefault();
    back();
  }
</script>

<dialog id="side-panel" bind:this={dialog} aria-label={active.title} oncancel={cancel}
  onclose={() => {
    // A repeated platform close request can be non-cancelable, even during a save.
    if (dialog?.isConnected && !dialog.open && modal) dialog.showModal();
  }}
  onkeydown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    if (event.repeat) event.preventDefault(); else cancel(event);
  }}>
  <header>
    <strong aria-hidden="true">{active.title}</strong>
    <div role="tablist" aria-label="Sidebar views">
      {#each tabs as tab, index (tab.id)}
        <button role="tab" title={tab.title} id={'side-tab-' + tab.id} aria-controls={'side-view-' + tab.id}
          aria-selected={tab === active} tabindex={tab.id === cursor ? 0 : -1}
          onfocus={() => cursor = tab.id} onclick={() => context.showPanel(tab.id)} onkeydown={event => navigate(event, index)}>{tab.title}</button>
      {/each}
    </div>
    <button class="dialog-close" aria-label="Close sidebar" onclick={() => context.showPanel(null)}><Icon name="close"/></button>
  </header>
  {#each tabs as tab (tab.id)}
    <div role="tabpanel" id={'side-view-' + tab.id} aria-labelledby={'side-tab-' + tab.id} hidden={tab !== active}>
      {#if tab === active}
        {#if 'content' in tab}
          {#key chatKey}{@render tab.content()}{/key}
        {:else}
          {#snippet failed()}<p role="status">Could not display the {tab.id} extension.</p>{/snippet}
          <svelte:boundary {failed}>
            {#await untrack(() => 'load' in tab ? tab.load() : tab.component) then Component}
              <Component bind:this={view} {context}/>
            {:catch}{@render failed()}{/await}
          </svelte:boundary>
        {/if}
      {/if}
    </div>
  {/each}
  <!-- A notice can arrive mid-tap. Keep the controls above it in place. -->
  {#if modal && notice}
    <div role="status"><button onclick={returnToChat}>{notice}</button></div>
  {/if}
  {#if !modal}<SidebarResizer {panel} {resize}/>{/if}
</dialog>

<style>
  dialog { position:fixed; inset:0 0 0 auto; width:var(--panel-width); height:100dvh; max-width:100%; max-height:none;
    margin:0; padding:0; border:0; border-left:1px solid var(--line); color:var(--pilot-foreground); overflow:visible; z-index:5;
    background:color-mix(in srgb,var(--sidebar) 60%,var(--pilot-background)); }
  dialog[open], [role=tabpanel]:not([hidden]) { display:flex; flex-direction:column; }
  [role=tabpanel] { flex:1; overflow:auto; overscroll-behavior:contain; }
  header { display:flex; align-items:center; flex:none; min-height:48px; border-bottom:1px solid var(--line); padding:0 .5rem; }
  [role=tablist] { display:flex; align-self:stretch; flex:1; overflow:auto; container-type:inline-size; }
  header button { flex:none; display:grid; place-items:center; min-width:32px; min-height:32px; padding:0 .5rem; font-size:.8125rem;
    color:var(--muted); background:transparent; border:0; outline-offset:-2px; white-space:nowrap; }
  [role=tab] { display:block; overflow:hidden; text-overflow:ellipsis; max-width:100cqi; }
  [role=tab][aria-selected=true] { color:var(--accent-text); font-weight:600; box-shadow:inset 0 -2px; border-radius:0; }
  @media (forced-colors:active) { [role=tab][aria-selected=true] { text-decoration:underline; } }
  strong { display:none; padding:0 .5rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  [role=status] button { width:100%; min-height:44px; color:var(--accent-text); font-size:.8125rem; }
  p { margin:1rem; font-size:.85rem; }
  @media (min-width:961px) { :global(.shell):has(> dialog) { margin-right:var(--panel-width); } }
  @media (pointer:coarse), (max-width:960px) { header button { min-width:44px; min-height:44px; } }
  @media (max-width:960px) {
    dialog { width:100%; border:0; padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
  }
  /* Tabs at the thumb. Close stays on top: at the bottom, a second tap would hit Send or Stop in the chat.
     With the keyboard open or a phone on its side, the height is needed for the view. */
  @media (max-width:960px) and (min-height:600px) {
    dialog { padding-bottom:calc(49px + env(safe-area-inset-bottom)); }
    header { justify-content:space-between; }
    strong { display:block; }
    [role=tablist] { position:absolute; inset:auto 0 env(safe-area-inset-bottom); height:49px; border-top:1px solid var(--line); }
    [role=tab] { flex:1 0 auto; }
    [role=tab][aria-selected=true] { box-shadow:inset 0 2px; }
  }
</style>
