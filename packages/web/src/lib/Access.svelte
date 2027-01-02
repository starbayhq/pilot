<script lang="ts">
  import {
    browserSupportsWebAuthn, startAuthentication, startRegistration,
    type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON
  } from '@simplewebauthn/browser';
  import Icon from './Icon.svelte';
  import Mark from './Mark.svelte';
  import { api, request, Unreachable } from './api';
  import { passkeyError, type AccessMode } from './passkey';

  let { initial, login, unlocked, error, expired, retryBoot }: {
    initial?: Promise<AccessMode>;
    login: (token: string) => Promise<void>;
    unlocked: () => Promise<void>;
    error: string; expired: boolean; retryBoot?: () => void;
  } = $props();
  const load = () => request<AccessMode>('access', { cache: 'no-store' });
  let options: Promise<AccessMode> = $derived.by(() => {
    // The initial lookup can fail after a manual retry has replaced it.
    const pending: typeof initial = initial?.catch(() => options === pending ? load() : options);
    return pending ?? load();
  });
  let token = $state('');
  let code = $state('');
  let name = $state('');
  let recovery = $state(false);
  let busy = $state(false);
  let problem = $state('');
  const local = location.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(location.hostname);
  let picker = $state<HTMLInputElement>();

  function retryOptions(button: HTMLButtonElement) {
    button.addEventListener('click', () => options = load(), { once: true });
  }

  async function unlock(file?: File) {
    if (busy) return;
    busy = true;
    problem = '';
    try {
      if (!file) return await login(token);
      const key = file.name === 'access-token' && file.size <= 256 ? (await file.text().catch(() => '')).trim() : '';
      if (/^[\w-]{43}$/.test(key)) await login(key);
      else problem = 'Choose the access-token file from Pilot’s data folder.';
    } finally { busy = false; }
  }

  const passkeyProgress = $derived(retryBoot ? 'Opening workspace…' : 'Waiting for passkey…');
  async function usePasskey(enrollment = false) {
    if (busy) return;
    busy = true;
    problem = '';
    const path = enrollment ? 'session/passkey/enroll/' : 'session/passkey/';
    try {
      const response = enrollment
        ? await startRegistration({ optionsJSON: await api<PublicKeyCredentialCreationOptionsJSON>(path + 'options', 'POST', { code: code.trim(), name }) })
        : await startAuthentication({ optionsJSON: await api<PublicKeyCredentialRequestOptionsJSON>(path + 'options', 'POST', {}) });
      await api(path + 'verify', 'POST', response);
      code = '';
      await unlocked();
    } catch (error) {
      problem = passkeyError(error);
      // Verification can consume the one-time code even when its reply is lost.
      if (enrollment && error instanceof Unreachable) options = load();
    }
    finally { busy = false; }
  }
</script>
<main class="access">
  <div class="mast"><Mark size={48} /><div><strong>Starbay Pilot</strong><small>Your AI agent. Always on board.</small></div></div>
  <div class="unlock">
    <h1>Open your workspace</h1>
    {#if expired}<p role="alert">Your session ended. Unsent messages are kept in this tab.</p>{/if}
    {#await options}
      <p role="status">Loading sign-in options…</p>
      {#key options}<button class="launch-retry" {@attach retryOptions}>Retry</button>{/key}
    {:then access}
      {#if access.mode === 'token'}
        <form onsubmit={event => { event.preventDefault(); void unlock(); }}>
          {#if local}
            <p>Run <code>{access.command}</code> in a terminal and open the link it prints. Or choose your token file, usually <code>data/access-token</code>, or paste its contents below.</p>
            <input type="file" hidden bind:this={picker} onchange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void unlock(file);
            }} />
            <button type="button" disabled={busy} onclick={() => picker?.click()}>Choose token file <Icon name="folder" /></button>
          {:else}
            <p>Run <code>{access.command}</code> on your Pilot server and open the link it prints. Or enter the access token from there.</p>
          {/if}
          <label for="token">Access token</label>
          <input id="token" type="password" bind:value={token} autocomplete="current-password" required spellcheck="false"
            aria-describedby={problem || error ? 'token-error' : undefined} {@attach input => input.focus()} />
          {#if problem || error}<p class="error" id="token-error" role="alert">{problem || error}</p>{/if}
          <button class="primary" disabled={busy || !token.trim()}>{busy ? 'Opening…' : 'Open workspace'} <span aria-hidden="true">→</span></button>
          {#if !local}<div class="token-help">Find <code>access-token</code> in your server’s data directory.</div>{/if}
        </form>
      {:else}
        {#if !window.isSecureContext || !browserSupportsWebAuthn()}
          <p>Open Pilot in a browser that supports passkeys at the configured HTTPS address or localhost.</p>
        {:else if access.setup || (recovery && access.recovery)}
          <form onsubmit={event => { event.preventDefault(); void usePasskey(true); }}>
            <p>Enter the {recovery ? 'recovery' : 'setup'} code from your Pilot host. It expires after ten minutes.</p>
            <label for="passkey-code">{recovery ? 'Recovery code' : 'Setup code'}</label>
            <input id="passkey-code" type="password" bind:value={code} autocomplete="off" required spellcheck="false" disabled={busy}
              pattern={'\\s*[\\w\\-]{43}\\s*'} title="Copy the whole code. It has 43 characters." />
            <label for="first-passkey-name">Passkey name</label>
            <input id="first-passkey-name" bind:value={name} placeholder="e.g. Personal laptop" maxlength="80" autocomplete="off" required disabled={busy} />
            <button class="primary" disabled={busy || !code.trim() || !name.trim()}>
              {busy ? passkeyProgress : 'Create passkey'} <span aria-hidden="true">→</span>
            </button>
          </form>
          {#if recovery}
            <button disabled={busy} onclick={() => { recovery = false; code = ''; problem = ''; }}>Back to passkey sign-in</button>
          {/if}
        {:else}
          <button class="primary" disabled={busy} onclick={() => usePasskey()}>
            {busy ? passkeyProgress : 'Sign in with a passkey'} <span aria-hidden="true">→</span>
          </button>
          {#if access.recovery}
            <button disabled={busy} onclick={() => { recovery = true; problem = ''; }}>Recover with a code</button>
          {/if}
        {/if}
        {#if problem || error}<p class="error" role="alert">{problem || error}</p>{/if}
      {/if}
    {:catch}
      <p class="error" role="alert">Could not load sign-in options.</p>
      <button {@attach retryOptions}>Retry</button>
    {/await}
    {#if retryBoot}
      {#key retryBoot}<button class="launch-retry" onclick={retryBoot}>Try again</button>{/key}
    {/if}
  </div>
</main>
