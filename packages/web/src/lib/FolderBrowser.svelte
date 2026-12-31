<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { FolderListing, ProjectFolder } from '@starbayhq/pilot-core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { shortPath } from './workspace-choice';
  import Icon from './Icon.svelte';

  let { passkeyMode, opened, cancel }: { passkeyMode: boolean; opened: (folder: ProjectFolder) => void; cancel: () => void } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const id = $props.id();
  let path = $state('');
  let listing = $state.raw<FolderListing>();
  let loading = $state.raw<AbortController>();
  let opening = $state(false);
  let error = $state('');
  let input: HTMLInputElement;
  let list = $state<HTMLElement>();
  let mounted = true;

  function report(problem: unknown, message = problem instanceof Error ? problem.message : 'Could not open this folder.') {
    if (mounted && !handleUnauthorized(problem)) error = message;
  }
  function stopBrowsing() {
    loading?.abort();
    loading = undefined;
  }
  async function browse(next: string, focusList = false) {
    loading?.abort();
    const { signal } = loading = new AbortController();
    error = '';
    try {
      const query = next.trim() ? '?path=' + encodeURIComponent(next) : '';
      const result = await api<FolderListing>('settings/workspace/browse' + query, 'GET', undefined, signal);
      if (signal.aborted) return;
      listing = result;
      path = shortPath(result.path, result.home);
      await tick();
      list?.scrollTo(0, 0);
      // The button that held focus went away with the old list.
      if (focusList) (list?.querySelector('button') ?? input)?.focus();
    } catch (problem) {
      if (!signal.aborted) report(problem);
    } finally {
      if (!signal.aborted) loading = undefined;
    }
  }
  async function open() {
    if (opening || !path.trim()) return;
    stopBrowsing();
    opening = true;
    error = '';
    try {
      if (passkeyMode) {
        const { confirmPasskey, passkeyError } = await import('./passkey');
        const confirmed = await confirmPasskey({ workspace: true }, () => mounted).catch(problem => report(problem, passkeyError(problem)));
        if (!confirmed) return;
      }
      const folder = await api<ProjectFolder>('settings/workspace/folders', 'POST', { path });
      if (mounted) opened(folder);
    } catch (problem) { report(problem); }
    finally { opening = false; }
  }
  onMount(() => {
    input.focus();
    void browse('');
    return () => { mounted = false; loading?.abort(); };
  });
</script>

<p id={id + '-hint'}>Pilot works on the original files. If you choose a folder inside a Git checkout, it opens the whole checkout.</p>
<label class="path">
  Folder
  <!-- No form has this ID, so Enter cannot send the composer's draft. -->
  <input form="workspace-folder-form" bind:this={input} bind:value={path} disabled={opening} placeholder="~/Code/my-app" maxlength="4096"
    autocapitalize="none" autocomplete="off" spellcheck="false" aria-describedby={id + '-hint'} oninput={stopBrowsing}
    onkeydown={event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      void browse(path);
    }}/>
</label>
<div class="tools">
  <button type="button" disabled={opening || !listing?.parent} onclick={() => browse(listing!.parent!, true)}>Up one level</button>
  <button type="button" disabled={opening} onclick={() => browse('', true)}>Home</button>
</div>
{#if listing}
  <ul bind:this={list} aria-label={'Folders in ' + shortPath(listing.path, listing.home)} aria-busy={!!loading}>
    {#each listing.folders as folder (folder.path)}
      <li>
        <button type="button" disabled={opening} onclick={() => browse(folder.path, true)}>
          <Icon name="folder"/><span class="name">{folder.name}</span>
          {#if folder.git}<small>Git</small>{/if}
          {#if folder.opened}<small>Added</small>{/if}
        </button>
      </li>
    {:else}<li class="empty">No folders here.</li>{/each}
  </ul>
  {#if listing.truncated}<p>This folder has too many entries to show. Type a path to go further.</p>{/if}
{:else if loading}<p role="status">Loading folders…</p>{/if}
{#if error}<p class="error" role="alert">{error}</p>{/if}
<footer>
  <button type="button" disabled={opening} onclick={cancel}>Back</button>
  <button type="button" class="primary" disabled={opening || !path.trim()} onclick={open}>{opening ? 'Opening…' : 'Open folder'}</button>
</footer>

<style>
  p { font-size:.78rem; line-height:1.45; color:var(--muted); margin:.4rem 0 0; }
  .error { color:var(--danger); }
  .path { display:grid; gap:.25rem; margin-top:.8rem; font-weight:600; }
  input { width:100%; min-height:var(--composer-control); padding:.5rem; color:inherit; background:var(--pilot-background); border:1px solid var(--control-border); border-radius:var(--radius-sm); font-size:1rem; }
  .tools, footer { display:flex; gap:.5rem; margin-top:.5rem; }
  .tools button, footer button { font-size:.8rem; }
  ul { list-style:none; margin:.5rem 0 0; padding:.25rem; height:min(15rem,35dvh); overflow:auto; border:1px solid var(--line); border-radius:var(--radius-sm); }
  li button { display:flex; align-items:center; gap:.5rem; width:100%; min-height:2rem; padding:.3rem .5rem; border:0; background:transparent; color:inherit; text-align:start; }
  li button:hover:enabled { background:var(--tint); }
  li :global(svg) { flex:none; }
  .name { flex:1; min-width:0; }
  small, .empty { font-size:.75rem; color:var(--muted); }
  .empty { padding:.5rem; }
  footer { justify-content:flex-end; margin-top:1rem; }
  footer button { min-height:max(2.25rem,var(--composer-control)); }
</style>
