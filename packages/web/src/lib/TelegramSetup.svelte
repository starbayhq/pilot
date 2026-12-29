<script lang="ts" module>
  export interface TelegramStatus {
    connected: boolean;
    /** The server configuration sets the account. */
    managed?: true;
    bot?: string;
    account?: string;
    /** Why messages do not get through. */
    problem?: string;
    attempt?: { id: string; bot: string; url?: string; error?: string };
  }
</script>
<script lang="ts">
  import { connectionDialog } from './connection-dialog.svelte';
  import { api, controlTimeout } from './api';
  import { confirmPasskey, passkeyError } from './passkey';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import MessageActions from './MessageActions.svelte';

  let { runtime, passkeyMode, close }: { runtime: ChatRuntime; passkeyMode: boolean; close: () => void } = $props();
  let dialog: HTMLDialogElement;
  const { request, begin, poll, handleUnauthorized } = connectionDialog(() => dialog, update);
  let token = $state('');
  let failedCancel = $state<string>();
  let status = $derived(runtime.telegram);
  let attempt = $derived(status?.attempt);
  let started = $state<TelegramStatus['attempt']>();
  let waiting = $derived(!!started?.url && attempt?.id === started.id && !attempt.error);
  let setup = $derived(!!status && !status.connected && !waiting);
  let command = $derived(started?.url && '/start ' + new URL(started.url).searchParams.get('start'));

  async function update(action: 'refresh' | 'start' | 'cancel' | 'disconnect' = 'refresh') {
    const current = begin(action);
    let confirming = action === 'start' && passkeyMode;
    try {
      if (confirming) {
        await confirmPasskey({ telegram: true }, current);
        if (!current()) return;
        confirming = false;
      }
      let next: TelegramStatus;
      if (action === 'start') next = await api('telegram/connection', 'POST', { token });
      else if (action === 'disconnect') next = await api('telegram/connection', 'DELETE');
      else {
        const signal = controlTimeout();
        if (action === 'cancel' && attempt) await api('telegram/attempts/' + attempt.id, 'DELETE', undefined, signal);
        next = await api('telegram', 'GET', undefined, signal);
      }
      if (!current()) return;
      runtime.telegram = next;
      if (action === 'start') { started = next.attempt; token = ''; }
    } catch (e) {
      if (!current() || handleUnauthorized(e)) return;
      request.error = confirming ? passkeyError(e) : e instanceof Error ? e.message : 'Could not reach Pilot.';
    } finally {
      if (current()) {
        request.busy = false;
        if (waiting) poll(request.error ? 3000 : 1000);
      }
    }
  }
  async function dismiss() {
    if (request.busy) return;
    const id = attempt?.id;
    if (id && id !== failedCancel) {
      await update('cancel');
      if (request.error) { failedCancel = id; request.error = ''; return; }
    }
    dialog.close();
  }
</script>

<dialog class="workspace-dialog connection-dialog" closedby="any" bind:this={dialog} aria-labelledby="telegram-title" onclose={close}
  oncancel={event => { event.preventDefault(); void dismiss(); }}>
  <div class="dialog-head">
    <h2 id="telegram-title">Telegram</h2>
    <button class="dismiss" aria-label="Close Telegram dialog" disabled={request.busy} onclick={dismiss}>×</button>
  </div>
  {#if status?.connected}
    <p role="status">
      <strong>{status.account ? 'Connected to ' + status.account : 'Connected'}</strong>
      {#if status.bot}Pilot writes to you as <a href={'https://t.me/' + status.bot} target="_blank" rel="noopener noreferrer">@{status.bot}</a>.{/if}
      You get a message when a chat has waited a minute for you, and when a reply that you left has ended.
    </p>
    <p>You can also send the bot a question. Approve actions here in Pilot.</p>
    {#if status.problem}<p class="error" role="alert">{status.problem}</p>{/if}
    {#if status.managed}<p>The server configuration sets this account.</p>{/if}
    <div class="actions">
      {#if !status.managed}<button disabled={request.busy} onclick={() => update('disconnect')}>Disconnect</button>{/if}
      <button class="primary" disabled={request.busy} onclick={() => dialog.close()}>Done</button>
    </div>
  {:else if attempt && waiting}
    <p>Open your bot with your own Telegram account and press <strong class="inline">Start</strong>. Whoever uses the link first can give Pilot tasks, so do not share it.</p>
    <a class="continue" href={started?.url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open @{attempt.bot} ↗</a>
    <details>
      <summary>Telegram is on another device</summary>
      <p>Find <strong class="inline">@{attempt.bot}</strong> there and send it this message:</p>
      <div class="command"><code>{command}</code><MessageActions text={command!}/></div>
    </details>
    <p role="status">Waiting for you in Telegram…</p>
    <button disabled={request.busy} onclick={() => update('cancel')}>Use another bot</button>
  {:else if setup}
    <p>Leave a task running and close the tab. Pilot tells you in Telegram when it has ended, or when it needs you.</p>
    <ol class="steps">
      <li>
        <strong>Create your bot</strong>
        <p>Send <code>/newbot</code> to BotFather, Telegram’s own bot. Give yours a name, and a username that ends in “bot”.</p>
        <a class="continue" href="https://t.me/BotFather?text=/newbot" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open BotFather ↗</a>
      </li>
      <li>
        <strong>Paste its token</strong>
        <p id="telegram-help">BotFather answers with a token. You can paste the whole message.</p>
        <form onsubmit={event => { event.preventDefault(); void update('start'); }}>
          {const error = $derived(request.error || attempt?.error)}
          {#if error}<p class="error" id="telegram-error" role="alert">{error}</p>{/if}
          <label for="telegram-token">Bot token</label>
          <input id="telegram-token" type="password" bind:value={token} aria-describedby={error ? 'telegram-error telegram-help' : 'telegram-help'}
            autocomplete="new-password" spellcheck="false" disabled={request.busy} required />
          <button class="primary" disabled={request.busy || !token.trim()}>{request.busy ? 'Checking…' : 'Continue'}</button>
        </form>
      </li>
    </ol>
    <p class="note">Messages go through Telegram’s servers. They give the chat’s title, which can be the start of what you asked, and leave out the reply. If you ask a question there, the answer goes the same way, and Pilot has it in full.</p>
  {:else if !request.error}
    <p role="status">Loading…</p>
  {/if}
  {#if attempt && failedCancel === attempt.id}
    <p class="error" role="alert">Pilot couldn’t confirm cancellation. The link may still work. Close again to leave anyway.</p>
  {:else if request.error && !setup}<p class="error" role="alert">{request.error}</p>{/if}
</dialog>

<style>
  p a { color:var(--accent-text); }
  p.error { color:var(--danger); }
  dialog button,.continue { font-size:.85rem; }
  details { margin:1rem 0; }
  summary { cursor:pointer; color:var(--muted); line-height:1.55; font-size:.91rem; }
  .command { display:flex; align-items:center; gap:.5rem; }
  code { overflow-wrap:anywhere; font-size:.82rem; }
  form label { font-size:.86rem; }
  .note { font-size:.8rem; }
</style>
