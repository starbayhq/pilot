<script lang="ts">
  import { api, ApiError, getUnauthorizedHandler } from '../../lib/api';
  import type { McpServerView } from '@starbayhq/pilot-core/contracts';
  import { forumAddress, forumSignIn } from '../../lib/mcp-entry';
  import { confirmDiscard } from '../../lib/lazy-dialog';
  import { confirmPasskey, passkeyError } from '../../lib/passkey';
  import Icon from '../../lib/Icon.svelte';
  import McpSignIn from '../../lib/McpSignIn.svelte';
  import MessageActions from '../../lib/MessageActions.svelte';

  let { address, level, privateMessages = false, servers, unconfined, passkeyMode, current, remove, loadError, reload, done, cancel, dirty = $bindable() }: {
    address: string;
    level?: McpServerView['discourse'];
    privateMessages?: boolean;
    servers: McpServerView[];
    unconfined?: boolean;
    passkeyMode: boolean;
    current: () => boolean;
    remove: (name: string, pendingOnly: boolean) => Promise<void>;
    loadError: string;
    reload: () => Promise<void>;
    done: (name?: string, warning?: string) => void;
    cancel: () => void;
    dirty: boolean;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  // svelte-ignore state_referenced_locally
  let site = $state(address);
  let forum = $derived(forumAddress(site, address));
  let existing = $derived(forum && servers.find(server => server.connectedForum === forum));
  // svelte-ignore state_referenced_locally
  let write = $state(level === 'write' || level === 'admin');
  // svelte-ignore state_referenced_locally
  let admin = $state(level === 'admin');
  /**
   * `redirect`: the forum has an MCP server of its own, and its sign-in comes back to Settings. Others give a code,
   * and an older forum shows an answer for the owner to paste.
   */
  let signIn = $state.raw<{ name: string; url?: string; redirect?: true; clientRequired?: true; redirectUrl?: string; code?: string; paste?: true; hint?: string }>();
  let native = $derived(signIn?.redirect || signIn?.clientRequired);
  let payload = $state('');
  let busy = $state(false);
  let error = $state('');
  let failedCancel = false;
  let pending = $derived(signIn && servers.find(server => server.name === signIn!.name));
  // Until a list arrives, keep the link and any answer for the attempt we just started.
  let waiting = $derived(pending ? pending.state === 'signin' : !!loadError);
  $effect(() => { dirty = signIn ? !!payload.trim() : site.trim() !== address; });
  $effect(() => {
    if (!busy && pending && !native && !forumSignIn(pending)) {
      done(pending.name, failedCancel ? 'Pilot couldn’t cancel the sign-in. To disconnect ' + pending.name + ', choose Remove.' : undefined);
    }
  });

  async function send<T>(path: string, data: object) {
    busy = true;
    error = '';
    failedCancel = false;
    try {
      if (passkeyMode) await confirmPasskey({ mcp: true }, current);
      if (!current()) return;
      const result = await api<T>(path, 'POST', data);
      if (signIn) done(signIn.name); // Finish confirms the connection even if the next list fails.
      else await reload();
      return result;
    } catch (e) {
      if (!handleUnauthorized(e)) { error = passkeyError(e); await reload(); }
    } finally { busy = false; }
  }
  // Another tab can reuse a failed sign-in's name for a new connection.
  async function drop() {
    if (!current()) return false;
    busy = true;
    try {
      if (signIn && (pending || loadError)) await remove(signIn.name, !waiting);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 502) { done(undefined, e.message); return false; }
      if (!handleUnauthorized(e)) {
        error = passkeyError(e);
        failedCancel = true;
        void reload();
      }
      busy = false;
      return false;
    }
  }
  async function cancelSignIn() {
    if (confirmDiscard(dirty) && await drop() && current()) done();
  }
  async function connect() {
    if (!await drop() || !current()) return;
    signIn = undefined;
    payload = '';
    signIn = await send('mcp/discourse', { site: forum, write, privateMessages, ...write && admin && { admin } });
  }
</script>

{#if signIn && native}
  <McpSignIn name={signIn.name} {passkeyMode} {current} initial={signIn} bind:dirty/>
  <div class="actions"><button type="button" onclick={cancel}>Back to servers</button></div>
{:else if signIn?.url && waiting}
  <p>Pilot will run <code>@discourse/mcp</code> on its machine. Its key can read everything that your account can, including private messages, drafts and chat.{#if unconfined}{' '}On this system it can read everything that Pilot can, such as your chats and keys.{/if}{#if write}{' '}Its key allows everything that your account may do on the forum, such as managing members and categories.{/if}</p>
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
      {#if error}<p class="error" role="alert">{error}</p>
      {:else if loadError}<p class="error" role="alert">Could not check the sign-in. Pilot will try again.</p>{/if}
      <div class="actions">
        <button type="button" onclick={cancelSignIn}>Cancel</button>
        {#if signIn.paste}<button class="primary" disabled={!payload.trim()}>{busy ? 'Checking…' : 'Finish'}</button>{/if}
      </div>
    </fieldset>
  </form>
{:else if signIn}
  <p class="error" role="alert">{error || pending?.message || 'This sign-in is no longer valid.'}</p>
  <div class="actions">
    <button type="button" disabled={busy} onclick={cancelSignIn}>Cancel</button>
    <button type="button" class="primary" disabled={busy} onclick={connect}>Start again</button>
  </div>
{:else}
  <form onsubmit={event => { event.preventDefault(); void connect(); }}>
    <fieldset disabled={busy}>
      <p>You sign in on the forum. Pilot asks to read topics, posts, profiles, groups, calendars and documentation indexes.</p>
      <label>Forum address
        <input bind:value={site} required inputmode="url" aria-describedby="mcp-forum-address" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://forum.example.com">
      </label>
      <p id="mcp-forum-address">{#if forum}Pilot connects to <strong>{forum}</strong>{:else}The address that you open your forum with, or a link to one of its topics.{/if}</p>
      {#if existing}
        <p>This forum is already connected as <strong>{existing.name}</strong>.{#if existing.source === 'settings'} To change what Pilot may do there, choose <strong>Change access</strong> in the list of servers.{/if}</p>
      {/if}
      <label class="option"><input type="checkbox" bind:checked={privateMessages} aria-describedby="mcp-private-hint">Include private messages, drafts and chat</label>
      <p id="mcp-private-hint" class="metadata">Allow Pilot to read these and, if you allow writing below, to write them too. Your model provider sees what Pilot reads, and a web search can contain parts of it.</p>
      <label class="option"><input type="checkbox" bind:checked={write} onchange={event => { if (!event.currentTarget.checked) admin = false; }} aria-describedby="mcp-write-hint">Let Pilot write posts</label>
      <p id="mcp-write-hint" class="metadata">Also write posts, react, vote and mark solutions. On a forum without an MCP server of its own, this allows everything that your account may do. By default Pilot asks before each change.</p>
      <label class="option"><input type="checkbox" bind:checked={admin} disabled={!write} aria-describedby="mcp-admin-hint">Let Pilot manage the forum</label>
      <p id="mcp-admin-hint" class="metadata">Also edit your profile, moderate, manage members, groups, categories, tags, documentation indexes, themes, webhooks and site settings, use Data Explorer and read reports and source code. Requires writing and the forum’s own MCP server.</p>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="actions">
        <button type="button" onclick={cancel}>Cancel</button>
        <button class="primary" disabled={!forum}>{busy ? 'Asking the forum…' : existing ? 'Add another connection' : 'Connect'}</button>
      </div>
    </fieldset>
  </form>
{/if}

<style>
  .code code { font-size:1.15rem; font-weight:600; letter-spacing:.06em; }
  .continue { margin-bottom:.2rem; }
</style>
