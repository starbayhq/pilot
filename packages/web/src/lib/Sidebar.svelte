<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { innerHeight } from 'svelte/reactivity/window';
  import { searchQueryLimit, searchResultLimit } from '@starbayhq/pilot-core/contracts';
  import type { ConversationActivity, ConversationSearchResult, ConversationSummary } from '@starbayhq/pilot-core/contracts';
  import { controlTimeout, getUnauthorizedHandler, request } from './api';
  import { chatPath, markLabels, type ChatWorkspace } from './chat-workspace.svelte';
  import { notifications } from './notifications.svelte';
  import { chatClock, chatDate, gregorian } from './dates';
  import Icon from './Icon.svelte';
  import Mark from './Mark.svelte';
  import SidebarChatActions from './SidebarChatActions.svelte';
  import SidebarResizer from './SidebarResizer.svelte';

  let { workspace, drawer, hidden, documentVisible, shortcut, shellWidth, newChat, choose, openChatRoutines, openPanel, close, resize, children }: {
    workspace: ChatWorkspace;
    drawer: boolean;
    /** Hidden on a wide screen. Phones have the drawer. */
    hidden: boolean;
    documentVisible: boolean;
    shortcut: string;
    shellWidth: number;
    newChat: () => void;
    choose: (row: ConversationSummary, hash: string) => void;
    /** Absent while routines are off. */
    openChatRoutines?: (row: ConversationSummary) => void;
    openPanel: (name: 'settings' | 'all-routines' | 'switcher') => void;
    close: () => void;
    resize: (width: number) => void;
    children: Snippet;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  const mobile = new MediaQuery('(max-width: 760px)');
  const chatTimestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  const dayAndTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
  const listed = $derived(mobile.current ? drawer : !hidden);
  let sidebar: HTMLElement;
  let closeButton: HTMLButtonElement;
  let settingsButton: HTMLButtonElement;
  let { active, archived, busy, rows } = $derived(workspace);
  let { id: selected, current, running } = $derived(active);
  let newChatDraft = $derived(selected ? workspace.drafts.get('') : undefined);
  let hasDraft = $derived(newChatDraft && (newChatDraft.attachments.length || /\S/.test(newChatDraft.text)));
  let today = $state(new Date().setHours(0, 0, 0, 0));
  onMount(() => {
    const timer = window.setInterval(() => { today = new Date().setHours(0, 0, 0, 0); }, 60_000);
    return () => window.clearInterval(timer);
  });

  let chatQuery = $derived(workspace.search.trim());
  let searchResults = $state.raw<ConversationSearchResult[]>([]);
  let searchStatus = $state<'loading' | 'ready' | 'error'>('loading');
  let previousSearch = '';
  let lastSearchableEntry = $derived(current?.messages.at(-1)?.id);
  let currentTitle = $derived(current?.title);
  // A chat that needs the owner moves to the top of the recent chats, and back once it no longer does.
  let attention = $derived(new Set(archived || chatQuery ? [] : workspace.attention));
  let visible: (ConversationSummary & Partial<ConversationSearchResult>)[] = $derived.by(() => {
    if (chatQuery) return searchResults;
    const pins: ConversationSummary[] = [];
    const recent: ConversationSummary[] = [];
    for (const row of rows) {
      if (row.archived !== archived || attention.has(row)) continue;
      if (!archived && row.pinnedAt !== undefined) pins.push(row);
      else recent.push(row);
    }
    return [...attention, ...pins.sort((a, b) => b.pinnedAt! - a.pinnedAt!), ...recent];
  });
  // Keep the full list for search and duplicate titles. Mount rows in batches, starting
  // when the sidebar first appears, and keep them when a phone drawer closes.
  const batchSize = 100;
  let limit = $state(0);
  // A new list starts at its top, without every batch the owner scrolled through in the previous one.
  $effect.pre(() => {
    void archived;
    void chatQuery;
    sidebar?.querySelector('nav')?.scrollTo(0, 0);
    limit = Math.min(untrack(() => limit), batchSize);
  });
  $effect(() => {
    if (!listed) {
      // A menu hidden with the sidebar still keeps replies unread.
      const menu = sidebar.querySelector<HTMLElement>(':popover-open');
      if (menu) { menu.hidePopover(); close(); }
      return;
    }
    // A viewport of 34px minimum-height links leaves the header and footer as a scroll buffer.
    const screen = Math.max(20, Math.ceil((innerHeight.current ?? 0) / 34));
    // Preserve the selected link within the first batch, even on a direct visit.
    const activeEnd = selected ? visible.slice(0, batchSize).findIndex(row => row.id === selected) + 1 : 0;
    limit = Math.max(limit, screen, archived || chatQuery ? batchSize : activeEnd);
  });
  function loadOnApproach({ currentTarget: nav }: { currentTarget: HTMLElement }) {
    if (limit < visible.length && nav.scrollHeight - nav.scrollTop - nav.clientHeight < 200) limit += batchSize;
  }

  const needsAttention = 'Needs attention';
  function replyLabel(count: number, toolError: boolean) {
    const label = count > 1 ? count + ' new replies' : markLabels.new;
    return toolError ? label + ' · tool error' : label;
  }
  async function markAllRead({ currentTarget: button }: { currentTarget: HTMLElement }) {
    const list = button.closest('nav')!;
    void workspace.markAllRead();
    // The button is gone, so focus moves to the list it belonged to.
    await tick();
    if (!list.contains(document.activeElement)) list.querySelector('a')?.focus();
  }
  function group(row: ConversationSummary) {
    if (chatQuery) return 'Search results';
    if (archived) return 'Archived';
    if (attention.has(row)) return needsAttention;
    if (row.pinnedAt !== undefined) return 'Pinned';
    return row.createdAt >= today ? 'Today' : 'Earlier';
  }
  let duplicateFormat = $derived.by(() => {
    const titles = Map.groupBy(visible, row => row.title);
    if (titles.size === visible.length) return () => undefined;
    for (const [title, chats] of titles) if (chats.length === 1) titles.delete(title);
    const formats = new Map<string, Intl.DateTimeFormat>();
    return (row: ConversationSummary) => {
      // Compare across every batch, but format a title only once it appears.
      const chats = titles.get(row.title);
      if (!chats) return formats.get(row.id);
      titles.delete(row.title);
      const first = new Date(chats[0].createdAt);
      const start = first.setHours(0, 0, 0, 0);
      const end = first.setHours(24, 0, 0, 0);
      const sameDay = chats.every(row => row.createdAt >= start && row.createdAt < end);
      // Group by the fields a short label displays. Other calendars can have different month boundaries.
      const groups = Map.groupBy(chats, row => {
        const date = new Date(row.createdAt);
        if (sameDay) return date.getHours() * 60 + date.getMinutes();
        return gregorian ? date.getMonth() * 100 + date.getDate() : chatDate.format(date);
      });
      const short = sameDay ? clock : chatDate;
      for (const matches of groups.values()) {
        const format = matches.length === 1 ? short : sameDay ? chatClock : dayAndTime;
        for (const row of matches) formats.set(row.id, format);
      }
      return formats.get(row.id);
    };
  });

  // Finish the initial list even when the drawer is closed. The quick switcher uses it too.
  let olderFailed = $state(false);
  $effect(() => {
    if (!workspace.older || olderFailed) return;
    const signal = getAbortSignal();
    void untrack(() => workspace.refreshRows(controlTimeout(signal))).catch(cause => {
      if (!signal.aborted && !handleUnauthorized(cause)) olderFailed = true;
    });
  });

  let polledAt = 0;
  // The page has just loaded the chats.
  let returning = false;
  $effect(() => {
    // A hidden list still points out chats that need the owner, and a hidden tab does so in its title.
    const notify = notifications.state === 'on';
    if (!listed && !documentVisible && !notify) { polledAt = 0; return; }
    const interval = listed && documentVisible || notify ? 15_000 : 60_000;
    const signal = getAbortSignal();
    let timer: number;
    if (returning && listed && documentVisible && !untrack(() => workspace.older)) {
      // The activity request reports what is wrong.
      void untrack(() => workspace.refreshRows(controlTimeout(signal))).catch(() => {});
    }
    returning = true;
    let failed = false, reconnected = false;
    if (documentVisible) window.addEventListener('online', () => {
      if (failed) void refresh();
      else reconnected = true;
    }, { signal });
    async function refresh() {
      failed = reconnected = false;
      window.clearTimeout(timer);
      // Closing the drawer can abort this check. Only a successful reply counts as recent.
      polledAt = 0;
      const asked = performance.now(), before = untrack(() => workspace.byId);
      try {
        const activity = await request<ConversationActivity>('conversations/activity', { signal: controlTimeout(signal) });
        if (signal.aborted) return;
        if (!workspace.updateActivity(activity, asked, before)) return void refresh();
        polledAt = Date.now();
      } catch (e) {
        if (signal.aborted || handleUnauthorized(e)) return;
        if (reconnected && navigator.onLine) return void refresh();
        failed = true;
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, interval);
    }
    if (documentVisible && (listed || Date.now() - polledAt >= interval)) void refresh();
    else timer = window.setTimeout(refresh, interval);
    return () => window.clearTimeout(timer);
  });

  $effect(() => {
    const query = chatQuery;
    const key = (archived ? 'archived:' : 'recent:') + query;
    const changed = key !== previousSearch;
    previousSearch = key;
    if (changed) {
      searchResults = [];
      searchStatus = 'loading';
    }
    if (!query) return;
    // Refresh an open search after a persisted entry or a change to a chat, also from another device.
    void workspace.rows;
    void lastSearchableEntry;
    if (!changed && selected && currentTitle === undefined) return;
    const params = new URLSearchParams({ q: query, archived: String(archived) });
    const signal = getAbortSignal();
    const timer = setTimeout(async () => {
      try {
        const response = await request<{ results: ConversationSearchResult[] }>('conversations/search?' + params, { signal });
        if (!signal.aborted) {
          searchResults = response.results;
          searchStatus = 'ready';
        }
      } catch (e) {
        if (signal.aborted) return;
        searchStatus = 'error';
        handleUnauthorized(e);
      }
    }, 180);
    return () => clearTimeout(timer);
  });

  function openChatLink(event: MouseEvent, row: ConversationSummary, hash: string) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!busy) choose(row, hash);
  }

  export function focusClose() {
    closeButton.focus();
  }

  export function drawerKeys(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      if (sidebar.querySelector(':popover-open')) return;
      event.preventDefault();
      close();
    } else if (event.key === 'Tab' && document.activeElement === (event.shiftKey ? closeButton : settingsButton)) {
      event.preventDefault();
      (event.shiftKey ? settingsButton : closeButton).focus();
    }
  }
</script>

<aside data-pilot-region="sidebar" id="workspace-navigation" bind:this={sidebar} class={{ open: drawer }}
  role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label="Workspace navigation">
  <div class="sidebar-head">
    <div class="brand"><Mark size={26}/><strong>Pilot</strong></div>
    <button class="menu drawer-close" aria-label="Close navigation" bind:this={closeButton} onclick={close}><Icon name="close" /></button>
  </div>
  <button class="sidebar-new" onclick={newChat} disabled={busy} aria-describedby={hasDraft ? 'new-chat-draft' : undefined}>
    <Icon name="plus" /> New chat
    {#if hasDraft}<small id="new-chat-draft" aria-hidden="true">Draft</small>{/if}
  </button>
  {#if openChatRoutines}
    <button class="sidebar-routines" aria-label="All routines" aria-haspopup="dialog" disabled={busy}
      onclick={() => openPanel('all-routines')}><Icon name="calendar"/> Routines</button>
  {/if}
  <div class="chat-search">
    <label for="chat-search"><Icon name="search" /></label>
    <input id="chat-search" type="search" dir="auto" aria-label="Search chats" title="Search titles and messages"
      placeholder="Search chats" maxlength={searchQueryLimit} bind:value={workspace.search}
      onkeydown={event => {
        if (event.key === 'Escape' && workspace.search && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault(); event.stopPropagation(); workspace.search = '';
        }
      }}/>
    <button class="sidebar-switcher" aria-haspopup="dialog" aria-label="Open quick switcher" title={'Quick switcher (' + shortcut + ')'}
      aria-keyshortcuts="Meta+K Control+K" onclick={() => openPanel('switcher')}><kbd>{shortcut}</kbd><Icon name="action"/></button>
  </div>
  <nav id="sidebar-conversations" aria-label="Conversations" aria-busy={(chatQuery ? searchStatus === 'loading' : workspace.older && !olderFailed) || undefined}
    onscroll={loadOnApproach} onfocusin={loadOnApproach}>
    {#if olderFailed && !chatQuery}
      <button onclick={() => olderFailed = false}>Retry loading older chats</button>
    {/if}
    {#each visible.slice(0, limit) as row, i (row.id)}
      {const heading = $derived(group(row))}
      {#if !i || heading !== group(visible[i - 1])}
        {#if heading === needsAttention && workspace.hasUnread}
          <div class="attention-heading"><h2 class="list-heading">{heading}</h2><button onclick={markAllRead}>Mark all read</button></div>
        {:else}<h2 class="list-heading">{heading}</h2>{/if}
      {/if}
      {const format = $derived(duplicateFormat(row))}
      {const created = $derived(format && { label: format.format(row.createdAt), full: chatTimestamp.format(row.createdAt) })}
      {const mark = $derived(workspace.mark(row.id))}
      {const unread = $derived(workspace.unread(row.id))}
      {const hash = $derived(row.snippet && row.messageId ? '#message-' + row.messageId : unread ? '#end-' + unread.first : '')}
      <div class="chat-row">
        <a href={chatPath(row.id) + hash} title={created ? row.title + '\n' + created.full : row.title} aria-current={row.id === selected ? 'page' : undefined}
          aria-disabled={busy || undefined} tabindex={busy ? -1 : undefined} onclick={event => openChatLink(event, row, hash)}>
          <span class="nav-heading">
            <span class="nav-title" dir="auto">{row.title}</span>
            {#if mark === 'running'}<span class="nav-running" role="img" aria-label="Running" title="Running"></span>{/if}
            {#if created}
              <time class="nav-time" datetime={new Date(row.createdAt).toISOString()} title={created.full}
                aria-label={created.full}>{created.label}</time>
            {/if}
          </span>
          {#if mark && mark !== 'running'}
            <span class={['nav-mark', { fresh: mark === 'new' }]}>{mark === 'new' && unread ? replyLabel(unread.replies, unread.toolError) : markLabels[mark]}</span>
          {/if}
          {#if row.snippet}<span class="nav-snippet" dir="auto">{row.snippet}</span>{/if}
        </a>
        <SidebarChatActions row={chatQuery && row.id === selected && current ? workspace.byId.get(row.id) ?? row : row}
          {busy} created={created?.full} running={row.id === selected && running}
          routines={openChatRoutines && (() => openChatRoutines(row))}
          save={patch => workspace.saveConversation(row.id, patch)} />
      </div>
    {/each}
    {#if limit && visible.length > limit}
      <button onclick={() => limit += batchSize}>Show more chats</button>
    {/if}
    {#if chatQuery}
      {const capped = $derived(visible.length === searchResultLimit)}
      <p role="status" class={['nav-empty', { 'visually-hidden': visible.length > 0 && !capped }]}>
        {searchStatus === 'loading' ? 'Searching…' : searchStatus === 'error' ? 'Could not search chats.'
          : !visible.length ? 'No matching chats.' : visible.length === 1 ? '1 matching chat.' : visible.length + ' matching chats shown.' + (capped ? ' Try a more specific word.' : '')}
      </p>
    {:else if workspace.older}
      {#if !olderFailed}<p class="nav-empty" role="status">Loading older chats…</p>{/if}
    {:else if !visible.length}
      <p class="nav-empty">{archived ? 'No archived conversations yet.' : 'No conversations yet.'}</p>
    {/if}
  </nav>
  {@render children()}
  <div class="sidebar-foot">
    <button aria-controls="sidebar-conversations" onclick={() => workspace.toggleArchiveFilter()}>
      <Icon name={archived ? 'chats' : 'archive'}/>{archived ? 'Back to recent' : 'Archived'}
    </button>
    <button bind:this={settingsButton} aria-haspopup="dialog" onclick={() => openPanel('settings')}><Icon name="settings"/>Settings</button>
  </div>
  <SidebarResizer {shellWidth} {resize} />
</aside>

<style>
  .sidebar-new small { margin-inline-start:auto; color:var(--muted); }
  .attention-heading { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; }
  .attention-heading button { padding:.2rem .5rem; border:0; background:none; color:var(--sidebar-accent); font-size:.72rem; }
  @media (pointer:coarse), (max-width:760px) { .attention-heading button { min-height:44px; } }
  .nav-heading { display:flex; align-items:baseline; gap:.5rem; }
  .nav-title { min-width:0; flex:1; }
  .nav-running { flex:none; align-self:center; width:.45rem; height:.45rem; border-radius:50%; background:var(--sidebar-accent); }
  .nav-mark { font-size:.7rem; font-weight:650; color:var(--pilot-foreground); }
  .nav-mark.fresh { font-weight:550; color:var(--sidebar-accent); }
  .nav-time { white-space:nowrap; font-variant-numeric:tabular-nums; }
  a:has(.nav-time) { scroll-margin-block-start:2rem; }
  a:focus-visible .nav-time::after {
    content:attr(title); position:absolute; z-index:1; inset-inline-end:0; inset-block-end:100%;
    max-width:100%; padding:.25rem .45rem; white-space:normal; pointer-events:none;
    color:var(--pilot-foreground); background:var(--surface); border:1px solid var(--control-border); border-radius:var(--radius-sm);
  }
</style>
