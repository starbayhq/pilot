<script lang="ts" module>
  import type { McpServerView } from '@starbayhq/pilot-core/contracts';

  /** A forum that waits for its sign-in is listed with its address in place of a command. */
  export const forumSignIn = (server: McpServerView) => server.kind === 'program' && /^https?:\/\//.test(server.target);
</script>
<script lang="ts">
  import { onMount } from 'svelte';
  import { api, getUnauthorizedHandler } from './api';
  import { forumAddress } from './mcp-entry';
  import { confirmPasskey, passkeyError } from './passkey';
  import Icon from './Icon.svelte';
  import MessageActions from './MessageActions.svelte';

  let { address, servers, passkeyMode, reload, done, cancel, dirty = $bindable() }: {
    address: string;
    servers: McpServerView[];
    passkeyMode: boolean;
    reload: () => Promise<void>;
    done: (name: string) => void;
    cancel: () => void;
    dirty: boolean;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  // svelte-ignore state_referenced_locally
  let site = $state(address);
  let forum = $derived(forumAddress(site));
  let write = $state(false);
  let admin = $state(false);
  /**
   * `redirect`: the forum has an MCP server of its own, and its sign-in comes back to Settings. Others give a code,
   * and an older forum shows an answer for the owner to paste.
   */
  let signIn = $state.raw<{ name: string; url: string; redirect?: true; code?: string; paste?: true; hint?: string }>();
  let payload = $state('');
  let busy = $state(false);
  let error = $state('');
  let pending = $derived(signIn && servers.find(server => server.name === signIn!.name));
  $effect(() => { dirty = signIn ? !!payload.trim() : site.trim() !== address; });
  $effect(() => { if (pending && !forumSignIn(pending) && !signIn!.redirect) done(pending.name); });
  onMount(() => {
    const timer = setInterval(() => { if (signIn) void reload(); }, 2000);
    return () => clearInterval(timer);
  });

  async function send<T>(path: string, data: object) {
    busy = true;
    error = '';
    try {
      if (passkeyMode) await confirmPasskey({ mcp: true }, () => true);
      return await api<T>(path, 'POST', data);
    } catch (e) {
      if (!handleUnauthorized(e)) error = passkeyError(e);
    } finally {
      await reload();
      busy = false;
    }
  }
  // A sign-in that is over keeps its name for some minutes.
  const drop = () => signIn && api('mcp/servers/' + signIn.name, 'DELETE').catch(() => {});
  async function connect() {
    await drop();
    signIn = await send('mcp/discourse', { site: forum, write, ...write && admin && { admin } }) ?? signIn;
    payload = '';
  }
</script>

{#if signIn?.redirect}
  <p>Sign in on your forum within ten minutes, in this browser. Afterwards you come back to this page.</p>
  <a class="continue" href={signIn.url} referrerpolicy="no-referrer"
    onclick={() => { try { sessionStorage.setItem('pilot.mcp-sign-in', signIn!.name); } catch { /* Storage is optional. */ } }}>Continue to {new URL(signIn.url).host}</a>
{:else if signIn && pending?.state === 'signin' && !error}
  <p>Open your forum, sign in there and approve Pilot. Pilot never sees your password.</p>
  <a class="continue" href={signIn.url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open {new URL(signIn.url).host} <Icon name="external"/></a>
  <form onsubmit={event => { event.preventDefault(); void send('mcp/discourse/' + signIn!.name, { payload: payload.trim() }); }}>
    <fieldset disabled={busy}>
      {#if signIn.hint}<p>{signIn.hint}</p>{/if}
      {#if signIn.code}
        <p>If the forum asks for a code, give it this one:</p>
        <div class="code"><code>{signIn.code}</code><MessageActions text={signIn.code}/></div>
        <p role="status">Waiting for you on the forum…</p>
      {:else}
        <label for="mcp-forum-answer">Answer from the forum</label>
        <p id="mcp-forum-hint">After you approve, the forum shows a long text. Copy all of it and paste it here.</p>
        <textarea id="mcp-forum-answer" bind:value={payload} required rows="3" aria-describedby="mcp-forum-hint" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
      {/if}
      <div class="actions">
        <button type="button" onclick={async () => { await drop(); cancel(); }}>Cancel</button>
        {#if signIn.paste}<button class="primary" disabled={!payload.trim()}>{busy ? 'Checking…' : 'Finish'}</button>{/if}
      </div>
    </fieldset>
  </form>
{:else if signIn}
  <p class="error" role="alert">{error || pending?.message || 'This sign-in is no longer valid.'}</p>
  <div class="actions">
    <button type="button" disabled={busy} onclick={async () => { await drop(); cancel(); }}>Cancel</button>
    <button type="button" class="primary" disabled={busy} onclick={connect}>Start again</button>
  </div>
{:else}
  <form onsubmit={event => { event.preventDefault(); void connect(); }}>
    <fieldset disabled={busy}>
      <p>Pilot searches and reads your forum with your own account. You sign in on the forum, so nobody has to create a key.</p>
      <label>Forum address
        <input bind:value={site} required inputmode="url" aria-describedby="mcp-forum-address" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://forum.example.com">
      </label>
      <p id="mcp-forum-address">{#if forum}Pilot connects to <strong>{forum}</strong>{:else}The address that you open your forum with, or a link to one of its topics.{/if}</p>
      <label class="option"><input type="checkbox" bind:checked={write} aria-describedby="mcp-write-hint">Let Pilot write posts</label>
      <p id="mcp-write-hint" class="metadata">Pilot asks you each time before it posts or changes something.</p>
      <label class="option"><input type="checkbox" bind:checked={admin} disabled={!write} aria-describedby="mcp-admin-hint">Let Pilot manage the forum</label>
      <p id="mcp-admin-hint" class="metadata">Site settings, categories, members and themes. It needs the choice above, and Pilot asks before every change.</p>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="actions">
        <button type="button" onclick={cancel}>Cancel</button>
        <button class="primary" disabled={!forum}>{busy ? 'Asking the forum…' : 'Connect'}</button>
      </div>
    </fieldset>
  </form>
{/if}

<style>
  .code code { font-size:1.15rem; font-weight:600; letter-spacing:.06em; }
  .continue { margin-bottom:.2rem; }
</style>
