<script lang="ts" module>
  export interface TelegramStatus {
    connected: boolean;
    /** The server configuration sets the account. */
    managed?: true;
    bot?: string;
    account?: string;
    /** Why messages do not get through. */
    problem?: string;
    attempt?: { id: string; bot: string; url: string; error?: string };
  }
</script>
<script lang="ts">
  import { onMount } from 'svelte';
  import { api, controlTimeout, getUnauthorizedHandler } from './api';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import MessageActions from './MessageActions.svelte';

  let { runtime, close }: { runtime: ChatRuntime; close: () => void } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  let dialog: HTMLDialogElement;
  let token = $state('');
  let error = $state('');
  let failedCancel = $state<string>();
  let busy = $state(false);
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;
  let status = $derived(runtime.telegram);
  let attempt = $derived(status?.attempt);
  let waiting = $derived(!!attempt && !attempt.error);
  let setup = $derived(!!status && !status.connected && !waiting);
  let command = $derived(attempt && '/start ' + new URL(attempt.url).searchParams.get('start'));

  async function update(action: 'refresh' | 'start' | 'cancel' | 'disconnect' = 'refresh') {
    const version = ++generation;
    clearTimeout(timer);
    busy = action !== 'refresh';
    error = '';
    try {
      let next: TelegramStatus;
      if (action === 'start') next = await api('telegram/connection', 'POST', { token });
      else if (action === 'disconnect') next = await api('telegram/connection', 'DELETE');
      else {
        const signal = controlTimeout();
        if (action === 'cancel' && attempt) await api('telegram/attempts/' + attempt.id, 'DELETE', undefined, signal);
        next = await api('telegram', 'GET', undefined, signal);
      }
      if (version !== generation) return;
      runtime.telegram = next;
      if (action === 'start') token = '';
    } catch (e) {
      if (version !== generation || handleUnauthorized(e)) return;
      error = e instanceof Error ? e.message : 'Could not reach Pilot.';
    } finally {
      if (version === generation) {
        busy = false;
        if (waiting) timer = setTimeout(update, error ? 3000 : 1000);
      }
    }
  }
  async function dismiss() {
    if (busy) return;
    const id = attempt?.id;
    if (id && id !== failedCancel) {
      await update('cancel');
      if (error) { failedCancel = id; return; }
    }
    dialog.close();
  }
  onMount(() => {
    dialog.showModal();
    void update();
    return () => { ++generation; clearTimeout(timer); };
  });
</script>

<dialog class="workspace-dialog" closedby="any" bind:this={dialog} aria-labelledby="telegram-title" onclose={close}
  oncancel={event => { event.preventDefault(); void dismiss(); }}>
  <div class="dialog-head">
    <h2 id="telegram-title">Telegram</h2>
    <button class="dismiss" aria-label="Close Telegram dialog" disabled={busy} onclick={dismiss}>×</button>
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
      {#if !status.managed}<button disabled={busy} onclick={() => update('disconnect')}>Disconnect</button>{/if}
      <button class="primary" disabled={busy} onclick={() => dialog.close()}>Done</button>
    </div>
  {:else if attempt && waiting}
    <p>Open your bot with your own Telegram account and press <strong class="inline">Start</strong>. Whoever uses the link first can give Pilot tasks, so do not share it.</p>
    <a class="continue" href={attempt.url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open @{attempt.bot} ↗</a>
    <details>
      <summary>Telegram is on another device</summary>
      <p>Find <strong class="inline">@{attempt.bot}</strong> there and send it this message:</p>
      <div class="command"><code>{command}</code><MessageActions text={command!}/></div>
    </details>
    <p role="status">Waiting for you in Telegram…</p>
    <button disabled={busy} onclick={() => update('cancel')}>Use another bot</button>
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
          {#if error || attempt?.error}<p class="error" role="alert">{error || attempt?.error}</p>{/if}
          <label for="telegram-token">Bot token</label>
          <input id="telegram-token" type="password" bind:value={token} aria-describedby="telegram-help"
            autocomplete="off" spellcheck="false" disabled={busy} required />
          <button class="primary" disabled={busy || !token.trim()}>{busy ? 'Checking…' : 'Continue'}</button>
        </form>
      </li>
    </ol>
    <p class="note">Messages go through Telegram’s servers. They give the chat’s title, which can be the start of what you asked, and leave out the reply. If you ask a question there, the answer goes the same way, and Pilot has it in full.</p>
  {:else if !error}
    <p role="status">Loading…</p>
  {/if}
  {#if attempt && failedCancel === attempt.id}
    <p class="error" role="alert">Pilot couldn’t confirm cancellation. The link may still work. Close again to leave anyway.</p>
  {:else if error && !setup}<p class="error" role="alert">{error}</p>{/if}
</dialog>

<style>
  dialog { padding:1.35rem 1.35rem calc(1.35rem + var(--dialog-bottom,0px)); }
  .dialog-head,.actions { display:flex; align-items:center; justify-content:space-between; gap:1rem; }
  .dialog-head h2 { font-size:.9rem; font-weight:700; }
  .dismiss { background:transparent; border:0; font-size:1.35rem; line-height:1; }
  p,summary { color:var(--muted); line-height:1.55; font-size:.91rem; }
  p { margin:.8rem 0; }
  p strong { color:var(--pilot-foreground); }
  p strong:not(.inline) { display:block; }
  p a { color:var(--accent-text); }
  p.error { color:var(--danger); }
  .actions { flex-wrap:wrap; gap:.6rem; margin-top:1rem; }
  dialog button,.continue { font-size:.85rem; }
  .steps { padding-left:1.4rem; margin:1rem 0; }
  .steps li + li { margin-top:1rem; }
  .steps p { margin:.4rem 0 .65rem; }
  .continue { display:inline-block; border-radius:var(--radius-sm); padding:.6rem .85rem; background:var(--pilot-accent); color:var(--palette-on); text-decoration:none; font-weight:600; }
  details { margin:1rem 0; }
  summary { cursor:pointer; }
  .command { display:flex; align-items:center; gap:.5rem; }
  code { overflow-wrap:anywhere; font-size:.82rem; }
  form label,form input { display:block; width:100%; }
  form label { font-size:.86rem; }
  form input { padding:.55rem; margin:.35rem 0 .65rem; }
  .note { font-size:.8rem; }
</style>
