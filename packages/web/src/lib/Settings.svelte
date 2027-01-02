<script lang="ts">
  import { getAbortSignal, onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { version } from '../../../../package.json';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import { api, getUnauthorizedHandler } from './api';
  import { confirmDiscard, escapeDialog } from './lazy-dialog';
  import { extensionDetails } from './load-ui-extensions';
  import { notifications, toggleNotifications } from './notifications.svelte';
  import Icon from './Icon.svelte';
  import DeveloperWorkspace from './DeveloperWorkspace.svelte';
  import Passkeys from './Passkeys.svelte';
  import SignInLink from './SignInLink.svelte';
  import Updates from './Updates.svelte';
  import type { createExtensions } from './workspace-extensions.svelte';

  const tabs = ['Account', 'Providers', 'Workspace', 'Skills', 'MCP', 'Extensions'] as const;
  type Section = typeof tabs[number];
  let { initialSection, addMcp, extensions, unsavedDrafts, reattachFiles, workspaceChanged, runtime, busy, passkeyMode, openProvider, openTelegram, renameAssistant, logout, close }: {
    initialSection: 'Account' | 'Workspace' | 'MCP';
    addMcp: boolean;
    extensions: ReturnType<typeof createExtensions>;
    unsavedDrafts: boolean;
    reattachFiles: boolean;
    workspaceChanged: () => Promise<void>;
    runtime: ChatRuntime;
    busy: boolean;
    passkeyMode: boolean;
    openProvider: () => void;
    openTelegram: () => void;
    renameAssistant: () => void;
    logout: () => Promise<void>;
    close: () => void;
  } = $props();

  let { provider, grokConnected, telegram } = $derived(runtime);
  let build = $derived(runtime.agent?.build);
  const handleUnauthorized = getUnauthorizedHandler();
  let grokAction = $state<'connect' | 'manage'>();
  const subscriptions = $derived([
    ...(provider.enabled ? [{ name: 'ChatGPT', connected: provider.connected, open: openProvider,
      action: provider.connected ? 'Manage connection' : 'Connect ChatGPT' }] : []),
    { name: 'Grok', connected: grokConnected, open: () => grokAction = grokConnected ? 'manage' : 'connect',
      action: grokConnected ? 'Manage Grok' : 'Connect Grok' }
  ]);
  let dialog: HTMLDialogElement;
  const compact = new MediaQuery('(max-width: 760px)');
  // Without the server's list, keep the tab. It can hold unsaved text.
  const optional: Partial<Record<Section, string>> = { Skills: 'pilot.skills', MCP: 'pilot.mcp' };
  let sections = $derived(tabs.filter(tab => !optional[tab] || (extensions.host?.includes(optional[tab]) ?? true)));
  let active: Section = $derived(initialSection);
  $effect(() => { if (!sections.includes(active)) active = 'Account'; });
  let visited = $state<Partial<Record<Section, true>>>({});
  let workspaceDirty = $state(false);
  let mcpDirty = $state(false);
  let providerDirty = $state(false);
  let savingProvider = $state(false);
  let dirty = $derived(workspaceDirty || mcpDirty || providerDirty);
  let applying = false;
  let signingOut = $state(false);
  let removing = $state(false);
  let updating = $state(false);
  let locked = $derived(signingOut || removing || savingProvider || updating);
  let signOutError = $state('');
  let extensionError = $state('');
  let { savedDisabled, needsReload } = $derived(extensions);

  function select(section: Section) {
    // Leaving Providers destroys its form so a secret never waits in a hidden tab.
    if (active === 'Providers' && active !== section) {
      if (!confirmDiscard(providerDirty)) {
        dialog.querySelector<HTMLButtonElement>('#settings-tab-Providers')?.focus();
        return;
      }
      providerDirty = false;
    }
    active = section;
    visited[section] = true;
    dialog.querySelector<HTMLButtonElement>('#settings-tab-' + section)?.focus();
    if (section === 'Account' || section === 'Providers') void runtime.refreshCatalog().catch(handleUnauthorized);
  }

  function navigate(event: KeyboardEvent, index: number) {
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = sections.length - 1;
    else if (event.key === (compact.current ? 'ArrowRight' : 'ArrowDown')) index++;
    else if (event.key === (compact.current ? 'ArrowLeft' : 'ArrowUp')) index--;
    else return;
    event.preventDefault();
    select(sections[(index + sections.length) % sections.length]);
  }

  onMount(() => {
    extensions.ensureHost();
    dialog.showModal();
    select(active);
    // The row works without the status, and its dialog reports an error.
    void runtime.refreshTelegram().catch(() => {});
    api<typeof autoStart>('login-start').then(state => { autoStart = state; }, () => {});
    return () => { if (visited.MCP) void extensions.refresh(); };
  });

  $effect(() => {
    if (!dirty && !removing && !savingProvider) return;
    const signal = getAbortSignal();
    // Reload to apply has its own confirmation. A different unsaved draft can still cancel the reload.
    window.addEventListener('beforeunload', event => {
      if (!applying) event.preventDefault();
      applying = false;
    }, { signal });
    // Back and Forward between chats close Settings without unloading the page.
    window.navigation?.addEventListener('navigate', event => {
      if (event.navigationType === 'traverse' && event.destination.sameDocument && event.cancelable && (removing || savingProvider || !confirmDiscard(true))) event.preventDefault();
    }, { signal });
  });

  function reload() {
    if (!confirmDiscard(dirty)) return;
    applying = dirty;
    window.location.reload();
  }

  function toggleExtension(id: string, input: HTMLInputElement) {
    try {
      extensions.toggle(id, input.checked);
      extensionError = '';
    } catch {
      input.checked = !savedDisabled.has(id);
      extensionError = 'Could not save extension settings in this browser.';
    }
  }

  /** Whether Pilot starts when its owner logs in. Empty where this page cannot change it. */
  let autoStart = $state<{ on?: boolean; background?: boolean }>({});
  let autoStartError = $state('');
  async function toggleAutoStart() {
    autoStartError = '';
    try { autoStart = await api('login-start', 'PUT', { on: !autoStart.on }); }
    catch (e) { if (!handleUnauthorized(e)) autoStartError = e instanceof Error ? e.message : 'Could not change this.'; }
  }

  async function signOut() {
    signingOut = true;
    signOutError = '';
    try { await logout(); }
    catch (e) { signOutError = e instanceof Error ? e.message : 'Could not sign out.'; }
    finally { signingOut = false; }
  }
</script>

<dialog class="workspace-dialog settings" closedby={locked ? 'none' : 'any'} bind:this={dialog} aria-labelledby="settings-title" onclose={close}
  onkeydown={event => escapeDialog(event, dirty && !locked)}
  oncancel={event => { if (locked || !confirmDiscard(dirty)) event.preventDefault(); }}>
  <header>
    <h2 id="settings-title">Settings</h2>
    <button class="dialog-close" aria-label="Close settings" disabled={locked}
      onclick={() => { if (confirmDiscard(dirty)) dialog.close(); }}><Icon name="close" /></button>
  </header>
  <fieldset class="layout" disabled={locked}>
    <div role="tablist" aria-label="Settings sections" aria-orientation={compact.current ? 'horizontal' : 'vertical'}>
      {#each sections as section, index (section)}
        <button type="button" role="tab" id={'settings-tab-' + section} aria-controls={'settings-panel-' + section}
          aria-selected={active === section} tabindex={active === section ? 0 : -1}
          onclick={() => select(section)} onkeydown={event => navigate(event, index)}>{section}</button>
      {/each}
    </div>
    {#each sections as section (section)}
      <div role="tabpanel" id={'settings-panel-' + section} aria-labelledby={'settings-tab-' + section} hidden={active !== section}>
        {#if section === 'Account'}
          <div class="setting-row">
            <div><h3>Assistant name</h3><span dir="auto">{runtime.agent?.assistantName || 'Pilot'}</span></div>
            <button aria-haspopup="dialog" onclick={renameAssistant}>Rename your assistant</button>
          </div>
          {#each subscriptions as item}
            <div class="setting-row">
              <div><h3>{item.name} connection</h3><span>{item.connected ? 'Connected' : 'Not connected'}</span></div>
              <button aria-haspopup="dialog" onclick={item.open}>{item.action}</button>
            </div>
          {/each}
          <div class="setting-row">
            <div><h3>Telegram</h3><span>{telegram?.problem ? 'Needs attention' : telegram?.account ? 'Connected to ' + telegram.account
              : telegram?.connected ? 'Connected' : 'Get a message when a task that you left has ended or needs you'}</span></div>
            <button aria-haspopup="dialog" onclick={openTelegram}>{telegram?.connected ? 'Manage Telegram' : 'Set up Telegram'}</button>
          </div>
          {#if notifications.state}
            <div class="setting-row">
              <div><h3>Notifications</h3><span>{notifications.state === 'on' ? 'On in this browser, while Pilot is open in a tab'
                : notifications.state === 'blocked' ? 'Blocked in your browser’s settings for this address' : 'Get one when a chat has a new reply or needs you'}</span></div>
              {#if notifications.state !== 'blocked'}<button onclick={toggleNotifications}>{notifications.state === 'on' ? 'Turn off' : 'Turn on'} notifications</button>{/if}
            </div>
          {/if}
          {#if passkeyMode}<Passkeys />{/if}
          <div class="setting-row session">
            <h3>Workspace session</h3>
            <button disabled={busy} onclick={signOut}><Icon name="exit" /> {signingOut ? 'Signing out…' : 'Sign out'}</button>
            {#if !passkeyMode}<SignInLink/>{/if}
          </div>
          {#if signOutError}<p class="error" role="alert">{signOutError}</p>{/if}
          {#if autoStart.on !== undefined}
            <div class="setting-row">
              <div><h3>Automatic start</h3><span>{autoStart.on
                ? autoStart.background ? 'Pilot starts when you log in to its computer' : 'Pilot starts by itself from your next login on. Until then, leave its terminal open.'
                : autoStart.background ? 'Pilot runs until you log out of its computer, and does not start again by itself' : 'Pilot stops when you close its terminal. Turn this on to run it in the background from your next login on.'}</span>
                {#if autoStartError}<p class="error" role="alert">{autoStartError}</p>{/if}</div>
              <button onclick={toggleAutoStart}>Turn {autoStart.on ? 'off' : 'on'} automatic start</button>
            </div>
          {/if}
          <section class="setting-row about" aria-labelledby="settings-about">
            <h3 id="settings-about">About</h3>
            <div class="about-links">
              <div>
                <span>Pilot v{build?.version ?? version}</span>
                {#if build?.commit}
                  {const short = $derived(build.commit.slice(0, 8))}
                  <a href={'https://github.com/starbayhq/pilot/commit/' + build.commit} target="_blank" rel="noopener noreferrer"
                    aria-label={'View commit ' + short + ' on GitHub'} aria-describedby="settings-new-tab" title={build.commit}><code>{short}</code></a>
                {/if}
              </div>
              <div>
                <a href="https://pilot.starbayhq.com/" target="_blank" rel="noopener noreferrer" aria-describedby="settings-new-tab">Website</a>
                <span aria-hidden="true">·</span>
                <a href="https://github.com/starbayhq/pilot" target="_blank" rel="noopener noreferrer" aria-describedby="settings-new-tab">Source code</a>
              </div>
            </div>
            <Updates current={build?.version ?? version} bind:updating {reload}/>
            <p hidden id="settings-new-tab">Opens in a new tab</p>
          </section>
        {:else if section === 'Providers' && active === section}
          {#await import('./ModelProviders.svelte') then { default: ModelProviders }}
            <ModelProviders {subscriptions} {runtime} {passkeyMode} bind:dirty={providerDirty} bind:saving={savingProvider}/>
          {:catch}<p role="alert" class="error">Could not load providers. Reload the page to try again.</p>{/await}
        {:else if section === 'Extensions'}
          {#if visited.Extensions}
            {#await import('./Addons.svelte') then { default: Addons }}<Addons {extensions} {passkeyMode}/>
            {:catch}<p role="alert" class="error">Could not load add-ons. Reload the page to try again.</p>{/await}
          {/if}
          <section class="extensions" aria-labelledby="extensions-title">
            <div class="extension-heading">
              <h3 id="extensions-title">Browser extensions</h3>
              <span>{extensions.installed.length - savedDisabled.size} of {extensions.installed.length} enabled</span>
            </div>
            <p class="trust"><strong>Only enable extensions you trust.</strong> They can read your chats, send messages and change settings. Disabling them won’t undo those changes.</p>
            {#each extensions.installed as id (id)}
              {const details = $derived(extensionDetails(id))}
              <label title={id}>
                <input type="checkbox" checked={!savedDisabled.has(id)}
                  aria-labelledby={'extension-name-' + id} aria-describedby={'extension-description-' + id}
                  onchange={event => toggleExtension(id, event.currentTarget)} />
                <span>
                  <strong id={'extension-name-' + id} class={{ identifier: details.name === id }}>{details.name}</strong>
                  <span id={'extension-description-' + id}>{details.description}</span>
                </span>
              </label>
            {/each}
            <p>Changes apply in this browser. Reload when prompted.</p>
            {#if needsReload}
              {#if unsavedDrafts}<p>This browser could not save all your drafts for reload.</p>{/if}
              {#if reattachFiles}<p>Reattach local files after reloading.</p>{/if}
              <button type="button" disabled={busy} onclick={reload}>Reload to apply</button>
            {/if}
            {#if extensions.registry.errors.length}
              <details><summary>Browser extension errors ({extensions.registry.errors.length})</summary>
                <ul>{#each extensions.registry.errors as message}<li>{message}</li>{/each}</ul>
              </details>
            {/if}
            {#if extensionError}<p class="error" role="alert">{extensionError}</p>{/if}
          </section>
        {:else if section === 'Workspace' && visited.Workspace}
          <DeveloperWorkspace {passkeyMode} changed={workspaceChanged} bind:dirty={workspaceDirty}/>
        {:else if section === 'Skills' && visited.Skills}
          {#await import('./Skills.svelte') then { default: Skills }}
            <Skills/>
          {:catch}<p role="alert" class="error">Could not load Skills. Reload the page to try again.</p>{/await}
        {:else if section === 'MCP' && visited.MCP}
          {#await import('./McpServers.svelte') then { default: McpServers }}
            <McpServers adding={addMcp} forms={extensions.mcpForms} {passkeyMode} bind:dirty={mcpDirty} bind:removing/>
          {:catch}<p role="alert" class="error">Could not load MCP servers. Reload the page to try again.</p>{/await}
        {/if}
      </div>
    {/each}
  </fieldset>
</dialog>

{#if grokAction}
  {#await import('./GrokLogin.svelte') then { default: GrokLogin }}
    <GrokLogin connect={grokAction === 'connect'} {runtime} close={() => grokAction = undefined}/>
  {:catch}
    <dialog class="workspace-dialog" aria-label="Loading failed" {@attach el => el.showModal()} onclose={() => grokAction = undefined}>
      <p role="alert">Could not load Grok sign-in. Reload the page to try again.</p>
      <form method="dialog"><button>Close</button></form>
    </dialog>
  {/await}
{/if}

<style>
  .settings { width:min(48rem,calc(100% - 2rem)); padding:0; overflow:hidden; }
  .settings[open] { display:flex; flex-direction:column; height:min(32rem,85dvh); }
  header,.setting-row { display:flex; align-items:center; justify-content:space-between; gap:.85rem; }
  header { padding:.7rem 1rem .7rem 1.2rem; border-bottom:1px solid var(--line); }
  h2 { font-size:1rem; font-weight:650; }
  .layout { display:grid; grid-template-columns:9.5rem minmax(0,1fr); flex:1; min-height:0; min-inline-size:0; margin:0; padding:0; border:0; }
  [role="tablist"] { display:flex; flex-direction:column; gap:.2rem; padding:.65rem .5rem; background:var(--sidebar); border-inline-end:1px solid var(--line); }
  [role="tab"] { text-align:start; border:0; border-inline-start:2px solid transparent; background:transparent; color:var(--muted); font-size:.85rem; }
  [role="tab"][aria-selected="true"] { background:var(--tint); color:var(--pilot-foreground); border-color:var(--pilot-accent); font-weight:600; }
  [role="tab"]:focus-visible { outline-offset:-2px; }
  [role="tabpanel"] { min-width:0; overflow:auto; overscroll-behavior:contain; padding:1.2rem 1.4rem; }
  .setting-row { flex-wrap:wrap; overflow-wrap:anywhere; }
  .setting-row:not(:first-child) { border-top:1px solid var(--line); padding-top:var(--row-gap,1rem); }
  .setting-row:not(:last-child) { padding-bottom:var(--row-gap,1rem); }
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  .session h3 { margin-right:auto; }
  .setting-row > div > span { display:block; margin-top:.2rem; color:var(--muted); font-size:.78rem; }
  .setting-row button { display:flex; align-items:center; gap:.4rem; font-size:.8rem; }
  .about { display:block; container-type:inline-size; }
  .about-links,.about-links div { display:flex; flex-wrap:wrap; align-items:center; gap:0 .5rem; }
  .about-links { margin-top:.2rem; color:var(--muted); font-size:.84rem; }
  .about-links div + div::before { content:'·'; }
  .about-links a { display:inline-flex; align-items:center; min-height:1.6rem; color:var(--accent-text); text-underline-offset:.22em; }
  .about-links a:hover { color:var(--pilot-foreground); }
  .extension-heading { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:.2rem .5rem; }
  .extensions p,.extensions span { color:var(--muted); font-size:.78rem; line-height:1.45; text-wrap:pretty; }
  .extensions p { margin:.65rem 0 0; }
  .extensions .trust { margin:.4rem 0 .9rem; }
  .extensions strong { color:var(--pilot-foreground); font-weight:600; }
  .extensions label { display:flex; align-items:center; gap:.8rem; padding:.45rem .85rem; margin-top:.5rem;
    border:1px solid color-mix(in srgb,var(--pilot-foreground) 24%,transparent); border-radius:var(--radius); cursor:pointer; overflow-wrap:anywhere; }
  .extensions label:hover { background:var(--tint); border-color:var(--control-border); }
  .extensions label strong { display:block; margin-bottom:.15rem; font-size:.88rem; }
  .identifier::first-letter { text-transform:uppercase; }
  .extensions input { flex:none; width:1rem; height:1rem; margin:0; accent-color:var(--pilot-accent); }
  .extensions button { margin-top:.4rem; font-size:.8rem; }
  .extensions .error { color:var(--danger); }
  @media (max-width:760px) {
    .setting-row { --row-gap:.5rem; }
    .settings { width:100%; }
    .settings[open] { height:min(38rem,calc(100dvh - 2.5rem)); }
    .about-links { font-size:.8rem; }
    .about-links a { min-height:44px; }
    .layout { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr); }
    [role="tablist"] { flex-flow:row wrap; gap:0; padding:0 .5rem; border:0; border-bottom:1px solid var(--line); }
    [role="tab"] { flex:1; min-height:44px; text-align:center; padding:.5rem .2rem; border:0; border-bottom:2px solid transparent; }
    [role="tabpanel"] { padding:1rem 1.1rem calc(1rem + var(--dialog-bottom,0px)); }
  }
  @media (max-width:490px) {
    [role="tablist"] { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); }
    [role="tablist"]:has(> :nth-child(4):last-child) { grid-template-columns:repeat(2,minmax(0,1fr)); }
  }
  @container (max-width:19.5rem) {
    .about-links { align-items:start; flex-direction:column; }
    .about-links div + div::before { content:none; }
  }
  @media (max-width:375px) { .extensions label { gap:.6rem; padding-inline:.6rem; } }
</style>
