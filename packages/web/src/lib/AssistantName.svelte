<script lang="ts">
  import { getUnauthorizedHandler } from './api';
  import type { ChatRuntime } from './chat-runtime.svelte';

  let { runtime }: { runtime: ChatRuntime } = $props();
  const unauthorized = getUnauthorizedHandler();
  let dialog: HTMLDialogElement, input: HTMLInputElement;
  let saving = $state(false);
  let error = $state('');

  export function open() {
    error = '';
    input.value = runtime.agent?.assistantName ?? '';
    dialog.showModal();
    input.select();
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving) return;
    saving = true;
    try {
      await runtime.savePreference('assistant-name', { assistantName: input.value });
      dialog.close();
    } catch (cause) {
      if (!unauthorized(cause)) error = cause instanceof Error ? cause.message : 'Could not save the name.';
    } finally { saving = false; }
  }
</script>

<dialog class="workspace-dialog" closedby={saving ? 'none' : 'any'} bind:this={dialog} aria-labelledby="name-title">
  <form onsubmit={save}>
    <h2 id="name-title">Name your assistant</h2>
    <p id="name-hint">Your assistant will answer to this name in every chat, on every device. Leave it blank to use Pilot.</p>
    <input bind:this={input} aria-label="Assistant name" aria-describedby="name-hint" dir="auto" maxlength="40"
      autocomplete="off" placeholder="Pilot" readonly={saving}/>
    {#if error}<p role="alert" class="error">{error}</p>{/if}
    <footer>
      <button type="button" onclick={() => dialog.close()} disabled={saving}>Cancel</button>
      <button class="primary" aria-disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
    </footer>
  </form>
</dialog>

<style>
  form { display:grid; gap:.85rem; padding:.4rem .25rem calc(.25rem + var(--dialog-bottom,0px)); }
  h2 { font-size:1.1rem; }
  p { font-size:.875rem; line-height:1.5; }
  p:not(.error) { color:var(--muted); }
  input { min-width:0; padding:.6rem; border-color:var(--control-border); }
  footer { display:flex; flex-wrap:wrap; gap:.5rem; justify-content:flex-end; }
</style>
