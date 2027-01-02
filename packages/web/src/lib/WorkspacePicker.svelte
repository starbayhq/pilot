<script lang="ts">
  import { tick } from 'svelte';
  import { developmentProjectName, workspaceName, type AgentInfo, type ProjectFolder, type WorkspaceChoice } from '@starbayhq/pilot-core/contracts';
  import { defaultProject, dockerShellHint, localShellHint } from './workspace-choice';
  import FolderBrowser from './FolderBrowser.svelte';
  import Icon from './Icon.svelte';

  let { agent, location, project, copy, existing, disabled, tasksRunning, passkeyMode, apply, manage, refresh }: {
    agent: AgentInfo;
    location: WorkspaceChoice;
    project?: string;
    /** The new chat works in a separate copy of the project. */
    copy?: true;
    existing: boolean;
    disabled: boolean;
    tasksRunning: boolean;
    passkeyMode: boolean;
    apply: (location: WorkspaceChoice, project?: string, copy?: true) => void;
    manage: () => void;
    refresh: () => void;
  } = $props();

  const descriptions = {
    local: localShellHint,
    ssh: 'Commands run under the configured account on the SSH machine.',
    docker: dockerShellHint,
    none: 'Turns off project tools for this chat. Separately enabled host tools remain available.'
  };
  const id = $props.id();
  let dialog: HTMLDialogElement;
  let visible = $state(false);
  let destination = $state<WorkspaceChoice>('none');
  let name = $state<string>();
  let separate = $state(false);
  let browsing = $state(false);
  let added = $state.raw<ProjectFolder>();
  let use = $state<HTMLButtonElement>();
  let browseButton = $state<HTMLButtonElement>();
  let current = $derived(workspaceName(location, project) + (copy ? ' · separate copy' : ''));
  let access = $derived(agent.locations?.find(item => item.id === destination));
  let choices = $derived([...(agent.locations ?? []), { id: 'none' as const, unavailable: false }]);
  // The project list can still be on its way after a folder opens.
  let folder = $derived(destination !== 'local' ? undefined : access?.folders?.find(item => item.name === name) ?? (added?.name === name ? added : undefined));
  let canCopy = $derived(!existing && !!folder && !folder.copy);
  let changed = $derived(location !== destination);
  let invalid = $derived(destination !== 'none' && (!access || access.unavailable ||
    (access.canCreateProjects ? !developmentProjectName.test(name ?? '') : access.projects && !access.projects.includes(name ?? ''))));
  let blocked = $derived(disabled || tasksRunning || !!invalid || (!changed && (existing || (name === project && (canCopy && separate) === !!copy))));

  function choose(next: WorkspaceChoice) {
    destination = next;
    name = next === location ? project : defaultProject(agent, next);
  }
  async function open() {
    choose(location);
    separate = !!copy;
    browsing = false;
    added = undefined;
    visible = true;
    await tick();
    if (!dialog?.isConnected) return;
    dialog.showModal();
    refresh();
  }
  async function closeBrowser(opened?: ProjectFolder) {
    if (opened) {
      added = opened;
      name = opened.name;
      refresh();
    }
    browsing = false;
    await tick();
    (opened && !blocked ? use : browseButton)?.focus();
  }
  function confirm() {
    if (blocked) return;
    dialog.close();
    apply(destination, name, canCopy && separate || undefined);
  }
</script>

<button type="button" class={['workspace-chip', { existing, empty: location === 'none', open: visible }]} aria-haspopup="dialog" aria-label={'Workspace, ' + current}
  title={current} {disabled} onclick={open}>
  {#if existing || location === 'none'}<Icon name="folder"/>{/if}
  <span>
    {#if existing && project && (location === 'local' || location === 'ssh')}
      {#if location === 'ssh'}<span class="short-location">{'SSH · '}</span>{/if}<span class="full-location">{workspaceName(location) + ' · '}</span>{project}
    {:else}
      {current}
    {/if}
  </span>
  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="m3 4.5 3 3 3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>
</button>

<dialog class="workspace-dialog" closedby="any" bind:this={dialog} aria-labelledby={id} onclose={() => visible = false}>
  {#if visible}
    <header>
      <h2 id={id}>{browsing ? 'Open folder' : 'Workspace'}</h2>
      <button type="button" class="close" aria-label="Close workspace" onclick={() => dialog.close()}><Icon name="close"/></button>
    </header>
    {#if browsing}
      <FolderBrowser {passkeyMode} opened={closeBrowser} cancel={() => closeBrowser()}/>
    {:else}
      <p>Current · {current}</p>
      <div class="choices">
        {#each choices as item (item.id)}
          <label class={{ chosen: destination === item.id }}>
            <input type="radio" name={id} value={item.id} checked={destination === item.id} disabled={item.unavailable || tasksRunning}
              onchange={() => choose(item.id)} aria-label={workspaceName(item.id)} aria-describedby={id + item.id}/>
            <span>{workspaceName(item.id)}
              <small id={id + item.id}>{item.unavailable ? 'Unavailable. Check workspace settings.' : descriptions[item.id]}</small>
            </span>
          </label>
        {/each}
      </div>
      {#if access?.projects && (!existing || changed)}
        <label class="project-field">
          Project
          {#if access.canCreateProjects}
            <input form="workspace-project-form" list={id + '-projects'} maxlength="64" spellcheck="false" bind:value={name}
              aria-invalid={!!invalid} onkeydown={event => { if (event.key === 'Enter' && !event.isComposing) event.preventDefault(); }}/>
            <datalist id={id + '-projects'}>{#each access.projects as option}<option value={option}></option>{/each}</datalist>
          {:else}
            <span class="select-wrap"><select bind:value={name}>{#each access.projects as option}<option>{option}</option>{/each}</select></span>
          {/if}
        </label>
        {#if access.canCreateProjects}
          <p>{invalid ? 'Use A–Z, a–z, 0–9, spaces, hyphens or underscores. Start with a letter or digit and end without a space.' :
            folder?.copy ? `Pilot works in this separate copy of ${folder.copy.source}.` :
            folder ? separate ? 'The copy starts from the last commit. Your files stay as they are until you move the changes over.' : 'Pilot works on the original files in this folder.' : 'Select an existing project or enter a new name to create one.'}</p>
          {#if folder}<p><code>{folder.directory}</code></p>{/if}
          {#if canCopy}<label class="separate"><input type="checkbox" bind:checked={separate}/>Work in a separate copy</label>
            {#if separate}<p>{#if folder?.setup}Pilot runs <code>{folder.setup}</code> in it.{:else}It lacks files that Git ignores, such as installed packages. To add them each time, set a command in Settings → Workspace.{/if}</p>{/if}
          {/if}
        {/if}
        {#if access.folders}
          <button type="button" class="browse" bind:this={browseButton} disabled={tasksRunning} onclick={() => browsing = true}><Icon name="folder"/>Open folder…</button>
        {/if}
      {/if}
      {#if existing && !changed && access?.projects}
        <p>This chat keeps its project. Start a new chat for another one here.</p>
      {/if}
      {#if tasksRunning}
        <p role="status">Finish or cancel delegated tasks before switching workspaces.</p>
      {:else if existing && changed}
        <p class="notice" role="status">Switch to {workspaceName(destination, name)}? Chat history stays here. Files and routines stay in their original workspace. Edits and commands will require approval.</p>
      {/if}
      <footer>
        <button type="button" class="manage" onclick={() => { dialog.close(); manage(); }}>Manage workspaces</button>
        <div>
          <button type="button" onclick={() => dialog.close()}>Cancel</button>
          <button type="button" class="primary" bind:this={use} disabled={blocked} onclick={confirm}>{existing ? 'Switch workspace' : 'Use workspace'}</button>
        </div>
      </footer>
    {/if}
  {/if}
</dialog>

<style>
  .workspace-chip {
    display:inline-flex; align-items:center; min-width:0; gap:5px; height:var(--composer-control);
    padding:0 .45rem; border:0; background:transparent; color:var(--muted); font:500 .8rem/1.2 var(--pilot-font);
  }
  .workspace-chip.existing { max-width:32%; height:var(--header-control); font-size:.75rem; }
  .short-location { display:none; }
  .workspace-chip > span { max-width:32ch; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .workspace-chip:hover:enabled { color:var(--pilot-foreground); }
  .workspace-chip.open { background:var(--tint); color:var(--accent-text); }
  .workspace-chip.open > svg { transform:rotate(180deg); }
  .workspace-chip :global(svg) { flex:none; }
  @container (width > 32rem) {
    .workspace-chip:not(.existing) > :global(svg:first-child) { display:none; }
  }
  @container (max-width:52rem) {
    .full-location { display:none; }
    .short-location { display:inline; }
  }
  @container (max-width:32rem) {
    .workspace-chip.existing { padding-inline:.25rem; gap:4px; }
    .workspace-chip.existing:not(.empty) > :global(svg:first-child) { display:none; }
    .workspace-chip.empty { flex:none; aspect-ratio:1; justify-content:center; }
    .workspace-chip.empty > :is(span,svg:last-child) { display:none; }
  }
  dialog { padding:1.1rem 1.1rem max(1.1rem, var(--dialog-bottom, 0px)); overflow-wrap:anywhere; font-size:.84rem; }
  header,footer,footer div { display:flex; gap:.5rem; align-items:center; }
  header { justify-content:space-between; }
  h2 { font-size:1rem; }
  .close { display:grid; place-items:center; width:max(2rem,var(--composer-control)); aspect-ratio:1; padding:0; }
  p, small { display:block; font-size:.78rem; line-height:1.45; color:var(--muted); margin:.2rem 0 0; font-weight:400; }
  .choices { display:grid; gap:.4rem; margin:1rem 0; }
  .choices label { display:flex; align-items:baseline; gap:.65rem; border:1px solid var(--line); border-radius:var(--radius-sm); padding:.65rem; cursor:pointer; font-weight:600; }
  .choices label:has(:disabled) { color:var(--muted); cursor:default; }
  .choices input { accent-color:var(--pilot-accent); }
  .choices .chosen { border-color:var(--pilot-accent); background:var(--tint); }
  .project-field { display:grid; gap:.25rem; font-weight:600; }
  .project-field input, select { width:100%; min-height:var(--composer-control); padding:.5rem; color:inherit; background:var(--pilot-background); border:1px solid var(--control-border); border-radius:var(--radius-sm); font-size:1rem; }
  .separate { display:flex; align-items:center; gap:.5rem; min-height:var(--composer-control); cursor:pointer; }
  .separate input { margin:0; accent-color:var(--pilot-accent); }
  .browse { display:inline-flex; align-items:center; gap:.4rem; margin-top:.6rem; font-size:.8rem; }
  .notice { margin-top:.8rem; color:var(--pilot-foreground); }
  footer { margin-top:1rem; }
  footer,footer div { flex-wrap:wrap; justify-content:flex-end; }
  footer button { font-size:.8rem; min-height:max(2.25rem,var(--composer-control)); }
  .manage { margin-right:auto; border:0; padding-inline:0; background:transparent; color:var(--accent-text); }
</style>
