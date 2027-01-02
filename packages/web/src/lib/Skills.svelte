<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { api, ApiError, getUnauthorizedHandler } from './api';
  import { draftPrefix } from './drafts';
  import { confirmDiscard } from './lazy-dialog';

  type Skill = { name: string; text: string; purpose: string; addon?: true };
  /** `base` is the text that the edit started from. A new skill has none. */
  type Draft = { name: string; text: string; base?: string };
  const handleUnauthorized = getUnauthorizedHandler();

  // Unsaved text waits in this tab while the dialog is closed, the page reloads or the session ends.
  const unsavedKey = draftPrefix + 'skill';
  function readUnsaved(): Draft | undefined {
    try { return JSON.parse(sessionStorage.getItem(unsavedKey)!) ?? undefined; } catch { /* Storage is optional. */ }
  }

  let skills = $state.raw<Skill[]>();
  let draft = $state(readUnsaved());
  let busy = $state(false);
  let section: HTMLElement | undefined;
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let dirty = $derived(!!draft && (draft.text !== (draft.base ?? '') || (draft.base === undefined && !!draft.name)));
  $effect(() => {
    try {
      sessionStorage.removeItem(unsavedKey);
      if (dirty) sessionStorage.setItem(unsavedKey, JSON.stringify(draft));
    } catch { /* Storage is optional. */ }
  });

  async function show(next?: Draft) {
    draft = next;
    feedback = undefined;
    await tick();
    section?.querySelector<HTMLElement>(next ? 'input:enabled, textarea' : 'h3')?.focus();
  }

  async function sync(method: 'GET' | 'PUT' | 'DELETE' = 'GET') {
    const trigger = document.activeElement;
    busy = true;
    feedback = undefined;
    try {
      skills = await api<Skill[]>('extensions/pilot.skills/', method, method === 'GET' ? undefined : draft);
      if (method === 'GET') {
        // The dialog can close before the answer to a save comes.
        if (skills.some(({ name, text }) => name === draft?.name && text === draft.text)) draft = undefined;
      } else {
        await show();
        feedback = { role: 'status', text: method === 'PUT' ? 'Skill saved. Chats can use it from their next message.' : 'Skill deleted.' };
      }
    } catch (problem) {
      if (handleUnauthorized(problem)) return;
      feedback = { role: 'alert', text: problem instanceof ApiError && problem.status === 404 ? 'Skills are turned off on this server.'
        : problem instanceof Error ? problem.message : 'Could not load skills.' };
    } finally {
      busy = false;
      await tick();
      // Saving disables the button that held focus.
      if (method !== 'GET' && draft && trigger instanceof HTMLElement) trigger.focus();
    }
  }
  onMount(() => { void sync(); });
</script>

<section aria-labelledby="skills-title" aria-busy={busy} bind:this={section}>
  <h3 id="skills-title" tabindex="-1">{!draft ? 'Skills' : draft.base === undefined ? 'New skill' : 'Edit skill'}</h3>
  {#if draft}
    <form onsubmit={event => { event.preventDefault(); void sync('PUT'); }}>
      <fieldset disabled={busy}>
        <label>Name<input bind:value={draft.name} disabled={draft.base !== undefined} required maxlength="64" autocomplete="off" placeholder="Weekly review"></label>
        <label for="skill-text">Instructions</label>
        <p id="skill-hint">Say in the first line when to use it. Pilot reads the rest when a request fits.</p>
        <textarea id="skill-text" bind:value={draft.text} required rows="8" aria-describedby="skill-hint"
          placeholder={'Use this for my weekly review.\n\n1. Go through what I finished this week.\n2. …'}></textarea>
        <div class="actions">
          <button type="button" onclick={() => { if (confirmDiscard(dirty)) { void show(); void sync(); } }}>Cancel</button>
          <button class="primary">Save skill</button>
          {#if draft.base !== undefined}
            <button type="button" class="delete" onclick={() => {
              if (window.confirm('Delete this skill and any other files in its folder?')) void sync('DELETE');
            }}>Delete</button>
          {/if}
        </div>
      </fieldset>
    </form>
  {:else if skills}
    <p>A skill teaches Pilot how you want one kind of work done. Pilot reads it when a request fits, or when you name it.</p>
    <ul>
      {#each skills as { name, text, purpose, addon } (name)}
        <li>
          <div><strong>{name}</strong><span>{purpose}</span></div>
          {#if addon}<span>From an add-on</span>
          {:else}<button type="button" aria-label={'Edit ' + name} disabled={busy} onclick={() => show({ name, text, base: text })}>Edit</button>{/if}
        </li>
      {/each}
    </ul>
    <button type="button" disabled={busy} onclick={() => show({ name: '', text: '' })}>New skill</button>
  {:else if busy}<p role="status">Loading skills…</p>
  {:else}<button type="button" onclick={() => sync()}>Retry</button>{/if}
  {#if feedback}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
</section>

<style>
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  p,span { color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; }
  p { margin:.4rem 0 0; }
  .error { color:var(--danger); }
  ul { margin:.8rem 0; padding:0; list-style:none; }
  li { display:flex; align-items:center; justify-content:space-between; gap:.85rem; padding:.6rem 0; border-top:1px solid var(--line); }
  li div { min-width:0; }
  strong { display:block; font-size:.85rem; font-weight:600; overflow-wrap:anywhere; }
  li span { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2; overflow:hidden; }
  button { flex:none; font-size:.8rem; }
  fieldset { display:grid; gap:.7rem; margin:.7rem 0 0; padding:0; border:0; min-width:0; }
  fieldset p { margin:-.5rem 0 -.2rem; }
  label { display:grid; gap:.35rem; font-size:.8rem; font-weight:600; }
  input,textarea { box-sizing:border-box; width:100%; min-width:0; padding:.5rem .65rem; border-color:var(--control-border);
    background:var(--pilot-background); font:400 .875rem/1.45 var(--pilot-font); }
  input:disabled { color:var(--muted); }
  textarea { resize:vertical; min-height:6rem; }
  .actions { display:flex; gap:.5rem; }
  .delete { margin-inline-start:auto; color:var(--danger); }
  @media (pointer:coarse) { input,textarea { font-size:1rem; } }
</style>
