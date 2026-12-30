<script lang="ts">
  import { onDestroy } from 'svelte';
  import { api, ApiError, controlTimeout, request as send, Unreachable } from './api';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import { connectionDialog } from './connection-dialog.svelte';

  interface Status {
    connected: boolean;
    problem?: string;
    attempt?: { id: string; status: 'pending' | 'ready' | 'failed'; url?: string; userCode?: string; error?: string };
  }
  let { connect, runtime, close }: { connect: boolean; runtime: ChatRuntime; close: () => void } = $props();
  const base = 'providers/xai/';
  const notice = 'Anyone using this Pilot can use your Grok subscription.';
  let dialog: HTMLDialogElement;
  const { request, begin, poll, handleUnauthorized } = connectionDialog(() => dialog, update);
  let status = $state.raw<Status>();
  let attempt = $derived(status?.attempt);
  let pending = $derived(pendingId(status));
  let cancelSent: string | undefined;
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

  function pendingId(state?: Status) {
    return !state?.connected && state?.attempt?.status !== 'failed' ? state?.attempt?.id : undefined;
  }

  function cancel(id: string) {
    cancelSent = id;
    return send(base+'login/'+id, { method: 'DELETE', keepalive: true, signal: controlTimeout() });
  }
  // Back can unmount the dialog, and leaving the page need not unmount it at all.
  function leave(id = pending) {
    if (id && id !== cancelSent) void cancel(id).catch(() => {});
  }
  onDestroy(leave);

  const readStatus = () => api<Status>(base+'status', 'GET', undefined, controlTimeout());
  async function update(action: 'refresh' | 'start' | 'disconnect' | 'cancel' = 'refresh'): Promise<void> {
    const current = begin(action);
    let recovering = false;
    function recover(error: unknown) {
      // A lost reply can hide a successful change. Check once without repeating it, even after Back.
      if (!(error instanceof Unreachable)) throw error;
      recovering = true;
      return readStatus();
    }
    try {
      if (action === 'cancel' || action === 'disconnect') {
        if (action === 'cancel') await cancel(pending!);
        else {
          const catalog = runtime.models;
          const result = await api<Status>(base+'connection', 'DELETE', undefined, controlTimeout()).catch(recover);
          if (result.connected) throw new Error('Grok is still connected. Try disconnecting again.');
          // Back can close Settings. A newer catalog may already reflect another sign-in.
          if (!current() && runtime.models !== catalog) await runtime.refreshCatalog();
          else await runtime.updateGrok(false);
        }
        if (current()) dialog.close();
        return;
      }
      const next = action === 'start'
        ? await api<Status>(base+'login', 'POST', {}, controlTimeout()).catch(recover)
        : await readStatus();
      if (!current() || !dialog.open) {
        if (action === 'start') leave(pendingId(next));
        return;
      }
      // Only Connect can begin a sign-in. A stale Manage button or a later poll must not start one.
      const start = !status && connect && !next.connected && !next.attempt && !next.problem;
      const disconnected = status?.connected && !next.connected;
      if (next.attempt?.userCode !== attempt?.userCode) feedback = '';
      status = next;
      if (start) return update('start');
      // Disconnect can finish before the first catalog refresh does.
      if (disconnected || next.connected !== runtime.grokConnected) await runtime.updateGrok(next.connected);
    } catch (e) {
      if (!current() || handleUnauthorized(e)) return;
      if (recovering && !status?.connected) {
        request.error = 'Sign-in may still be active. Refresh status or reopen Grok in Settings to finish or cancel it.';
      } else if (action === 'cancel') {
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
    if (pending && pending !== failedCancel) void update('cancel');
    else dialog.close();
  }

  function revisit() {
    if (!document.hidden && dialog.open && status && !request.busy) poll(0);
  }
</script>

<svelte:window onpagehide={() => leave()} onfocus={revisit} />
<svelte:document onvisibilitychange={revisit} />
<dialog class="workspace-dialog connection-dialog" closedby="any" bind:this={dialog} aria-labelledby="grok-title"
  oncancel={event => { event.preventDefault(); dismiss(); }} onclose={close}>
  <div class="dialog-head">
    <h2 id="grok-title">{status?.connected ? 'Grok connection' : 'Connect Grok'}</h2>
    <button class="dismiss" aria-label="Close Grok dialog" disabled={request.busy} onclick={dismiss}>×</button>
  </div>
  {#if status?.problem}<p class="error" role="alert">{status.problem}</p>{/if}
  {#if status?.connected}
    <p role="status"><strong>Connected</strong> {#if !status.problem}Choose Grok in Runtime for replies, tasks and routines.{/if} {notice}</p>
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
  {:else if status && request.busy}
    <p role="status">Starting sign-in… If you leave, reopen Grok in Settings to check or cancel it.</p>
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
