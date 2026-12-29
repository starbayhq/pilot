<script lang="ts">
  import { api, ApiError, controlTimeout } from './api';
  import { connectionDialog } from './connection-dialog.svelte';

  interface Status {
    connected: boolean;
    problem?: string;
    attempt?: { id: string; status: 'pending' | 'ready' | 'failed'; url?: string; userCode?: string; error?: string };
  }
  let { connected, updated, close }: { connected: boolean; updated: () => Promise<void>; close: () => void } = $props();
  const base = 'providers/xai/';
  const notice = 'Anyone using this Pilot can use your Grok subscription.';
  let dialog: HTMLDialogElement;
  const { request, begin, poll, handleUnauthorized } = connectionDialog(() => dialog, update);
  let status = $state.raw<Status>();
  let attempt = $derived(status?.attempt);
  let pending = $derived(!status?.connected && attempt && attempt.status !== 'failed');
  let failedCancel = $state<string>();
  let feedback = $state('');
  let device = $derived.by(() => {
    if (attempt?.status !== 'ready' || !attempt.url || !attempt.userCode?.trim()) return;
    const url = URL.parse(attempt.url);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !/(^|\.)(x\.ai|grok\.com)$/.test(url.hostname) || [...url.searchParams.values()].some(value => value !== attempt?.userCode)) return;
    return { url, code: attempt.userCode };
  });

  async function copy(code: string) {
    let message: string;
    try { await navigator.clipboard.writeText(code); message = 'Code copied.'; }
    catch { message = 'Select the code and copy it manually.'; }
    if (code === attempt?.userCode) feedback = message;
  }

  async function update(action: 'refresh' | 'start' | 'disconnect' | 'cancel' = 'refresh'): Promise<void> {
    const current = begin(action);
    const signal = controlTimeout();
    try {
      let next: Status;
      if (action === 'cancel') {
        await api(base+'login/'+attempt!.id, 'DELETE', undefined, signal);
        if (current()) dialog.close();
        return;
      }
      if (action === 'start') next = await api(base+'login', 'POST', {}, signal);
      else if (action === 'disconnect') next = await api(base+'connection', 'DELETE', undefined, signal);
      else next = await api(base+'status', 'GET', undefined, signal);
      if (!current() || !dialog.open) return;
      // Only Connect can begin a sign-in. A stale Manage button or a later poll must not start one.
      const start = !status && !connected && !next.connected && !next.attempt && !next.problem;
      if (next.attempt?.userCode !== attempt?.userCode) feedback = '';
      status = next;
      if (start) return update('start');
      // Disconnect can finish before the first catalog refresh does.
      if (action === 'disconnect' || next.connected !== connected) await updated();
      if (action === 'disconnect' && current()) dialog.close();
    } catch (e) {
      if (!current() || handleUnauthorized(e)) return;
      if (action === 'cancel') {
        if (e instanceof ApiError && e.status === 404) return update();
        failedCancel = attempt?.id;
      } else request.error = e instanceof Error ? e.message : 'Could not reach Pilot.';
    } finally {
      if (current()) {
        request.busy = false;
        if (pending && dialog.open) poll(request.error ? 2400 : 1000);
      }
    }
  }

  function dismiss() {
    if (request.busy) return;
    if (pending && attempt?.id !== failedCancel) void update('cancel');
    else dialog.close();
  }
</script>

<dialog class="workspace-dialog connection-dialog" closedby="any" bind:this={dialog} aria-labelledby="grok-title"
  oncancel={event => { event.preventDefault(); dismiss(); }} onclose={close}>
  <div class="dialog-head">
    <h2 id="grok-title">{status?.connected ? 'Grok connection' : 'Connect Grok'}</h2>
    <button class="dismiss" aria-label="Close Grok dialog" disabled={request.busy} onclick={dismiss}>×</button>
  </div>
  {#if status?.problem}<p class="error" role="alert">{status.problem}</p>{/if}
  {#if status?.connected}
    <p role="status"><strong>Connected</strong>{#if !status.problem}Choose Grok in Runtime for a chat you start. {/if}{notice}</p>
    <div class="actions">
      <button disabled={request.busy} onclick={() => update('disconnect')}>Disconnect from Pilot</button>
      <button class="primary" disabled={request.busy} onclick={dismiss} {@attach el => el.focus()}>Done</button>
    </div>
  {:else if pending}
    {#if device}
      <p>Sign in to xAI and enter this code if asked.</p>
      <div class="code">
        <code id="grok-code" dir="ltr">{device.code}</code>
        <button aria-describedby="grok-code" onclick={() => copy(device!.code)} {@attach el => el.focus()}>Copy code</button>
      </div>
      <p class="waiting" role="status">{feedback} Waiting for approval…</p>
      <p class="notice">{notice}</p>
    {:else if attempt?.status === 'ready'}
      <p class="error" role="alert">Could not verify the Grok sign-in link. Cancel and try again.</p>
    {:else}
      <p role="status">Getting a sign-in code…</p>
    {/if}
    <div class="actions">
      <button disabled={request.busy} onclick={() => update('cancel')}>Cancel sign-in</button>
      {#if device}
        <a class="continue" href={device.url.href} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open {device.url.hostname} ↗</a>
      {/if}
    </div>
    {#if failedCancel === attempt?.id}
      <p class="error" role="alert">Pilot couldn’t confirm cancellation. The code may still work. Close again to leave anyway.</p>
    {/if}
  {:else if status?.problem}
    <div class="actions"><button onclick={dismiss}>Close</button></div>
  {:else if status && !request.busy && !request.error}
    {#if attempt?.error}<p class="error" role="alert">{attempt.error}</p>{:else}<p>Grok is not connected.</p>{/if}
    <div class="actions">
      <button onclick={dismiss}>Cancel</button>
      <button class="primary" onclick={() => update('start')} {@attach el => el.focus()}>{attempt ? 'Try again' : 'Connect Grok'}</button>
    </div>
  {:else if !request.error}
    <p role="status">Checking Grok connection…</p>
  {/if}
  {#if request.error}
    <p class="error" role="alert">{request.error}</p>
    <button disabled={request.busy} onclick={() => update()}>Refresh status</button>
  {/if}
</dialog>

<style>
  dialog button,.continue { font-size:.85rem; }
  .code { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:.5rem; background:var(--tint); padding:.6rem .75rem; }
  code { font-size:1.3rem; font-weight:600; letter-spacing:.045em; user-select:all; overflow-wrap:anywhere; }
  .waiting { display:flex; align-items:center; gap:.5rem; font-size:.83rem; }
  .waiting::before { content:""; width:.46rem; height:.46rem; border-radius:50%; background:var(--pilot-accent); flex:none; }
  .notice { border-top:1px solid var(--line); padding-top:.85rem; font-size:.84rem; text-wrap:pretty; }
  .continue { overflow-wrap:anywhere; }
  p.error { color:var(--danger); }
  @media (max-width:760px) { a.continue { display:inline-flex; align-items:center; min-height:44px; } }
  @media (max-width:370px) {
    .code { padding:.45rem .5rem; }
    code { font-size:1.08rem; letter-spacing:.02em; }
  }
</style>
