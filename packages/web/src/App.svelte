<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { MediaQuery, SvelteMap } from 'svelte/reactivity';
  import { handoverIntro, requiresInteractiveSession, searchQueryLimit, workspaceKey, type ConversationSummary, type ProjectChanges, type RoutineGroup } from '@starbayhq/pilot-core/contracts';
  import { onMissingUpdate } from './lib/watch-conversation';
  import { ChatWorkspace, chatPath, openingChats } from './lib/chat-workspace.svelte';
  import { switcherItems, type Action } from './lib/commands';
  import { createExtensions } from './lib/workspace-extensions.svelte';
  import { watchNotifications } from './lib/notifications.svelte';
  import { isUiCommandAvailable, type UiContext } from './lib/ui-extensions';
  import SidePanel, { type PanelView } from './lib/SidePanel.svelte';
  import type SideFiles from './lib/SideFiles.svelte';
  import { setOpenSummary } from './lib/ChatEntry.svelte';
  import type SideTasks from './lib/SideTasks.svelte';
  import { setOpenFile } from './lib/WebArtifact.svelte';
  import Composer from './lib/Composer.svelte';
  import { ongoing, type TaskTarget } from './lib/transcript.svelte';
  import ConversationThread from './lib/ConversationThread.svelte';
  import { workspaceLabel, workspaceSettingsKey } from './lib/workspace-choice';
  import CommandSwitcher, { type SwitcherItem } from './lib/CommandSwitcher.svelte';
  import Sidebar from './lib/Sidebar.svelte';
  import AppearancePicker from './lib/AppearancePicker.svelte';
  import AssistantName from './lib/AssistantName.svelte';
  import type { AccessMode } from './lib/passkey';
  import Mark from './lib/Mark.svelte';
  import ExtensionSlot from './lib/ExtensionSlot.svelte';
  import Selection from './lib/Selection.svelte';
  import { defaultCommands, defaultSelectionActions } from './lib/default-commands';
  import WorkspacePicker from './lib/WorkspacePicker.svelte';
  import Icon from './lib/Icon.svelte';
  import { api, ApiError, apiPath, controlTimeout, request, setUnauthorizedHandler, Unreachable } from './lib/api';
  import { lazyDialog } from './lib/lazy-dialog';
  import './workspace.css';

  const loadTasks = lazyDialog(() => import('./lib/SideTasks.svelte'));
  const loadChanges = lazyDialog(() => import('./lib/Changes.svelte'));
  const loadFiles = lazyDialog(() => import('./lib/SideFiles.svelte'));
  const loadSettings = lazyDialog(() => import('./lib/Settings.svelte'));
  const loadSessionDetails = lazyDialog(() => import('./lib/SessionDetails.svelte'));
  const loadSideQuestion = lazyDialog(() => import('./lib/SideQuestion.svelte'));
  const loadRoutines = lazyDialog(() => import('./lib/Routines.svelte'));
  const loadAccess = lazyDialog(() => import('./lib/Access.svelte'));
  const loadChatGPTLogin = lazyDialog(() => import('./lib/ChatGPTLogin.svelte'));
  const loadTelegramSetup = lazyDialog(() => import('./lib/TelegramSetup.svelte'));

  let showLogin = $state(false);
  let showTelegram = $state(false);
  let panel = $state<'settings' | 'workspace-settings' | 'mcp' | 'mcp-add' | 'switcher' | 'all-routines' | 'routines' | 'schedule' | null>(null);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform), shortcut = mac ? '⌘K' : 'Ctrl K', control = mac ? '⌃' : 'Ctrl ';
  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  let switcher = $state<ReturnType<typeof CommandSwitcher>>();
  let appearancePicker = $state<ReturnType<typeof AppearancePicker>>();
  let nameEditor = $state<ReturnType<typeof AssistantName>>();
  const renameAssistant = () => nameEditor?.open();
  const openProvider = () => { showLogin = true; };
  const openTelegram = () => { showTelegram = true; };

  let stage = $state<'loading'|'locked'|'ready'|'unavailable'>('loading');
  let retryBoot = $state<() => void>();
  const reload = () => location.reload();
  let error = $state('');
  let passkeyMode = $state(false);
  let loginOptions = $state.raw<Promise<AccessMode>>();
  let expired = $state(false);
  let signingOut: AbortController | undefined;
  function lock(options?: Promise<AccessMode>, sessionEnded = false) {
    // A current chat can see the session end before the sign-out response arrives.
    const logout = signingOut;
    signingOut = undefined;
    // Late sign-out headers could clear the cookie from a subsequent sign-in.
    logout?.abort();
    loginOptions = options;
    expired = sessionEnded && !logout;
    if (!desktop.current) sideOpen = false;
    workspace.clear();
    stage = 'locked';
    // Let open editors save as they close before discarding this session's drafts.
    if (logout) void tick().then(() => workspace.forgetDrafts());
  }
  const handleUnauthorized = setUnauthorizedHandler(cause => {
    if (!(cause instanceof ApiError && cause.status === 401)) return false;
    if (stage !== 'locked') lock(undefined, stage === 'ready');
    return true;
  });
  const workspace = new ChatWorkspace(closePanels, handleUnauthorized);
  const { drafts, runtime, report, workspaceChanged } = workspace;
  const reattachFiles = $derived([...drafts.values()].some(item =>
    item.attachments.some(file => file.kind === 'text' || (file.kind === 'upload' && !file.uploadId))));
  let { active, busy, controlsDisabled, preview } = $derived(workspace);
  let { id: selected, current, running, archived: chatArchived, approvalNotice, delegations } = $derived(active);
  let { agent, provider, row: selectedRow, model, activeModel, thinkingLevel, location: workspaceChoice, project, draft } = $derived(runtime);
  const changesUrl = $derived(selectedRow && runtime.managed && workspaceChoice && workspaceChoice !== 'none' && !runtime.unavailableReason
    ? `conversations/${selected}/changes?workspaceRevision=${selectedRow.workspaceRevision ?? 0}` : undefined);
  const repositories = new SvelteMap<string, boolean>();
  let changesView = $state<'commit' | 'reply' | 'chat'>('chat');
  const projectKey = $derived(workspaceKey(workspaceChoice ?? 'none', project));
  let focusedElement = $state<Element | null>();
  let probe: AbortController | undefined;
  const panelKey = 'pilot.panel:' + import.meta.env.BASE_URL;
  const desktop = new MediaQuery('(min-width: 961px)');
  const narrow = new MediaQuery('(max-width: 760px)');
  const saved = $state({ open: false, view: '', width: 420, listHidden: false });
  try {
    const prefs = JSON.parse(localStorage.getItem(panelKey) ?? '{}');
    saved.open = prefs.open === true;
    saved.listHidden = prefs.listHidden === true;
    // Up to version 0.9.1, Notes was part of Eclipse.
    if (typeof prefs.view === 'string') saved.view = prefs.view === 'eclipse' ? 'addon.notes' : prefs.view;
    saved.width = Number(prefs.width ?? localStorage.getItem('pilot.eclipse.' + import.meta.env.BASE_URL + '.notes.width')) || 420;
  } catch { /* Preferences are optional. */ }
  let shownPanel = $state<string | null>(null);
  // An empty view stays open if the owner asked for it, or if it had something in it before. Another chat starts afresh.
  let shownIn = $state.raw<object>(), keepShown = $state(false);
  let sideOpen = $state(desktop.current && saved.open), panelWidth = $state(saved.width);
  const keepChanges = $derived(shownPanel === '/changes' || focusedElement?.id === 'side-tab-/changes');
  // Check once per opening or workspace switch. A full read takes precedence over an outstanding probe.
  $effect(() => {
    const url = changesUrl, key = projectKey;
    if (!sideOpen || stage !== 'ready' || !url || untrack(() => repositories.get(key) || sideView?.id === '/changes')) return;
    const request = probe = new AbortController();
    const { signal } = request;
    void api<ProjectChanges>(url + '&probe=1', 'GET', undefined, controlTimeout(signal)).then(data => {
      if (!signal.aborted) repositories.set(key, !data.noGit || data.omitted);
    }, error => {
      if (!signal.aborted && !handleUnauthorized(error)) repositories.delete(key);
    });
    return () => request.abort();
  });
  // Tasks and Files have a tab only once there is something in them. Undefined means that Pilot doesn't know yet.
  const loadingChat = $derived(!!selected && !current);
  const hasTasks = $derived(loadingChat ? undefined : running || !!current?.plan || !!delegations?.length || active.transcript.tailBefore !== undefined
    || active.transcript.rows.some(row => row.role === 'tools' || row.role === 'search' || ('delegation' in row && !!row.delegation)));
  const listsFiles = $derived(!!delegations?.some(task => task.artifacts?.length) || active.transcript.rows.some(row => 'text' in row
    && !!(row.artifact || row.delegation?.artifacts?.length || row.attachments?.length || row.sources?.length)));
  // Only the server can tell what is in earlier messages, or whether a tool read a topic or note that Files lists.
  const lookup = $derived(active.transcript.filesLookup);
  const askFiles = $derived(!!current && !listsFiles && (active.transcript.tailBefore !== undefined || !!lookup));
  let filesCheck = $state.raw<{ chat: string; found: boolean | 'unknown' }>();
  const checkedFiles = $derived(filesCheck?.chat === selected ? filesCheck.found : undefined);
  const hasFiles = $derived(loadingChat ? undefined : listsFiles || checkedFiles === 'unknown' || (checkedFiles ?? (askFiles ? undefined : false)));
  $effect(() => {
    const chat = selected;
    void lookup;
    if (!sideOpen || stage !== 'ready' || !askFiles || untrack(() => checkedFiles) === true) return;
    const signal = getAbortSignal();
    void api<{ found: boolean }>(`conversations/${chat}/files?probe=1`, 'GET', undefined, controlTimeout(signal)).then(({ found }) => {
      if (!signal.aborted) filesCheck = { chat, found };
    }, error => {
      // Let Files show the error, then try again on the next opening.
      if (!signal.aborted && !handleUnauthorized(error)) filesCheck = { chat, found: 'unknown' };
    });
  });
  let sidePanel = $state<ReturnType<typeof SidePanel>>();
  let fileView = $state<ReturnType<typeof SideFiles>>();
  let taskView = $state<ReturnType<typeof SideTasks>>();
  setOpenFile(async target => {
    const owner = active;
    try {
      if (!await showPanel('/files')) return;
      await loadFiles();
      await tick();
      if (owner === active) fileView?.open(target);
    } catch (error) { report(error); }
  });
  let opener: Element | null, panelButton = $state<HTMLButtonElement>();
  function rememberPanel(width = saved.width) {
    if (desktop.current) saved.open = sideOpen;
    saved.width = width;
    try { localStorage.setItem(panelKey, JSON.stringify(saved)); } catch { /* Keep it for this visit. */ }
  }
  // One entry for the whole sheet. Native dialog cancel, X and links must finish
  // unwinding it before a caller can navigate to another message or chat.
  let unwinding = $state.raw<PromiseWithResolvers<void>>();
  function removeSheetEntry() {
    if (history.state?.sheet && !unwinding) {
      const step = unwinding = Promise.withResolvers();
      // A page in Files can have entries of its own. history.back() would only step through those.
      (window.navigation?.canGoBack ? navigation : history).back();
      // Older browsers do just that, and many entries can push out the one below the sheet. Never wait for either.
      setTimeout(() => {
        if (unwinding !== step) return;
        history.replaceState(null, '');
        void restoreHistory();
      }, 1000);
    }
    return unwinding?.promise;
  }
  $effect(() => {
    if (stage === 'loading' || unwinding) return;
    if (sideOpen && !desktop.current && stage === 'ready') {
      // The chat restores its own position. Back must not refocus an old #message link.
      history.scrollRestoration = 'manual';
      if (!history.state?.sheet) history.pushState({ sheet: true }, '');
    } else void removeSheetEntry();
  });
  let taskTarget = $state.raw<TaskTarget>();
  async function showPanel(id: string | null, back = false, target?: TaskTarget) {
    const owner = active;
    if (sidePanel && id !== sideView?.id) {
      try { if ([fileView, taskView].some(view => view?.beforeLeave(back) === false) || !await sidePanel.mayLeave(back)) return false; }
      catch (error) { report(error); }
      if (back && desktop.current) { focusChat(chatArchived, false); return false; }
    }
    if (target && owner !== active) return false;
    if (!sideOpen && id !== null) {
      const focused = document.activeElement;
      if (!desktop.current && (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement)) focused.blur();
      opener = document.activeElement;
    }
    taskTarget = target;
    if (sideOpen !== (id !== null) && !active.jump) active.jump = active.place?.();
    sideOpen = id !== null;
    if (id) {
      shownPanel = saved.view = id;
      shownIn = owner;
      keepShown = true;
    }
    rememberPanel();
    await tick();
    if (id === null) await removeSheetEntry();
    if (owner !== active) return false;
    if (desktop.current && active.follow && !active.jump) thread?.scrollToLatest();
    if (sideOpen) sidePanel?.focus();
    // A slow save can close the panel while the owner already types elsewhere.
    else if (document.activeElement === document.body) (opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : panelButton)?.focus({ preventScroll:true });
    return true;
  }
  let summary = $state('');
  setOpenSummary(text => openDetails('/info', text));
  async function openDetails(view: '/ask' | '/info', text = '') {
    const owner = active;
    if (!await showPanel(view)) return;
    summary = text;
    const tab = document.activeElement;
    try { await (view === '/ask' ? loadSideQuestion() : loadSessionDetails()); }
    catch { return; } // The view shows the load error.
    await tick();
    if (owner !== active || tab !== document.activeElement) return;
    const target = document.getElementById(view === '/ask' ? 'side-question' : text ? 'summary-title' : 'session-title');
    target?.focus();
    target?.scrollIntoView({ block: 'start' });
  }
  const panelNotice = $derived(approvalNotice ? 'Review approval in chat' : workspace.question ? 'Answer a question in chat'
    : workspace.error && shownPanel === '/tasks' ? 'View error in chat'
    : current?.status === 'failed' || current?.error ? 'View failed reply in chat'
    : shownPanel === '/tasks' && workspace.deliveryNotice ? 'Check message delivery in chat'
    : ['Reconnecting', 'Disconnected'].includes(active.connection) ? 'Connection lost. Return to chat' : '');
  async function returnToChat() {
    if (!await uiContext.revealChat()) return;
    if (approvalNotice) workspace.jumpTo('approval');
    else if (workspace.question) document.querySelector<HTMLElement>('.questions input')?.focus();
    else thread?.scrollToLatest();
  }
  // Without a remembered view, open on what the chat has. Arriving files or steps never switch the view.
  function togglePanel() {
    if (sideOpen) return showPanel(null);
    const remembered = waitingForPanel || sideView?.id === saved.view;
    if (current?.status === 'running' && (!desktop.current || !remembered)) return showPanel('/tasks');
    return showPanel('');
  }
  let currentTitle = $derived(current?.title);
  let origin = $derived(current?.branchedFrom);
  let parent = $derived(origin && workspace.byId.get(origin.id));
  let hasConversation = $derived(!!current);
  // A phone has the list in a drawer, and a wide screen can hide it. Its button then points out the chats behind it. The
  // open chat counts while it has results that were not on screen.
  let elsewhere = $derived(workspace.attention.filter(row => row.id !== selected || workspace.unread(row.id)).length);
  let drawer = $state(false);
  let visibility = $state<DocumentVisibilityState>();
  let sidebarWidth = $state(260);
  let shellWidth = $state(0);
  let thread = $state<ReturnType<typeof ConversationThread>>();
  let composer = $state<ReturnType<typeof Composer>>();
  let title = $state<string>();
  let titleInput = $state<HTMLInputElement>();
  let heading = $state<HTMLElement>();
  let sidebar = $state<ReturnType<typeof Sidebar>>();
  let menuButton = $state<HTMLButtonElement>(null!);

  $effect(() => {
    if (!drafts.unsaved.size) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  });

  $effect(() => {
    if (!active.accepted || visibility !== 'visible') return;
    return onMissingUpdate(active.watch?.resync);
  });

  let builtInActions: Action[] = $derived([
    { label: 'New chat', command: '/new', available: !busy, run: newChat },
    { label: 'New chat in this project', command: '/new-here', available: !busy && hasConversation && !!runtime.projectChat,
      run: () => { if (runtime.projectChat && workspace.prepareNewChat(runtime.projectChat)) newChat(); } },
    { label: 'Open settings', command: '/settings', run: () => { panel = 'settings'; } },
    { label: 'Open appearance', run: () => appearancePicker?.open() },
    { label: 'Rename your assistant', run: renameAssistant },
    { label: 'Focus message box', available: !chatArchived && !busy, run: () => composer?.focus() },
    { label: 'Choose model', command: '/model', available: !controlsDisabled, run: () => composer?.openRuntime('model') },
    { label: 'Choose reasoning effort', command: '/effort', available: !!activeModel?.thinkingLevels.length && activeModel.reasoning && !controlsDisabled, run: () => composer?.openRuntime('thinking') },
    { label: 'Hand over a job', command: '/job', available: !chatArchived && !busy && !!activeModel, run: () => composer?.handOver() },
    { label: 'Show changes', command: '/changes', available: !!changesUrl, run: () => { void showPanel('/changes'); } },
    { label: 'Show files', command: '/files', run: () => { void showPanel('/files'); } },
    { label: 'Show tasks', command: '/tasks', available: !!selected, run: () => { void showPanel('/tasks'); } },
    { label: 'Show session info', command: '/session', run: () => openDetails('/info') },
    { label: 'Save chat as Markdown', command: '/export', available: hasConversation,
      run: () => Object.assign(document.createElement('a'), { href: apiPath('conversations/' + selected + '/export'), download: '' }).click() },
    { label: 'Ask a side question', command: '/side', available: hasConversation && !!activeModel, run: () => openDetails('/ask') },
    { label: 'Manage routines', command: '/routines', available: !!selectedRow, run: () => { panel = 'routines'; } },
    { label: 'Schedule message', command: '/schedule', available: hasConversation && !chatArchived && !!activeModel && !requiresInteractiveSession(activeModel.provider) && !runtime.draftOutdated, run: () => { panel = 'schedule'; } },
    { label: 'ChatGPT connection', command: '/login', run: openProvider },
    { label: 'Telegram', run: openTelegram },
    { label: 'Add an MCP server', get available() { return mcpEnabled; }, run: () => { panel = 'mcp-add'; } },
    { label: 'Make an add-on', command: '/add-on', get available() { return addonsEnabled && uiContext.canEditDraft; },
      run: () => uiContext.setDraft('Make me an add-on that ') },
    { label: 'Rename conversation', command: '/rename', available: hasConversation && !busy && title === undefined, run: startRename },
    { label: chatArchived ? 'Restore conversation' : 'Archive conversation', command: '/archive',
      available: hasConversation && !busy && !running, run: () => workspace.change({ archived: !chatArchived }) },
    { label: 'Stop response', available: running, run: () => composer?.stop() }
  ]);
  const extensions = createExtensions(
    untrack(() => builtInActions.flatMap(action => action.command ? [action.command] : [])),
    () => stage === 'ready', handleUnauthorized
  );
  let uiRegistry = $derived(extensions.registry);
  // The page part of an add-on appears as soon as this chat has saved it.
  const savedAddon = $derived(current?.messages.findLast(message => message.name === 'save_addon' && !message.failed)?.id);
  $effect(() => {
    if (!savedAddon) return;
    const known = untrack(() => uiRegistry.errors);
    untrack(() => extensions.loadAddons()).then(() => {
      const problem = uiRegistry.errors.find(error => error.startsWith('addon.') && !known.includes(error));
      if (problem) report(new Error(`An add-on has a mistake in its part for this page. ${problem} Tell Pilot, so that it can correct this.`));
    });
  });
  let uiContext: UiContext = $derived.by(() => {
    const owner = active;
    return {
      uiExtensions: extensions.ids,
      panel: shownPanel, showPanel,
      async revealChat() { return desktop.current ? sidePanel?.mayLeave(false) ?? true : showPanel(null); },
      assistantName: agent?.assistantName, renameAssistant,
      hostExtensions: extensions.host, refreshHostExtensions: extensions.refresh,
      conversationId: selected || null, model, modelInfo: activeModel, thinkingLevel, draft: draft.text,
      canEditDraft: stage === 'ready' && !busy && !chatArchived && (!selected || hasConversation),
      async setDraft(text) {
        if (owner !== active || (sideOpen && !desktop.current && !await showPanel(null))) return;
        if (owner !== active || !uiContext.canEditDraft) return;
        drawer = false;
        runtime.updateDraft({ ...draft, text });
        void tick().then(() => { if (owner === active) composer?.focus(); });
      }
    };
  });
  $effect(() => {
    if (panel === 'switcher' || shownPanel === '/info' || shownPanel === '/files' || workspace.mcpIssues?.length) extensions.ensureHost();
  });
  $effect(() => {
    const id = sideOpen && stage === 'ready' ? sideView?.id ?? null : null, chat = active;
    if (untrack(() => shownPanel !== id || shownIn !== chat)) keepShown = false;
    shownPanel = id;
    shownIn = chat;
    if ((id === '/tasks' && hasTasks) || (id === '/files' && (listsFiles || checkedFiles === true))) keepShown = true;
  });
  const wantedView = $derived((shownIn === active && shownPanel) || saved.view);
  const showsTab = (id: string, useful?: boolean) => useful || (wantedView === id && (useful === undefined || (keepShown && shownPanel === id)));
  // Wait for the add-ons before falling back from a panel of one. The names of built-in tabs start with a slash.
  const waitingForPanel = $derived(!shownPanel && extensions.loading && !!saved.view && !saved.view.startsWith('/'));
  const views: PanelView[] = $derived.by(() => {
    if (waitingForPanel) return [];
    const views: PanelView[] = uiRegistry.panels(uiContext);
    views.unshift({ id: '/info', title: 'Info', content: info });
    if (selected && activeModel) views.unshift({ id: '/ask', title: 'Ask', content: ask });
    // A project has files that no message holds.
    if (changesUrl || showsTab('/files', hasFiles)) views.unshift({ id: '/files', title: 'Files', content: files });
    if (selected && showsTab('/tasks', hasTasks)) views.unshift({ id: '/tasks', title: 'Tasks', content: tasks });
    if (changesUrl && (keepChanges || repositories.get(projectKey) !== false)) views.unshift({ id: '/changes', title: 'Changes', content: changes });
    return views;
  });
  const sideView = $derived([wantedView, '/tasks', hasFiles || !changesUrl ? '/files' : '', '/info'].map(id => views.find(view => view.id === id)).find(view => view));
  const mcpEnabled = $derived(extensions.host?.includes('pilot.mcp') ?? true);
  const addonsEnabled = $derived(extensions.host?.includes('pilot.add-ons') ?? true);
  const commands = $derived([...uiRegistry.commands, ...defaultCommands.filter(({ command }) => !uiRegistry.commands.some(entry => entry.command === command))]);
  let actions: Action[] = $derived([...builtInActions, ...commands.map(entry => ({
    label: entry.label, command: entry.command, available: isUiCommandAvailable(entry, uiContext),
    run: () => runAction(() => entry.run(uiContext))
  }))]);
  async function runAction(run: Action['run']) {
    const owner = active;
    try { await run(); }
    catch (e) { if (owner === active) report(e); }
  }
  async function launch(item: SwitcherItem) {
    if (drawer) await setDrawer(false);
    else await tick();
    if (stage === 'ready') await runAction(() => item.run());
  }

  async function dismissPanel() {
    panel = null;
    // The opener can disappear, e.g. Schedule message in the collapsed phone composer.
    await tick();
    if (document.activeElement === document.body) heading?.focus({ preventScroll: true });
  }

  function closePanels(changed: boolean) {
    if (changed) { title = undefined; summary = ''; taskTarget = undefined; }
    drawer = false;
    showLogin = false;
    showTelegram = false;
    panel = null;
  }

  // A focused Message opens the keyboard on touch screens. Leave it closed there.
  function focusChat(archived: boolean, quiet = touch.matches) {
    if (quiet || archived) heading?.focus({ preventScroll: true });
    else composer?.focus();
  }
  // The sign-in form that held focus is gone.
  async function unlocked(afterLogin = true) {
    await bootstrap();
    if (afterLogin && stage === 'locked') error = 'Pilot couldn’t keep you signed in. Allow cookies for this site and try again.';
    await tick();
    if (stage === 'ready' && !active.jump) focusChat(!!selectedRow?.archived);
  }
  async function bootstrap() {
    if (retryBoot) return;
    if (stage === 'unavailable') stage = 'loading';
    error = '';
    let options: Promise<AccessMode> | undefined;
    try {
      let result;
      do {
        // After expiry the modules are loaded and a reload would drop unsubmitted files.
        const retry = new Promise<void>(resolve => { retryBoot = expired ? () => resolve() : reload; });
        const controller = new AbortController();
        const init: RequestInit = { cache: 'no-store', signal: controller.signal };
        options = request<AccessMode>('access', init);
        const opening = Promise.all([
          options, openingChats(init), runtime.refreshCatalog(), extensions.load()
        ]);
        result = await Promise.race([opening, retry]);
        if (!result) controller.abort();
      } while (!result);
      const [access, { rows, older }] = result;
      workspace.rows = rows;
      workspace.older = older;
      passkeyMode = access.mode === 'passkey';
      drafts.restore();
      stage = 'ready';
      // A sign-in at an MCP server comes back with this mark. Settings shows what became of it.
      const address = new URL(location.href);
      const signedIn = address.searchParams.get('settings') === 'mcp';
      address.searchParams.delete('settings');
      if (signedIn) history.replaceState(history.state, '', address);
      workspace.restore(true);
      if (signedIn) panel = 'mcp';
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) lock(options, expired);
      else { stage = 'unavailable'; error = e instanceof Error ? e.message : 'Could not reach Pilot.'; }
    } finally { retryBoot = undefined; }
  }
  /** A link from the terminal carries a code that signs in once. */
  const linkCode = () => /^#sign-in=(.+)/.exec(location.hash)?.[1];
  async function openLink() {
    const code = linkCode();
    if (!code) return bootstrap();
    history.replaceState(history.state, '', location.pathname + location.search);
    if (stage === 'ready') return;
    let problem = '';
    try { await api('session', 'POST', { code }); }
    catch (e) { problem = e instanceof Error ? e.message : 'Could not reach Pilot.'; }
    // A browser that is signed in can open an old link.
    await unlocked(!problem);
    if (problem && stage === 'locked') error = problem;
  }
  async function login(token: string) {
    try { await api('session', 'POST', { token: token.trim() }); await unlocked(); }
    catch (e) { error = e instanceof Error ? e.message : 'Could not reach Pilot.'; }
  }
  async function logout() {
    if (signingOut) return;
    const attempt = signingOut = new AbortController();
    const signal = () => controlTimeout(attempt.signal);
    try {
      await workspace.flush();
      if (attempt.signal.aborted) return;
      await api('session', 'DELETE', undefined, signal());
      if (!attempt.signal.aborted) lock();
    } catch (e) {
      // If the reply was lost, confirm the session ended before clearing unsent work.
      if (e instanceof Unreachable && !attempt.signal.aborted) {
        try { await request('agent', { cache: 'no-store', signal: signal() }); }
        catch (probe) { if (!attempt.signal.aborted && handleUnauthorized(probe)) return; }
      }
      if (attempt.signal.aborted || handleUnauthorized(e)) return;
      signingOut = undefined;
      throw e;
    }
  }
  onMount(() => {
    void openLink();
    return () => {
      runtime.invalidate();
      active.close();
    };
  });
  async function setDrawer(open: boolean) {
    drawer = open;
    await tick();
    if (open) sidebar?.focusClose();
    else menuButton?.focus();
  }
  // The list is a drawer on a phone.
  function toggleList() {
    if (narrow.current) return setDrawer(!drawer);
    if (!saved.listHidden && document.getElementById('workspace-navigation')?.contains(document.activeElement)) menuButton?.focus();
    if (!active.jump) active.jump = active.place?.();
    saved.listHidden = !saved.listHidden;
    rememberPanel();
  }
  function workspaceKeys(event: KeyboardEvent) {
    // A held Enter must not press the button that gets the focus next, such as Approve.
    if (event.repeat && event.key === 'Enter' && event.target instanceof HTMLButtonElement) event.preventDefault();
    if (stage !== 'ready' || showLogin || showTelegram || (panel && panel !== 'switcher') || event.isComposing || event.keyCode === 229) return;
    const key = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase();
    const list = key === 'b' && !event.metaKey, side = key === '.' || (key === 'e' && !event.metaKey);
    if ((list || side) && !panel && !event.defaultPrevented && (list ? !sideOpen || desktop.current : !drawer && !waitingForPanel)
      && !document.querySelector('dialog:modal:not(#side-panel), :popover-open')) {
      event.preventDefault();
      if (!event.repeat) void (list ? toggleList() : togglePanel());
      return;
    }
    if (!panel && event.target instanceof Element && event.target.closest('dialog:modal')) return;
    if (key === 'k') {
      event.preventDefault();
      if (event.repeat) return;
      if (switcher) return switcher.dismiss();
      // The button of an open panel gets the focus first, so that it has it again after the switcher.
      document.querySelector<HTMLElement>(':popover-open')?.hidePopover();
      panel = 'switcher';
      return;
    }
    if (switcher) return;
    if (drawer) sidebar?.drawerKeys(event);
    else if (title !== undefined && !busy && event.key === 'Escape' && event.target instanceof Element && event.target.closest('form.rename')) {
      event.preventDefault();
      void finishRename();
    }
  }
  async function startRename() {
    if (!current || busy) return;
    title = current.title;
    await tick();
    titleInput?.focus();
    titleInput?.select();
  }
  async function finishRename(save = false) {
    const owner = active;
    if (save && !await workspace.saveConversation(selected, { title })) {
      if (owner === active) titleInput?.focus();
      return;
    }
    if (owner !== active) return;
    title = undefined;
    await tick();
    if (!drawer) heading?.focus();
  }

  async function choose(row: Pick<ConversationSummary, 'id' | 'archived'>, hash = '') {
    const fromDrawer = drawer;
    workspace.choose(row, hash);
    drawer = false;
    if (hash) return;
    await tick();
    focusChat(row.archived, fromDrawer || touch.matches);
  }
  const clearNotifications = watchNotifications(workspace, row => void choose(row));
  async function restoreHistory() {
    const unwound = unwinding;
    unwinding = undefined;
    unwound?.resolve();
    if (stage !== 'ready') return;
    // Quick steps can arrive as one and end in another chat than the one below the sheet.
    const moved = () => location.pathname !== chatPath(selected);
    if (unwound && !moved()) return;
    if (history.state?.sheet) {
      if (moved()) workspace.restore();
      if (desktop.current) void removeSheetEntry();
      else if (!sideOpen) await showPanel('');
      return;
    }
    const popover = document.querySelector<HTMLElement>(':popover-open');
    if (sideOpen && !desktop.current) {
      const nested = document.querySelector<HTMLDialogElement>('dialog:modal:not(#side-panel)');
      if (popover) popover.hidePopover();
      else if (nested) nested.requestClose?.();
      else await showPanel(null, true);
      // A detail used Back, or an editor refused to leave. Keep the same entry.
      if (sideOpen) history.forward();
      if (sideOpen || !moved()) return;
    }
    const previous = selected;
    const closing = popover || drawer || document.querySelector('dialog[open]');
    // The runtime picker would otherwise stay open and start editing the next chat.
    popover?.hidePopover();
    // Release the preview's focus before a same-chat link targets a message.
    document.querySelector<HTMLDialogElement>('.composer-body dialog:modal')?.close();
    workspace.restore();
    // The same textarea survives Back and Forward. Keep the keyboard closed in the next chat.
    if (touch.matches && previous !== selected && document.activeElement instanceof HTMLTextAreaElement) {
      document.activeElement.blur();
    }
    // A link focuses its message. A saved reading position only scrolls.
    if (closing && (!active.jump || (active.jump !== 'approval' && active.jump.top !== undefined))) {
      await tick();
      heading?.focus({ preventScroll: true });
    }
  }
  async function searchMessages(query: string) {
    workspace.search = query.slice(0, searchQueryLimit);
    if (narrow.current) return setDrawer(true);
    if (saved.listHidden) toggleList();
    await tick();
    document.getElementById('chat-search')?.focus();
  }
  function newChat() {
    workspace.choose({ id: '', archived: false });
    void tick().then(() => composer?.focus());
  }
  async function useAnswer(answer: string) {
    const source = selectedRow;
    const text = handoverIntro + '\n\n' + answer.replace(/\r\n?/g, '\n').replace(/^/gm, '> ') + '\n\n';
    if (!source || !workspace.prepareNewChat({ ...source, offline: true }, { text, attachments: [] })) return;
    if (!await uiContext.revealChat()) return;
    newChat();
    if (source.workspaceUnavailable) workspace.error = 'The original workspace is unavailable. This draft has no workspace.';
  }
  /** The chat goes on in the original project. */
  async function deleteCopy() {
    const { id } = active, { folder, row } = runtime;
    if (!folder?.copy) return;
    // On a phone, the sidebar covers the error.
    if (!await workspace.saveConversation(id, { location: 'local', project: folder.copy.source, workspaceRevision: row?.workspaceRevision ?? 0 })) return void uiContext.revealChat();
    changesView = 'commit'; // What was moved shows there. Pilot saved no earlier state of the original for this chat.
    try { await api('settings/workspace/folders/' + encodeURIComponent(folder.name), 'DELETE', undefined, AbortSignal.timeout(300_000)); }
    catch (cause) {
      workspace.report(cause);
      void uiContext.revealChat();
    }
    await runtime.refreshAgent();
  }

  function checkWorkspace() {
    if (stage === 'ready') void runtime.refreshAgent();
  }

  // A tab switch can fire both events. Returning to a second window can fire focus alone.
  let resumeFrame = 0;
  function revisit() {
    if (resumeFrame || document.hidden || stage !== 'ready') return;
    resumeFrame = requestAnimationFrame(() => {
      resumeFrame = 0;
      if (showLogin) checkWorkspace();
      else if (stage === 'ready') void runtime.refreshCatalog().catch(handleUnauthorized);
    });
  }

  let managedRoutine = $state<string>();
  $effect(() => { if (panel !== 'routines') managedRoutine = undefined; });
  async function openChatRoutines(row: Pick<ConversationSummary, 'id' | 'archived'>) {
    await choose(row);
    panel = 'routines';
  }
  // Waiting runs link to the live approval. Other runs use the same message links as chat search.
  async function openRoutineRun({ conversationId, archived }: Pick<RoutineGroup, 'conversationId' | 'archived'>, messageId?: string) {
    panel = null;
    if (sideOpen && !desktop.current && !await showPanel(null)) return;
    drawer = false;
    workspace.choose({ id: conversationId, archived }, messageId ? '#message-' + messageId : '');
    if (!messageId) workspace.jumpTo('approval');
  }
</script>

{#snippet dialogLoadError(close: () => void = dismissPanel)}
  <dialog class="workspace-dialog" aria-label="Loading failed" {@attach dialog => dialog.showModal()} onclose={close}>
    <p role="alert">Could not load this panel. Reload the page to try again.</p>
    <form method="dialog"><button>Close</button></form>
  </dialog>
{/snippet}

{#snippet sidebarLoadError(view: string)}
  <p role="status">Could not load {view}. Reload the page to try again.</p>
{/snippet}

{#snippet info()}
  {#await loadSessionDetails() then SessionDetails}
    <SessionDetails chat={current} {runtime} {summary} visible={visibility === 'visible'} mcp={!!extensions.host?.includes('pilot.mcp')}
      managing={panel === 'routines' || panel === 'schedule' || panel === 'all-routines'} waiting={!!approvalNotice}
      manage={id => { managedRoutine = id; panel = 'routines'; }}
      open={message => openRoutineRun({ conversationId: selected, archived: chatArchived }, message)}/>
  {:catch}{@render sidebarLoadError('session info')}{/await}
{/snippet}

{#snippet ask()}
  {#await loadSideQuestion() then SideQuestion}
    {#if current}<SideQuestion chat={active} {model} useAnswer={busy || workspace.sending ? undefined : useAnswer}/>{/if}
  {:catch}{@render sidebarLoadError('side questions')}{/await}
{/snippet}

{#snippet files()}
  {#await loadFiles() then Files}
    <Files bind:this={fileView} transcript={active.transcript} modal={!desktop.current} logbook={!!extensions.host?.includes('mcp.logbook')} show={async file => {
      const owner = active;
      const child = 'artifact' in file && delegations?.find(task => task.conversationId === file.artifact.conversationId);
      if (child && !document.getElementById('task:' + child.conversationId)) {
        await showPanel('/tasks', false, { child, direct: true });
      } else if (await uiContext.revealChat() && owner === active) workspace.jumpTo({ messageId: file.messageId, file: 'url' in file ? undefined : file });
    }}/>
  {:catch}{@render sidebarLoadError('files')}{/await}
{/snippet}

{#snippet tasks()}
  {#await loadTasks() then Tasks}
    <Tasks bind:this={taskView} {workspace} bind:target={taskTarget} modal={!desktop.current}
      history={thread?.activityHistory} back={() => showPanel(null, true)}/>
  {:catch}{@render sidebarLoadError('tasks')}{/await}
{/snippet}

{#snippet changes()}
  {#if changesUrl && current}
    {#key changesUrl}
      {#await loadChanges() then Changes}
        <Changes bind:view={changesView} url={changesUrl} chat={current} copy={runtime.folder?.copy} {deleteCopy} visible={visibility === 'visible'} onRead={missing => { probe?.abort(); repositories.set(projectKey, !missing); }}
          review={uiContext.canEditDraft ? (added, stay) => {
            const text = (draft.text ? draft.text + '\n\n' : '') + added;
            if (stay) runtime.updateDraft({ ...draft, text });
            else void uiContext.setDraft(text);
          } : undefined}/>
      {:catch}{@render sidebarLoadError('changes')}{/await}
    {/key}
  {/if}
{/snippet}

{#snippet workspacePicker()}
  {#if agent?.locations && workspaceChoice}
    {#key [selected, workspaceChoice, selectedRow?.workspaceRevision].join('-')}
      <WorkspacePicker {agent} location={workspaceChoice} {project} copy={selected ? undefined : draft.copy} existing={!!selected}
        disabled={controlsDisabled || chatArchived} tasksRunning={!!delegations?.some(ongoing)} {passkeyMode}
        apply={(location, project, copy) => {
          // Switching workspaces replaces the button that opened the dialog.
          heading?.focus({ preventScroll: true });
          workspace.chooseWorkspace(location, project, copy);
        }} manage={() => panel = 'workspace-settings'} refresh={() => void runtime.refreshAgent()}/>
    {/key}
  {/if}
{/snippet}

<svelte:window onfocus={() => { clearNotifications(); if (!active.watch?.refreshPending()) revisit(); }}
  onstorage={event => { if (event.key === workspaceSettingsKey) checkWorkspace(); extensions.readPreferences(); }}
  onpopstate={restoreHistory} onhashchange={() => { if (linkCode()) void openLink(); }} onkeydown={workspaceKeys} onresize={() => {
  if (drawer && !narrow.current) drawer = false;
}} />
<svelte:document bind:activeElement={focusedElement} bind:visibilityState={visibility} onvisibilitychange={() => {
  if (document.hidden) void workspace.flush();
  else revisit();
}} onbeforetogglecapture={event => {
  // Chromium can return focus to the composer but leave the caret in a closing dialog.
  if (event.newState !== 'closed' || !(event.target instanceof HTMLDialogElement)) return;
  const selection = document.getSelection();
  if (selection && event.target.contains(selection.anchorNode)) selection.removeAllRanges();
}} onfocusin={({ target }) => {
  // Tab can leave an open panel for a control that it covers. A form in the panel can hold unfinished edits.
  const panel = document.querySelector<HTMLElement>(':popover-open:not(:has(form))');
  if (panel && !panel.contains(target as Node) && (target as HTMLButtonElement).popoverTargetElement !== panel) panel.hidePopover();
}} />
<svelte:head><title>{workspace.attention.length ? `(${workspace.attention.length}) ` : ''}{currentTitle === undefined ? 'Starbay Pilot · Your AI agent. Always on board.' : currentTitle + ' · Pilot'}</title></svelte:head>

{#snippet opening(failed = false)}
  {const signInReload = $derived(expired && stage === 'locked')}
  {const warn = $derived(signInReload && reattachFiles)}
  {const delay = $derived(failed ? undefined : 'launch-retry')}
  <main class="waiting">
    {#if failed}<p role="alert">Could not load sign-in.</p>{:else}<Mark /><p role="status">Opening workspace…</p>{/if}
    {#if warn}
      <p class={delay} id="reload-files">{failed ? 'Reattach local files after reloading.'
        : 'Wait to keep your files attached. You’ll need to reattach them if you reload.'}</p>
    {/if}
    {#key retryBoot}
      <button class={delay} onclick={retryBoot ?? reload} aria-describedby={warn ? 'reload-files' : undefined}>
        {signInReload ? 'Reload page' : 'Try again'}
      </button>
    {/key}
  </main>
{/snippet}

{#if stage === 'locked'}
  {#await loadAccess()}
    {@render opening()}
  {:then Access}
    <Access initial={loginOptions} {login} {unlocked} {error} {expired} {retryBoot} />
  {:catch}
    {@render opening(true)}
  {/await}
{:else if stage === 'loading'}
  {@render opening()}
{:else if stage === 'unavailable'}
  <main class="waiting"><Mark /><p>{error}</p><button onclick={() => unlocked(false)}>Retry connection</button></main>
{:else}
  <div class={['shell', { 'list-hidden': saved.listHidden }]} bind:clientWidth={shellWidth}
    style:--panel-width={panelWidth + 'px'} style:--sidebar-width={sidebarWidth + 'px'}>
    {#if !drawer && !busy && !(current ?? selectedRow)?.archived}
      <button class="skip-message" type="button" onclick={() => composer?.focus()}>Skip to message box</button>
    {/if}
    {#if drawer}<button class="scrim" aria-hidden="true" tabindex="-1" onclick={() => setDrawer(false)}></button>{/if}
    <Sidebar bind:this={sidebar} {workspace} {drawer} hidden={saved.listHidden} {shortcut} {shellWidth} documentVisible={visibility === 'visible'}
      {newChat} {choose} {openChatRoutines}
      close={() => setDrawer(false)} resize={width => { sidebarWidth = width; }}
      openPanel={name => panel = name}>
      <ExtensionSlot extensions={uiRegistry.sidebar} context={uiContext} />
    </Sidebar>
    <main class={['work', { untitled: !selected, 'new-conversation': !selected && !preview }]} inert={drawer}>
      <header data-pilot-region="header">
        {const listName = $derived(narrow.current ? 'Open navigation' : saved.listHidden ? 'Show chat list' : 'Hide chat list')}
        {const waiting = $derived((narrow.current || saved.listHidden) && elsewhere)}
        <button class="menu" title="{listName} ({control}B)" aria-label={listName} aria-controls="workspace-navigation" aria-keyshortcuts="Control+B"
          aria-expanded={narrow.current ? drawer : !saved.listHidden} bind:this={menuButton}
          aria-describedby={waiting ? 'menu-attention' : undefined} onclick={toggleList}><Icon name={narrow.current ? 'menu' : 'panelLeft'} />
          {#if waiting}<span class="menu-mark"><span id="menu-attention" class="visually-hidden">{elsewhere === 1 ? '1 chat needs' : elsewhere + ' chats need'} attention</span></span>{/if}
        </button>
        {#if title !== undefined}
          <form class="rename" onsubmit={(e) => { e.preventDefault(); void finishRename(true); }}>
            <input aria-label="Conversation title" dir="auto" maxlength="160" required bind:this={titleInput} bind:value={title} readonly={busy}/>
            <button disabled={busy || !title?.trim()}>Save</button><button type="button" disabled={busy} onclick={() => finishRename()}>Cancel</button>
          </form>
        {:else if selected}
          <div class="chat-title">
            <h1 tabindex="-1" dir="auto" bind:this={heading} title={currentTitle === undefined ? undefined : currentTitle + ' · Double-click to rename'}
              ondblclick={startRename}>{currentTitle ?? 'Opening conversation…'}</h1>
            {#if origin && parent}
              {const hash = $derived('#message-' + origin.messageId)}
              <a href={chatPath(parent.id) + hash} onclick={event => {
                if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                if (!busy && parent) void choose(parent, hash);
              }}>Branched from <bdi>{parent.title}</bdi></a>
            {/if}
          </div>
          {@render workspacePicker()}
        {/if}
        <ExtensionSlot extensions={uiRegistry.headerActions} context={uiContext} />
        <Selection context={uiContext} actions={[...uiRegistry.selectionActions, ...defaultSelectionActions]}/>
        <AppearancePicker bind:this={appearancePicker} extensions={uiRegistry.appearance} context={uiContext} />
        {#if !waitingForPanel}
          {const label = $derived(sideOpen ? 'Hide sidebar' : 'Show sidebar')}
          <button bind:this={panelButton} title="{label} ({control}E)" aria-label={label} aria-keyshortcuts="Control+E Control+. Meta+." aria-expanded={sideOpen} aria-controls="side-panel"
            aria-haspopup="dialog" onclick={togglePanel}><Icon name="panel"/></button>
        {/if}
      </header>
      {#key active}
        <ConversationThread bind:this={thread} {workspace} viewing={taskTarget?.child} showActivity={target => showPanel('/tasks', false, target)} branch={async message => {
          if (await workspace.branch(message)) { await tick(); focusChat(active.archived); }
        }} onScreen={visibility === 'visible' && (!sidePanel || desktop.current) && !drawer && !panel && !showLogin && !showTelegram} onmissing={() => heading?.focus({ preventScroll: true })}>
          <div data-pilot-region="welcome" class="welcome" tabindex="-1" bind:this={heading}>
            <h1 data-pilot-region="welcome-title" class="welcome-title"><Mark size={38} />New conversation</h1>
            <ExtensionSlot extensions={uiRegistry.newConversation} context={uiContext} />
          </div>
        </ConversationThread>
      {/key}
      <Composer bind:this={composer} {workspace} {actions} {workspacePicker} {openProvider} {openTelegram} {mcpEnabled}
        scrollToLatest={() => thread?.scrollToLatest()} openPlan={() => showPanel('/tasks')}
        openChanges={changesUrl ? () => { changesView = 'reply'; void showPanel('/changes'); } : undefined} openPanel={name => name === 'session' ? openDetails('/info') : panel = name}>
        <ExtensionSlot extensions={uiRegistry.composerActions} context={uiContext} />
      </Composer>
    </main>
    <p class="visually-hidden" role="status">{approvalNotice}</p>
    {#if sideOpen && sideView}
      <SidePanel bind:this={sidePanel} {views} active={sideView} chatKey={active} context={uiContext} back={() => showPanel(null, true)}
        modal={!desktop.current} notice={panelNotice} {returnToChat}
        panel={{ width: saved.width, save: rememberPanel }} resize={width => panelWidth = width}/>
    {/if}
  </div>
  {#if panel === 'settings' || panel === 'workspace-settings' || panel === 'mcp' || panel === 'mcp-add'}
    {#await loadSettings() then Settings}
      <Settings initialSection={panel === 'workspace-settings' ? 'Workspace' : panel === 'settings' ? 'Account' : 'MCP'} addMcp={panel === 'mcp-add'}
        {extensions} unsavedDrafts={drafts.unsaved.size > 0}
        {reattachFiles}
        {workspaceChanged} {runtime} busy={busy || workspace.sending} {passkeyMode}
        {logout} {openProvider} {openTelegram} {renameAssistant} close={dismissPanel}/>
    {:catch}{@render dialogLoadError()}{/await}
  {:else if panel === 'switcher'}
    <CommandSwitcher bind:this={switcher} items={switcherItems(actions, busy ? [] : workspace.rows, selected, choose)} {searchMessages}
      searchExtensions={query => extensions.search(query, uiContext)} {shortcut} select={launch} close={dismissPanel}/>
  {:else if panel === 'all-routines' || ((panel === 'routines' || panel === 'schedule') && selected)}
    {#key panel}
      {#await loadRoutines() then Routines}
        <Routines id={panel === 'all-routines' ? '' : selected} title={selectedRow?.title ?? ''} archived={!!selectedRow?.archived}
          initialRoutine={managedRoutine} responseId={current?.responseId} {model} {activeModel} offline={runtime.offline} documentVisible={visibility === 'visible'}
          workspace={runtime.managed ? { revision: selectedRow?.workspaceRevision ?? 0, name: workspaceLabel(workspaceChoice ?? 'none', project) } : undefined}
          manageChat={group => openChatRoutines({ id: group.conversationId, archived: group.archived })}
          openChat={openRoutineRun}
          draft={panel === 'schedule' ? draft : undefined} serviceChecks={!!agent?.routineServiceChecks} {drafts}
          close={dismissPanel}/>
      {:catch}{@render dialogLoadError()}{/await}
    {/key}
  {/if}
  <AssistantName bind:this={nameEditor} {runtime}/>
  {#if showLogin}
    {#await loadChatGPTLogin() then ChatGPTLogin}
      <ChatGPTLogin initial={provider} updated={next => runtime.refreshCatalog(next)} close={() => showLogin = false}/>
    {:catch}{@render dialogLoadError(() => showLogin = false)}{/await}
  {/if}
  {#if showTelegram}
    {#await loadTelegramSetup() then TelegramSetup}
      <TelegramSetup {runtime} {passkeyMode} close={() => showTelegram = false}/>
    {:catch}{@render dialogLoadError(() => showTelegram = false)}{/await}
  {/if}
{/if}
