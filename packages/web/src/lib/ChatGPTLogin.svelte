<script lang="ts" module>
  export interface ProviderStatus {
    enabled: boolean;
    connected: boolean;
    revoked?: boolean;
    profiles?: { id: number; email?: string }[];
    attempt?: { id:string; status:'pending'|'ready'|'failed'; url?:string; error?:string };
  }
</script>
<script lang="ts">
  import { untrack } from 'svelte';
  import { connectionDialog } from './connection-dialog.svelte';
  import { parseChatGPTCallback } from '@starbayhq/pilot-core/chatgpt-callback';
  import ChatGPTUsage from './ChatGPTUsage.svelte';
  import { api, controlTimeout, Unreachable } from './api';
  let { initial, close, updated }: {
    initial: ProviderStatus;
    close: () => void;
    updated: (state?: ProviderStatus) => Promise<void>;
  } = $props();
  const base = 'providers/openai/';
  // An earlier Account refresh can arrive after the dialog has started a sign-in.
  let status = $state.raw(untrack(() => initial));
  let active = $derived(status.profiles?.[0]);
  let profile = $state<number | null>(untrack(() => initial.profiles?.[0]?.id ?? null));
  let pending = $derived(!status.connected && status.attempt && status.attempt.status !== 'failed');
  let dialog: HTMLDialogElement;
  const { request, begin, poll, handleUnauthorized } = connectionDialog(() => dialog, update);
  let callback = $state('');
  let callbackError = $state('');
  let authUrl = $derived.by(() => {
    if (!status.attempt?.url || status.attempt.status !== 'ready') return;
    const url = URL.parse(status.attempt.url);
    if (url?.origin === 'https://auth.openai.com' && !url.username && !url.password) return url;
  });

  function finish(input: string) {
    if (request.busy || !authUrl) return;
    const result = parseChatGPTCallback(input, authUrl.searchParams.get('state'), authUrl.searchParams.get('client_id'));
    if ('error' in result) {
      callbackError = result.error;
      return;
    }
    callbackError = '';
    callback = result.url.href;
    void update('callback');
  }

  function pasteReturnLink(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    callback = '';
    finish(text);
  }

  async function pasteAndConnect() {
    try { finish(await navigator.clipboard.readText()); }
    catch { callbackError = 'Couldn’t read the clipboard. Paste the return link manually.'; }
  }

  async function update(action: 'refresh' | 'start' | 'callback' | 'disconnect' | 'forget' | 'cancel' = 'refresh') {
    const current = begin(action);
    try {
      let next: ProviderStatus;
      if (action === 'start') next = await api(base+'login', 'POST', {profile});
      else if (action === 'forget') next = await api(base+'profiles/'+profile, 'DELETE');
      else if (action === 'callback') next = await api(base+'login/'+status.attempt!.id+'/callback', 'POST', {callback:callback.trim()});
      else if (action === 'disconnect') {
        const reply = await api<ProviderStatus>(base+'connection', 'DELETE', undefined, controlTimeout()).catch(error => {
          if (!(error instanceof Unreachable)) throw error;
        });
        // A lost reply or Back can hide a completed disconnect. Read the account with its models
        // in case another sign-in has already replaced it. Never repeat the disconnect.
        if (!reply || !current()) await updated();
        next = reply ?? initial;
      } else {
        if (action === 'cancel') await api(base+'login/'+status.attempt!.id, 'DELETE');
        if (!current()) return;
        next = await api(base+'status');
      }
      if (!current()) return;
      const first = next.profiles?.[0]?.id;
      if (action === 'disconnect' && next.connected && first === active?.id) {
        request.error = 'ChatGPT is still connected. Try disconnecting again.';
      }
      if (next.connected || (profile === null ? first !== active?.id : !next.profiles?.some(entry => entry.id === profile))) {
        profile = first ?? null;
      }
      status = next;
      if (action === 'start' || action === 'callback' || !pending) {
        callback = '';
        callbackError = '';
      }
      if (pending) poll();
      if (next.connected !== initial.connected || (action === 'disconnect' && next !== initial)) await updated(next);
      if (action === 'cancel' && current()) dialog.close();
    } catch (e) {
      if (!current() || handleUnauthorized(e)) return;
      const message = e instanceof Error ? e.message : 'Could not reach Pilot.';
      if (action === 'callback') callbackError = message;
      else request.error = message;
      if (pending) poll(2400);
    } finally {
      if (current()) request.busy = false;
    }
  }
  function dismiss() {
    if (request.busy) return;
    if (pending) void update('cancel');
    else dialog.close();
  }
</script>

<dialog class="workspace-dialog connection-dialog" closedby="any" bind:this={dialog} aria-labelledby="provider-title" oncancel={(event) => { event.preventDefault(); dismiss(); }} onclose={close}>
  <div class="dialog-head">
    <h2 id="provider-title">ChatGPT connection</h2>
    <button class="dismiss" aria-label="Close connection dialog" disabled={request.busy} onclick={dismiss}>×</button>
  </div>
  {#if !status.enabled}
    <p>This server uses an OpenAI model configured by its operator.</p>
  {:else if status.connected}
    <p role="status">
      <strong>{active ? 'Connection ' + active.id + ' is active' : 'Connected'}</strong>
      {#if active?.email}<span class="email">{active.email}</span>{/if}
      Eligible requests use your ChatGPT plan.
    </p>
    <p>Eligible personal plans can use credits after the plan limit. Review automatic purchases first. To opt in, allow apps to use credits in ChatGPT and set this app’s weekly limit to 100%.</p>
    <p><ChatGPTUsage/></p>
    <div class="actions">
      <button disabled={request.busy} onclick={() => update('disconnect')}>Disconnect from Pilot</button>
      <button class="primary" disabled={request.busy} onclick={() => dialog.close()}>Done</button>
    </div>
  {:else if pending}
    {#if authUrl}
      <ol class="steps">
        <li>
          <strong>Approve access on OpenAI</strong>
          <p>Keep this Pilot tab open. Choose your ChatGPT account in the new tab.</p>
          <a class="continue" href={authUrl.href} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Continue to OpenAI ↗</a>
        </li>
        <li>
          <strong>Return to Pilot</strong>
          <p id="oauth-help">If the new tab says “This site can’t be reached,” copy the whole address from the top of that tab and paste it below to finish. If it says “Authentication successful,” you’re done.</p>
          <form onsubmit={(event) => { event.preventDefault(); finish(callback); }}>
            <label for="oauth-return">Return link</label>
            <input id="oauth-return" type="password" bind:value={callback} onpaste={pasteReturnLink} oninput={() => callbackError = ''}
              placeholder="Paste the address here" aria-describedby={callbackError ? 'oauth-error oauth-help' : 'oauth-help'} aria-invalid={!!callbackError}
              autocomplete="off" spellcheck="false" disabled={request.busy} required />
            {#if callbackError}<p class="error" id="oauth-error" role="alert">{callbackError}</p>{/if}
            {#if callback.trim()}
              <button disabled={request.busy}>{request.busy ? 'Connecting…' : 'Finish connecting'}</button>
            {:else if typeof navigator.clipboard?.readText === 'function'}
              <button type="button" disabled={request.busy} onclick={pasteAndConnect}>Paste and connect</button>
            {/if}
          </form>
        </li>
      </ol>
    {:else}
      <p role="status">Waiting for OpenAI sign-in…</p>
    {/if}
    <button class="cancel" disabled={request.busy} onclick={() => update('cancel')}>Cancel sign-in</button>
  {:else}
    {#if status.revoked === false}
      <p class="error" role="alert">Disconnected from Pilot. OpenAI didn’t confirm sign-out. Remove “Starbay Pilot” in ChatGPT Settings to revoke access.</p>
    {/if}
    <p>Anyone with workspace access can use the connected plan for eligible chats and routines.</p>
    {#if status.profiles?.length}
      <fieldset disabled={request.busy}>
        <legend>ChatGPT account</legend>
        {#each status.profiles as entry (entry.id)}
          <label>
            <input type="radio" name="connection" bind:group={profile} value={entry.id}/>
            <span>Connection {entry.id}{#if entry.email}<span class="email">{entry.email}</span>{/if}</span>
          </label>
        {/each}
        <label><input type="radio" name="connection" bind:group={profile} value={null}/>Use a different account</label>
      </fieldset>
    {/if}
    {#if status.attempt?.error}<p class="error" role="alert">{status.attempt.error}</p>{/if}
    <div class="actions">
      <button class="primary" disabled={request.busy} onclick={() => update('start')}>Continue with ChatGPT</button>
      {#if profile != null}
        <button disabled={request.busy} onclick={() => update('forget')}>Forget connection</button>
      {/if}
    </div>
  {/if}
  {#if request.error}<div class="failure"><p class="error" role="alert">{request.error}</p><button disabled={request.busy} onclick={() => update()}>Refresh status</button></div>{/if}
</dialog>

<style>
  fieldset { margin:0; padding:0; border:none; min-width:0; font-size:.86rem; }
  legend { font-weight:600; padding:0 0 .4rem; }
  fieldset label { display:flex; align-items:center; gap:.6rem; padding:.5rem; min-height:44px; cursor:pointer; border-radius:var(--radius-sm); }
  fieldset label:has(:checked) { background:var(--tint); }
  input[type="radio"] { accent-color:var(--pilot-accent); margin:0; flex:none; }
  .email { display:block; overflow-wrap:anywhere; color:var(--muted); font-size:.82rem; }
  .failure { margin-top:1rem; }
  dialog button,.continue { font-size:.85rem; }
  .cancel { margin-top:.6rem; }
</style>
