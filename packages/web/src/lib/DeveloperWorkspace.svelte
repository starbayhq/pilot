<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { sameWorkspaceSelection, workspaceLocationLabels, type ProjectFolder, type WorkspaceLocation, type WorkspaceSettings } from '@starbayhq/pilot-core/contracts';
  import { api, ApiError, getUnauthorizedHandler } from './api';
  import CopySetup from './CopySetup.svelte';
  import { confirmPasskey, passkeyError } from './passkey';
  import { dockerShellHint, workspaceSettingsKey } from './workspace-choice';

  let { changed, passkeyMode, dirty = $bindable(false) }: { changed: () => Promise<void>; passkeyMode: boolean; dirty?: boolean } = $props();
  const handleUnauthorized = getUnauthorizedHandler();

  let saved = $state.raw<WorkspaceSettings>();
  let enabled = $derived(saved?.enabled ?? []);
  let defaultLocation = $derived(saved?.defaultLocation ?? null);
  let defaultYolo = $derived(saved?.defaultYolo ?? false);
  // Kept apart from the form, so that removing a folder leaves unsaved choices alone.
  let folders = $derived(saved?.folders ?? []);
  let busy = $state(false);
  let heading: HTMLHeadingElement;
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let changedYolo = $derived(defaultYolo !== (saved?.defaultYolo ?? false));
  $effect(() => { dirty = !!saved && (changedYolo || !sameWorkspaceSelection(saved, { enabled, defaultLocation })); });
  let retry = $derived(saved?.locations.some(item => enabled.includes(item.id) && item.error));
  let sshSetup = $derived(saved?.locations.find(item =>
    item.id === 'ssh' && item.setup && !item.host && !item.error && !saved?.enabled.includes(item.id)));
  let locations = $derived(saved?.locations.filter(item => item !== sshSetup) ?? []);

  function report(problem: unknown) {
    if (handleUnauthorized(problem)) return;
    if (problem instanceof ApiError && problem.status === 404) {
      saved = undefined;
      feedback = { role: 'alert', text: 'Workspace settings are unavailable on this server. Update or restart the Pilot server for this address, then retry.' };
    }
    else feedback = { role: 'alert', text: problem instanceof Error ? problem.message : 'Could not load workspace settings.' };
  }
  function toggle(id: WorkspaceLocation, allowed: boolean) {
    enabled = allowed ? [...enabled, id] : enabled.filter(item => item !== id);
    if (!defaultLocation || !enabled.includes(defaultLocation)) defaultLocation = enabled[0] ?? null;
    feedback = undefined;
  }
  async function confirmed() {
    return !passkeyMode || await confirmPasskey({ workspace: true }, () => !!heading?.isConnected).catch(error => {
      if (!handleUnauthorized(error)) feedback = { role: 'alert', text: passkeyError(error) };
    }) && !!heading?.isConnected;
  }
  async function sync(method: 'GET' | 'PUT' = 'GET') {
    if (busy) return;
    const trigger = document.activeElement;
    busy = true;
    feedback = undefined;
    const changes = method === 'PUT' && saved
      ? { revision: saved.revision, enabled, defaultLocation, ...(changedYolo && { defaultYolo }) }
      : undefined;
    try {
      if (changes?.enabled.includes('local') && !saved?.enabled.includes('local') && !await confirmed()) return;
      saved = await api<WorkspaceSettings>('settings/workspace', method, changes);
      if (changes) {
        await changed();
        feedback = { role: 'status', text: 'Workspace settings saved.' };
      }
    } catch (problem) {
      if (changes && saved && problem instanceof ApiError) {
        enabled = saved.enabled;
        defaultLocation = saved.defaultLocation;
        defaultYolo = saved.defaultYolo ?? false;
        if (problem.status === 409) {
          try { saved = await api<WorkspaceSettings>('settings/workspace'); await changed(); }
          catch (refreshError) { report(refreshError); return; }
        }
      }
      report(problem);
    } finally {
      busy = false;
      await tick();
      // Saving disables the button that held focus.
      if (changes && heading?.isConnected && [document.body, trigger].includes(document.activeElement)) {
        (trigger?.matches(':enabled') ? trigger as HTMLElement : heading).focus();
      }
    }
  }
  async function removeFolder({ name, copy }: ProjectFolder) {
    if (busy || (copy && !window.confirm(`Delete ${name}?\n\nIt is a separate copy of “${copy.source}”. Changes that you didn’t move or commit are lost. ` +
      `Commits stay on the branch ${copy.branch}. Chats in it lose project access.`))) return;
    busy = true;
    feedback = undefined;
    try {
      folders = (await api<WorkspaceSettings>('settings/workspace/folders/' + encodeURIComponent(name), 'DELETE')).folders ?? [];
      feedback = { role: 'status', text: copy ? `Deleted ${name}.` : `Removed ${name} from Pilot. Its files are still on your disk.` };
      await changed();
    } catch (problem) { report(problem); }
    finally {
      busy = false;
      await tick();
      if (heading?.isConnected && document.activeElement === document.body) heading.focus();
    }
  }
  async function saveSetup({ name }: ProjectFolder, command: string) {
    if (busy) return;
    busy = true;
    feedback = undefined;
    try {
      if (!await confirmed()) return;
      folders = (await api<WorkspaceSettings>(`settings/workspace/folders/${encodeURIComponent(name)}/setup`, 'PUT', { command })).folders ?? [];
      feedback = { role: 'status', text: command.trim() ? `Each new copy of ${name} runs this command.` : `New copies of ${name} run no command.` };
      await changed();
    } catch (problem) { report(problem); }
    finally {
      busy = false;
      await tick();
      if (heading?.isConnected && document.activeElement === document.body) heading.focus();
    }
  }
  onMount(() => { void sync(); });
</script>

<svelte:window onstorage={event => {
  if (event.key === workspaceSettingsKey && !dirty) void sync();
}} />
<svelte:document onvisibilitychange={() => { if (!document.hidden && !dirty) void sync(); }} />
<section aria-labelledby="developer-workspace-title" aria-busy={busy}>
  <h3 id="developer-workspace-title" tabindex="-1" bind:this={heading}>Project workspace</h3>
  {#if saved}
    <fieldset disabled={busy}>
      <legend>Run project tools on</legend>
      {#each locations as item (item.id)}
        <label class="option">
          <input type="checkbox" aria-describedby={'workspace-' + item.id} checked={enabled.includes(item.id)}
            disabled={!!item.setup && !enabled.includes(item.id)} onchange={event => toggle(item.id, event.currentTarget.checked)}>
          {workspaceLocationLabels[item.id]}
        </label>
        <div id={'workspace-' + item.id} class="metadata">
          {#if item.host || item.account}<p>{[item.account, item.host].filter(Boolean).join('@')}</p>{/if}
          {#if item.directory}<p>Projects · <code>{item.directory}</code></p>{/if}
          {#if item.id === 'local'}
            <p>Commands run as {item.account || 'the Pilot service user'} and can read this account’s files, including chats, the saved model login, API keys and tokens.</p>
            {#if folders.length}
              <ul aria-label="Opened folders">
                {#each folders as folder (folder.name)}
                  <li>
                    <span>{folder.name} · <code>{folder.directory}</code>{#if folder.copy} · Separate copy of {folder.copy.source}{/if}{#if folder.unavailable}<span class="error"> · Unavailable</span>{/if}</span>
                    {const action = $derived(folder.copy ? 'Delete' : 'Remove')}
                    <button type="button" aria-label={action + ' ' + folder.name} onclick={() => removeFolder(folder)}>{action}</button>
                    {#if !folder.copy}<CopySetup {folder} save={command => saveSetup(folder, command)}/>{/if}
                  </li>
                {/each}
              </ul>
              <p>Removing a folder keeps its files. Chats in it lose project access until you open it again.</p>
            {:else if saved.folders && enabled.includes('local')}
              <p>To work on an existing folder, start a new chat, click the workspace name and choose <strong>Open folder</strong>.</p>
            {/if}
          {:else if item.id === 'docker'}
            <p>{dockerShellHint}</p>
          {/if}
          {#if item.setup}<p>{item.setup}</p>{/if}
          {#if item.error}<p class="error">Unavailable · {item.error}</p>{/if}
        </div>
      {/each}
      {#if sshSetup}
        <details><summary>Advanced</summary>
          <h4>Set up SSH</h4>
          <p>{sshSetup.setup}</p>
        </details>
      {/if}
      {#if enabled.length > 1}
        <label class="default">Default for new chats
          <span class="select-wrap"><select bind:value={defaultLocation} onchange={() => feedback = undefined}>
            {#each enabled as id (id)}<option value={id}>{workspaceLocationLabels[id]}</option>{/each}
          </select></span>
        </label>
      {/if}
      <label class="option">
        <input type="checkbox" bind:checked={defaultYolo}
          aria-describedby={enabled.includes('local') ? 'default-yolo-description workspace-local' : 'default-yolo-description'}
          onchange={() => feedback = undefined}>
        Start new chats in YOLO mode
      </label>
      <p id="default-yolo-description" class="metadata">Automatically approve file edits, shell commands and reads of hidden files in new chats with workspace access. On this machine, this includes files outside the project.</p>
      <button type="button" class="primary" disabled={!dirty && !retry} onclick={() => sync('PUT')}>{busy ? 'Checking…' : !dirty && retry ? 'Retry connection' : 'Save changes'}</button>
    </fieldset>
  {:else if busy}<p role="status">Loading workspace settings…</p>
  {:else}<button type="button" onclick={() => sync()}>Retry workspace settings</button>{/if}
  {#if feedback}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
</section>

<style>
  h3 { margin:0 0 .8rem; font-size:.95rem; font-weight:600; }
  h4 { margin:.65rem 0 0; font-size:.8rem; color:var(--pilot-foreground); }
  fieldset { padding:0; margin:0; border:0; min-width:0; }
  legend, .default { font-size:.78rem; color:var(--muted); }
  .option { display:flex; align-items:center; gap:.55rem; cursor:pointer; font-size:.84rem; font-weight:550; min-height:1.75rem; margin-top:.45rem; }
  input { margin:0; width:1rem; height:1rem; accent-color:var(--pilot-accent); }
  .metadata { margin:0 0 .7rem 1.55rem; }
  p, details { color:var(--muted); font-size:.78rem; margin:.2rem 0 0; overflow-wrap:anywhere; }
  details { margin:.7rem 0; }
  summary { cursor:pointer; color:var(--accent-text); }
  ul { list-style:none; margin:.4rem 0 0; padding:0; font-size:.78rem; overflow-wrap:anywhere; }
  li { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:.2rem .5rem; padding:.2rem 0; }
  li > span { flex:1 1 0; min-width:0; }
  li button { flex:none; }
  .error { color:var(--danger); }
  .default { display:flex; justify-content:space-between; align-items:center; gap:.5rem; margin:.85rem 0 .6rem; }
  button, select { font-size:.8rem; }
  select { padding:.35rem .65rem; font-family:inherit; color:var(--pilot-foreground); background:var(--pilot-background); border:1px solid var(--control-border); border-radius:var(--radius-sm); }
  @media (pointer:coarse) { .option { min-height:44px; } select { font-size:1rem; } }
</style>
