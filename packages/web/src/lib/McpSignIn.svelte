<script lang="ts">
  import { onDestroy } from 'svelte';
  import { visibleArguments } from '@starbayhq/pilot-core/contracts';
  import { api, ApiError, getUnauthorizedHandler } from './api';
  import { confirmPasskey, passkeyError } from './passkey';
  import MessageActions from './MessageActions.svelte';

  type Answer = { url?: string; clientRequired?: true; redirectUrl?: string; hint?: string };
  let { name, passkeyMode, current: panelOpen, initial, disabled, dirty = $bindable() }: {
    name: string; passkeyMode: boolean; current: () => boolean; initial?: Answer; disabled?: boolean; dirty: boolean;
  } = $props();
  let closed = false;
  const current = () => !closed && panelOpen();
  onDestroy(() => { closed = true; dirty = false; });

  const handleUnauthorized = getUnauthorizedHandler();
  // svelte-ignore state_referenced_locally
  let answer = $state.raw<Answer>(initial ?? {});
  /** The other address that the server names for its sign-in, until the owner has confirmed it. */
  let named = $state('');
  let authorizationServer = $state('');
  let askHost = $state(false);
  let clientId = $state('');
  let clientSecret = $state('');
  let busy = $state(false);
  let error = $state('');

  async function start(host = authorizationServer.trim()) {
    busy = true;
    error = '';
    try {
      if (passkeyMode) await confirmPasskey({ mcp: true }, current);
      if (!current()) return;
      const data = { ...clientId.trim() && { clientId: clientId.trim() }, ...clientSecret && { clientSecret }, ...host && { authorizationServer: host } };
      const result = await api<Answer>('mcp/servers/' + encodeURIComponent(name) + '/sign-in', 'POST', Object.keys(data).length ? data : undefined);
      // Back to servers can leave this request running while another form owns the discard prompt.
      if (!current()) return;
      answer = result;
      if (answer.url) dirty = false;
      authorizationServer = host;
      named = '';
    } catch (e) {
      if (closed || handleUnauthorized(e)) return;
      named = e instanceof ApiError && URL.canParse(e.authorizationServer ?? '') ? e.authorizationServer! : '';
      // The server's own words for a named address repeat what the page says below.
      error = named ? '' : passkeyError(e);
      // A server that names several addresses, or none, asks for the right one in words.
      askHost ||= /authorization server/i.test(error);
    } finally { busy = false; }
  }

  // The server takes the way back for ten minutes.
  $effect(() => {
    if (!answer.url) return;
    const timer = setTimeout(() => { answer = {}; error = 'The sign-in link has expired. Start again.'; }, 600_000);
    return () => clearTimeout(timer);
  });
  function leave() {
    try { sessionStorage.setItem('pilot.mcp-sign-in', name); } catch { /* Storage is optional. */ }
  }
</script>

{#if answer.url}
  <p>Sign in there within ten minutes, in this browser. Afterwards you come back to this page.</p>
  {const scope = $derived(new URL(answer.url).searchParams.get('scope'))}
  <p>{#if scope}Pilot asks for these rights: <code class="exact">{visibleArguments(scope).arguments}</code>{:else}The service decides which rights Pilot gets.{/if}</p>
  <a class="continue" href={answer.url} referrerpolicy="no-referrer" onclick={leave}>Continue to {new URL(answer.url).host}</a>
{:else if named}
  <p><strong>{name} signs you in at {new URL(named).host}</strong>, not at its own address. Go on only if you know that this address belongs to the service.</p>
  <div class="actions">
    <button type="button" class="primary" disabled={busy || disabled} onclick={() => start(named)}>Sign in at {new URL(named).host}</button>
  </div>
{:else}
  <form onsubmit={event => { event.preventDefault(); void start(); }}
    oninput={() => dirty = !!(clientId.trim() || clientSecret || askHost && authorizationServer.trim())}>
    <fieldset disabled={busy || disabled}>
      {#if askHost}
        <label>Sign-in address of the service
          <input bind:value={authorizationServer} required inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://auth.example.com">
        </label>
        <p>The service signs you in at another address than its own. Take it from the service’s documentation, never from a chat or a message.</p>
      {/if}
      {#if answer.clientRequired}
        <p>{answer.hint ?? 'This service does not register apps by itself. Create an OAuth app in the service’s developer settings, give it this redirect address, and enter the client ID that you get there.'}</p>
        <div class="code"><code>{answer.redirectUrl}</code><MessageActions text={answer.redirectUrl!}/></div>
        <label>Client ID<input bind:value={clientId} required autocapitalize="off" autocomplete="off" spellcheck="false"></label>
        {#if !answer.hint}
          <label><span>Client secret <small>if the service gave you one</small></span>
            <input type="password" bind:value={clientSecret} autocomplete="new-password">
          </label>
        {/if}
      {/if}
      <div class="actions"><button class="primary">{busy ? 'Asking the server…' : 'Sign in'}</button></div>
    </fieldset>
  </form>
{/if}
{#if error}<p class="error" role="alert">{error}</p>{/if}
