<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { api, ApiError, getUnauthorizedHandler } from './api';
  import { draftPrefix } from './drafts';
  import { confirmDiscard } from './lazy-dialog';

  type Skill = { name: string; text: string; purpose: string; addon?: true };
  /** `base` is the text that the edit started from. A new skill has none. */
  type Draft = { name: string; text: string; base?: string };
  /** A skill of another agent on Pilot's computer. */
  type Other = { name: string; purpose: string; folder: string };
  const path = 'extensions/pilot.skills/', few = 5;
  const handleUnauthorized = getUnauthorizedHandler();

  // Unsaved text waits in this tab while the dialog is closed, the page reloads or the session ends.
  const unsavedKey = draftPrefix + 'skill';
  function readUnsaved(): Draft | undefined {
    try { return JSON.parse(sessionStorage.getItem(unsavedKey)!) ?? undefined; } catch { /* Storage is optional. */ }
  }

  let skills = $state.raw<Skill[]>();
  let others = $state.raw<Other[]>([]);
  /** The names to copy, while the owner chooses. */
  let chosen = $state<string[]>();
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

  async function show(next?: Draft, names?: string[]) {
    draft = next;
    chosen = names;
    feedback = undefined;
    await tick();
    section?.querySelector<HTMLElement>(next ? 'input:enabled, textarea' : 'h3')?.focus();
  }

  const done = { PUT: 'Skill saved. Chats can use it from their next message.', DELETE: 'Skill deleted.',
    POST: 'Skills copied. Chats can use them from their next message.' };
  async function sync(method: 'GET' | keyof typeof done = 'GET') {
    const trigger = document.activeElement;
    busy = true;
    feedback = undefined;
    try {
      if (method === 'POST') for (const name of [...chosen!]) {
        skills = await api<Skill[]>(path + 'others', method, { name });
        // If a later one fails, the rest stays chosen.
        chosen = chosen!.filter(other => other !== name);
        others = others.filter(other => other.name !== name);
      } else {
        skills = await api<Skill[]>(path, method, method === 'GET' ? undefined : draft);
        others = await api<Other[]>(path + 'others').catch(() => []);
      }
      if (method === 'GET') {
        // The dialog can close before the answer to a save comes.
        if (skills?.some(({ name, text }) => name === draft?.name && text === draft.text)) draft = undefined;
      } else {
        await show();
        feedback = { role: 'status', text: done[method] };
      }
    } catch (problem) {
      if (handleUnauthorized(problem)) return;
      feedback = { role: 'alert', text: problem instanceof ApiError && problem.status === 404 ? 'Skills are turned off on this server.'
        : problem instanceof Error ? problem.message : 'Could not load skills.' };
    } finally {
      busy = false;
      await tick();
      // Saving disables the button that held focus.
      if (method !== 'GET' && (draft || chosen) && trigger instanceof HTMLElement) trigger.focus();
    }
  }
  onMount(() => { void sync(); });
</script>

<section aria-labelledby="skills-title" aria-busy={busy} bind:this={section}>
  <h3 id="skills-title" tabindex="-1">{chosen ? 'Copy skills' : !draft ? 'Skills' : draft.base === undefined ? 'New skill' : 'Edit skill'}</h3>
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
  {:else if chosen}
    <p>Other agents have these skills on the computer where Pilot runs. Choose only skills you trust, because Pilot follows them like your own words.</p>
    <form onsubmit={event => { event.preventDefault(); void sync('POST'); }}>
      <fieldset disabled={busy}>
        <ul>
          {#each others as { name, purpose, folder } (name)}
            <li><label class="other"><input type="checkbox" value={name} bind:group={chosen}>
              <div><strong>{name}</strong><span>{purpose}</span><code>{folder}</code></div></label></li>
          {/each}
        </ul>
        <div class="actions">
          <button type="button" onclick={() => show()}>Cancel</button>
          <button class="primary" disabled={!chosen?.length}>Copy skills</button>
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
    <div class="actions">
      <button type="button" disabled={busy} onclick={() => show({ name: '', text: '' })}>New skill</button>
      {#if others.length}<button type="button" disabled={busy} onclick={() => show(undefined, others.length > few ? [] : others.map(({ name }) => name))}>Copy from other agents</button>{/if}
    </div>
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
  .other { display:flex; align-items:center; gap:.7rem; flex:1; min-width:0; font-weight:400; cursor:pointer; }
  .other input { flex:none; width:1rem; height:1rem; margin:0; accent-color:var(--pilot-accent); }
  code { color:var(--muted); font-size:.74rem; overflow-wrap:anywhere; }
  input:not([type=checkbox]),textarea { box-sizing:border-box; width:100%; min-width:0; padding:.5rem .65rem; border-color:var(--control-border);
    background:var(--pilot-background); font:400 .875rem/1.45 var(--pilot-font); }
  input:disabled { color:var(--muted); }
  textarea { resize:vertical; min-height:6rem; }
  .actions { display:flex; gap:.5rem; }
  .delete { margin-inline-start:auto; color:var(--danger); }
  @media (pointer:coarse) { input:not([type=checkbox]),textarea { font-size:1rem; } }
</style>
