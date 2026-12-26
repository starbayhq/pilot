<script lang="ts" module>
  const key = 'pilot.telegramOffer';
  const delayMs = 20_000;
  function declined() {
    try { return localStorage.getItem(key) !== null; }
    catch { return true; }
  }
</script>
<script lang="ts">
  import { onMount } from 'svelte';
  import type { ChatRuntime } from './chat-runtime.svelte';

  /** Rendered while a reply runs. A long one is what people walk away from. */
  let { runtime, connect }: { runtime: ChatRuntime; connect: () => void } = $props();
  let due = $state(false);

  onMount(() => {
    if (declined()) return;
    const timer = setTimeout(async () => {
      // Another device can have connected it. An offer is not worth an error message.
      await runtime.refreshTelegram().catch(() => {});
      due = true;
    }, delayMs);
    return () => clearTimeout(timer);
  });
  function decline() {
    due = false;
    try { localStorage.setItem(key, 'declined'); } catch {}
  }
</script>

{#if due && runtime.telegram?.connected === false}
  <p class="connection-status offer">
    You can close this page. Want a message in Telegram when it is done?
    <button type="button" aria-haspopup="dialog" onclick={connect}>Set up Telegram</button>
    <button type="button" onclick={decline}>No, thanks</button>
  </p>
{/if}

<style>
  .offer button { padding:.25rem; border:0; background:transparent; color:var(--accent-text); font-size:inherit; text-decoration:underline; text-underline-offset:.2em; }
</style>
