<script module>
  // The owner can undo a deletion even after leaving the view.
  let undo = $state('');
</script>

<script>
  import { onMount, tick, untrack } from 'svelte';
  import { chatDate } from '../../lib/dates';
  import Icon from '../../lib/Icon.svelte';
  import { noteRequest } from './notes/commands';
  import { keepUnsaved, readUnsaved, request, read, remember } from './notes/api.js';

  let { context } = $props();
  let search = $state(), editor = $state(), Editor = $state.raw();
  let busy = $state(false), preview = $state(false);
  let wrapCode = $state(read('wrapCode') !== '0');
  let draft = $state.raw(null);
  let rows = $state.raw([]), total = $state(0), query = $state(''), selected = $state(0);
  let loading = $state(false), error = $state.raw(null), message = $state('');
  let listRequest, saveTimer, searchTimer, retryDelay = 1000, disposed = false;

  function stopSearch() {
    clearTimeout(searchTimer);
    listRequest?.abort();
    loading = false;
  }

  async function refresh() {
    stopSearch();
    listRequest = new AbortController();
    const { signal } = listRequest;
    loading = true;
    error = null;
    try {
      const data = await request('?q=' + encodeURIComponent(query.trim()), { signal });
      if (signal.aborted) return;
      rows = data.notes;
      total = data.total;
      selected = 0;
    } catch (cause) {
      if (!signal.aborted) { error = { message:cause.message, retry:refresh }; rows = []; }
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  function changed() {
    clearTimeout(saveTimer);
    draft.error = '';
    retryDelay = 1000;
    saveTimer = setTimeout(save, 500);
  }

  async function save(keepalive = false) {
    const current = draft;
    if (!current) return;
    clearTimeout(saveTimer);
    const saved = await current.flush(keepalive);
    if (disposed || current !== draft) return;
    if (current.version) remember('last', current.id);
    if (!saved && current.error && !current.refused) {
      retryDelay = Math.min(30000, retryDelay * 2);
      saveTimer = setTimeout(save, retryDelay);
    }
  }

  async function settle(discard = false) {
    const current = draft;
    if (!current) return true;
    clearTimeout(saveTimer);
    if (discard || !current.body.trim()) {
      if (!await current.remove()) return false;
      if (current.version) {
        undo = current.id;
        message = 'Note deleted.';
      }
      draft = null;
      remember('last', '');
      return true;
    }
    if (!await current.flush()) return false;
    remember('last', current.id);
    return true;
  }

  async function enter(view = 'resume', { id, record, focus = true } = {}) {
    if (busy) return;
    busy = true;
    try {
      if (!await settle() || disposed) return;
      error = null;
      if (view === 'resume' && draft) return;
      const unsaved = readUnsaved();
      if (unsaved) { record = unsaved.stored; id = undefined; }
      const wanted = view === 'resume' && !unsaved ? read('last') : id;
      if (view === 'new' || wanted || record) {
        stopSearch();
        try {
          // Start loading the editor and the note together. A capture already has the saved record.
          const [module, note] = await Promise.all([
            import('./notes/Editor.svelte'),
            wanted ? request('/' + encodeURIComponent(wanted)) : record
          ]);
          if (disposed) return;
          Editor = module.default;
          draft = new module.Draft(note);
          if (unsaved) {
            Object.assign(draft, unsaved.edits);
            keepUnsaved();
            changed();
          }
          preview = !!note && read('preview') === '1';
          remember('last', note?.id ?? '');
          return;
        } catch (cause) {
          if (!cause.missing) {
            error = { message:cause.message, retry:() => enter(view, { id, record }) };
            return;
          }
          message = 'That note was deleted.';
        }
      }
      draft = null;
      remember('last', '');
      await refresh();
    } finally {
      busy = false;
      await tick();
      if (focus && !disposed) {
        if (draft) editor?.focus();
        else search?.focus({ preventScroll: true });
      }
    }
  }

  async function remove() {
    if (busy) return;
    busy = true;
    try {
      if (await settle(true)) await refresh();
    } finally { busy = false; }
    await tick();
    search?.focus();
  }

  async function restore() {
    if (busy || !undo) return;
    busy = true;
    try {
      await request('/' + undo + '/restore', { method:'POST', payload:{} });
      undo = '';
      message = 'Note restored.';
      if (!draft) await refresh();
    } catch (cause) { message = cause.message; }
    finally { busy = false; }
  }

  function togglePreview() {
    preview = !preview;
    remember('preview', preview ? '1' : '0');
    if (!preview) void tick().then(() => editor?.focus());
  }

  function toggleWrap() {
    wrapCode = !wrapCode;
    remember('wrapCode', wrapCode ? '1' : '0');
  }

  async function insert() {
    if (!context.canEditDraft || !draft) return;
    const text = context.draft ? context.draft + '\n\n' + draft.body : draft.body;
    await context.setDraft(text);
    if (!disposed && context.draft === text) message = 'Inserted into message.';
  }

  async function copy() {
    try { await navigator.clipboard.writeText(draft.body); message = 'Copied.'; }
    catch { message = 'Clipboard unavailable.'; }
  }

  function filter(event) {
    query = event.currentTarget.value;
    stopSearch();
    loading = true;
    searchTimer = setTimeout(refresh, 140);
  }

  function listKeys(event) {
    if (event.isComposing || !rows.length || loading) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      selected = (selected + rows.length + (event.key === 'ArrowDown' ? 1 : -1)) % rows.length;
      document.getElementById('eclipse-row-' + rows[selected].id)?.scrollIntoView({ block:'nearest' });
    } else if (event.key === 'Enter') void enter('note', { id:rows[selected].id });
    else return;
    event.preventDefault();
  }

  export async function beforeLeave(back) {
    if (!draft) return true;
    if (busy) return false;
    if (back) {
      const id = draft.id;
      await enter('list', { focus:false });
      if (!disposed) (document.getElementById('eclipse-row-' + id) ?? search)?.focus();
      return false;
    }
    busy = true;
    try { return await settle(); }
    finally { busy = false; }
  }

  async function revisit() {
    if (busy) return;
    const current = draft;
    if (!current) return refresh();
    if (!current.version || current.dirty || current.conflict || current.deleted || current.saving) return;
    try {
      const record = await request('/' + current.id);
      if (draft === current && !current.dirty && !current.saving && record.version > current.version) current.accept(record);
    } catch (cause) {
      if (draft === current && cause.missing) current.failed(cause);
    }
  }

  $effect(() => {
    // An always-on beforeunload listener can keep the page out of the back/forward cache.
    if (!(draft?.dirty || draft?.saving)) return;
    const pending = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', pending);
    return () => window.removeEventListener('beforeunload', pending);
  });

  // Commands can arrive during the lazy import or while another note is opening.
  let initial = true;
  $effect(() => {
    const target = $noteRequest;
    if (busy || (!initial && !target)) return;
    initial = false;
    if (target) noteRequest.set(undefined);
    untrack(() => enter(target?.view, target ?? { focus:false }));
  });

  onMount(() => {
    if (undo) message = 'Note deleted.';
    return () => {
      disposed = true;
      // Forced removal (e.g. session expiry) cannot wait for beforeLeave.
      if ((draft?.dirty || draft?.saving) && draft.body.trim()) {
        remember('last', draft.id);
        const clear = keepUnsaved(draft);
        void draft.flush(true).then(saved => { if (saved) clear?.(); });
      }
      clearTimeout(saveTimer); stopSearch();
    };
  });
</script>

<svelte:window onfocus={revisit} onpagehide={() => { if (draft?.dirty) void save(true); }}/>
<svelte:document onvisibilitychange={() => { if (document.hidden && draft?.dirty) void save(true); }}/>
<section id="eclipse-notes">
  <header>
    {#if draft}
      <button type="button" class="back" aria-label="Back to notes" disabled={busy} onclick={() => enter('list')}><Icon name="chevron"/>Notes</button>
      <span class="save-state">
        {#if draft.saving}Saving…
        {:else if draft.conflict || draft.deleted}Changed elsewhere
        {:else if draft.error || draft.dirty}Unsaved
        {:else if draft.version}<Icon name="check"/>Saved
        {:else}New note{/if}
      </span>
    {:else}
      <h2>Notes</h2><span class="count">{total || ''}</span>
    {/if}
    <button type="button" class="new" aria-label="New note" disabled={busy} onclick={() => enter('new')}><Icon name="plus"/>New</button>
  </header>

  {#if error}
    <p class="notice" role="alert">{error.message} <button type="button" onclick={error.retry}>Retry</button></p>
  {/if}
  {#if draft}
    {#if draft.conflict || draft.deleted}
      <div class="notice" role="alert">
        <p>{draft.deleted ? 'This note was deleted in another window.' : 'This note has newer edits in another window.'}</p>
        <button type="button" onclick={() => { draft.keepMine(); void save(); }}>{draft.deleted ? 'Keep as new note' : 'Keep mine'}</button>
        <button type="button" onclick={() => {
          const { id, deleted } = draft;
          draft = null;
          // Theirs can have changed again since.
          if (deleted) void enter('list'); else void enter('note', { id });
        }}>{draft.deleted ? 'Discard' : 'Load theirs'}</button>
      </div>
    {:else if draft.error}
      <div class="notice" role="alert">
        <p>{draft.error}</p>
        <button type="button" disabled={busy} onclick={() => save()}>Retry save</button>
        <button type="button" disabled={busy} onclick={() => {
          clearTimeout(saveTimer);
          draft = null;
          void enter('list');
        }}>Discard unsaved changes</button>
      </div>
    {/if}
    {#if draft.source && /^https?:\/\//i.test(draft.source.url)}
      <a class="source" href={draft.source.url} onclick={async e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        const href = e.currentTarget.href;
        if (await context.revealChat()) location.assign(href);
      }}>↩ From {draft.source.title || 'conversation'}</a>
    {/if}
    <div class="modes">
      <button class="mode" type="button" aria-pressed={!preview} onclick={() => { if (preview) togglePreview(); }}>Edit</button>
      <button class="mode" type="button" aria-pressed={preview} onclick={() => { if (!preview) togglePreview(); }}>Preview</button>
      <button class="icon-button wrap" type="button" aria-label="Wrap code lines" title="Wrap code lines" aria-pressed={wrapCode} onclick={toggleWrap}><Icon name="wrap"/></button>
      <button class="pin" type="button" aria-label={draft.pinned ? 'Unpin note' : 'Pin note'} aria-pressed={draft.pinned} disabled={busy} onclick={() => { draft.pinned = !draft.pinned; changed(); }}>
        {draft.pinned ? 'Pinned' : 'Pin'}
      </button>
    </div>
    <Editor bind:this={editor} {draft} {preview} {wrapCode} {changed} save={() => save()} {busy}/>
    <footer>
      <button type="button" disabled={!draft.body.trim()} onclick={copy}>Copy</button>
      <button type="button" class="insert" disabled={busy || !draft.body.trim() || !context.canEditDraft} onclick={insert}>Insert into message</button>
      <button type="button" class="delete" disabled={busy} onclick={remove}>Delete</button>
    </footer>
  {:else}
    <div class="search-box">
      <Icon name="search"/>
      <input class="search" type="search" role="combobox" aria-label="Search notes" aria-autocomplete="list"
        aria-controls="eclipse-list" aria-expanded="true" aria-activedescendant={rows[selected] ? 'eclipse-row-' + rows[selected].id : undefined}
        bind:this={search} placeholder="Search notes…" value={query} oninput={filter} onkeydown={listKeys}/>
    </div>
    <div class="rows" id="eclipse-list" role="listbox" aria-label="Saved notes" aria-busy={loading}>
      {#each rows as note, i (note.id)}
        <button type="button" id={'eclipse-row-' + note.id} role="option" aria-selected={i === selected}
          class="row" disabled={busy || loading} onfocus={() => selected = i} onclick={() => enter('note', { id:note.id })}>
          <strong>{#if note.pinned}<span class="dot" aria-label="Pinned"></span>{/if}{note.title || 'Untitled'}</strong>
          <time datetime={new Date(note.updated_at).toISOString()}>{chatDate.format(note.updated_at)}</time>
          {#if note.snippet}<small>{note.snippet}</small>{/if}
        </button>
      {/each}
    </div>
    {#if !rows.length && !error}
      <div class="empty" role="status">
        {#if loading}Loading…
        {:else if query.trim()}No matching notes.
        {:else}
          <Icon name="notebook"/>
          <strong>No notes yet.</strong>
          <p>Select text in a chat to save it here, or start a note with <code>/new-note</code>.</p>
        {/if}
      </div>
    {/if}
  {/if}
  {#if message}
    <div class="toast" role="status">{message}
      {#if undo}<button type="button" disabled={busy} onclick={restore}>Undo delete</button>{/if}
      <button type="button" class="dismiss icon-button" aria-label="Dismiss message" onclick={() => { message = ''; undo = ''; }}><Icon name="close"/></button>
    </div>
  {/if}
</section>

<style>
  section { display:flex; flex-direction:column; flex:1; min-height:0;
    --note-surface:color-mix(in srgb,var(--sidebar) 60%,var(--pilot-background));
    --note-toolbar:color-mix(in srgb,var(--pilot-foreground) 4%,var(--note-surface));
    --note-accent-ink:color-mix(in srgb,var(--pilot-accent) 65%,var(--pilot-foreground));
    --note-selected:var(--eclipse-selected,color-mix(in srgb,var(--pilot-foreground) 18%,var(--pilot-background)));
  }
  :global(:root[data-scheme="light"]) section { --note-accent-ink:color-mix(in srgb,var(--pilot-accent) 25%,var(--pilot-foreground)); }
  header,.modes,footer,.toast { display:flex; align-items:center; flex:none; gap:.375rem; padding:.5rem .75rem; }
  header { flex-wrap:wrap; min-height:42px; padding:0 .75rem 0 1rem; border-bottom:1px solid var(--line); }
  header h2 { font-size:var(--eclipse-text,.875rem); line-height:1.4; font-weight:600; }
  section button { min-height:var(--eclipse-control,30px); padding:.25rem .55rem; font-size:var(--eclipse-ui,.8125rem); line-height:1.4; }
  header button,.modes button,footer button { background:transparent; border-color:transparent; color:var(--muted); white-space:nowrap; }
  header button,.icon-button { display:inline-flex; align-items:center; justify-content:center; gap:.35rem; }
  .icon-button { flex:none; width:var(--eclipse-control,30px); padding:0; background:transparent; border-color:transparent; }
  header .back { padding-inline:.1rem .35rem; font-size:var(--eclipse-text,.875rem); font-weight:600; color:var(--pilot-foreground); }
  .back :global(svg) { transform:rotate(180deg); }
  .row small,.empty { color:var(--muted); }
  .count,.save-state,time { color:var(--eclipse-subtle,var(--muted)); font-size:var(--eclipse-meta,.75rem); font-variant-numeric:tabular-nums; }
  .save-state :global(svg) { width:13px; height:13px; vertical-align:-.15em; margin-right:.3em; color:var(--syntax-green); }
  .save-state { flex:1 1 4rem; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .new,.delete,.dismiss { margin-left:auto; }
  .modes { flex-wrap:wrap; padding:0 .75rem; border-bottom:1px solid var(--line); }
  .modes .mode { margin-bottom:-1px; padding:.45rem .4rem; border-bottom:2px solid transparent; border-radius:0; }
  .mode + .mode { margin-inline-end:auto; }
  .modes [aria-pressed=true] { color:var(--note-accent-ink); font-weight:600; }
  .modes .mode[aria-pressed=true] { border-bottom-color:currentColor; }
  section:not(:has(:global(.preview pre))) .wrap { display:none; }
  .modes .wrap[aria-pressed=true] { background:var(--note-selected); color:var(--eclipse-accent-ink,var(--note-accent-ink)); }
  .pin[aria-pressed=true]::before { content:""; }
  .source { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; padding:.5rem 1rem; color:var(--note-accent-ink); font-size:var(--eclipse-meta,.75rem); text-underline-offset:.2em; }
  .search-box { display:flex; align-items:center; margin:.75rem 1rem; padding-inline:.65rem; gap:.5rem; border:1px solid var(--line);
    background:var(--note-toolbar); border-radius:var(--radius-sm); color:var(--muted); }
  .search-box:focus-within { border-color:var(--note-accent-ink); }
  .search { flex:1; min-width:0; min-height:var(--eclipse-control,30px); padding:.4rem 0; outline:0; border:0;
    background:transparent; font-size:var(--eclipse-ui,.8125rem); color:var(--pilot-foreground); }
  .search::placeholder { color:var(--muted); }
  .rows { overflow:auto; overscroll-behavior:contain; padding:0 .55rem .55rem; }
  .row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:baseline; gap:.25rem .5rem; width:100%; padding:.6rem .65rem;
    text-align:left; border-color:transparent; border-inline-start-width:2px; background:transparent; }
  .row:hover { background:var(--eclipse-hover,var(--tint)); }
  .row[aria-selected=true] { border-inline-start-color:var(--note-accent-ink); background:var(--note-selected); }
  .row:focus-visible { outline-offset:-2px; }
  .row strong,.row small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .row strong { font-size:var(--eclipse-ui,.8125rem); font-weight:500; }
  .row[aria-selected=true] strong { font-weight:600; }
  .row[aria-selected=true] :is(small,time) { color:var(--pilot-foreground); }
  .row small { grid-column:1/-1; font-size:var(--eclipse-meta,.75rem); }
  .dot,.pin[aria-pressed=true]::before { display:inline-block; width:.4em; height:.4em; margin:0 .4em .1em .1em; background:var(--pilot-accent); rotate:45deg; }
  .empty,.notice { padding:.65rem .9rem; font-size:var(--eclipse-ui,.8125rem); line-height:1.6; }
  .empty { margin:clamp(1rem,12vh,6rem) auto 0; max-width:36ch; text-align:center; text-wrap:balance; }
  .empty :global(svg) { display:block; width:2rem; height:2rem; margin:0 auto .85rem; color:var(--note-accent-ink); }
  .empty strong { font-size:var(--eclipse-text); color:var(--pilot-foreground); }
  .empty p { margin-top:.5rem; font-size:var(--eclipse-meta); }
  .empty code { color:var(--note-accent-ink); }
  .notice { background:var(--note-toolbar); border-inline-start:3px solid var(--danger); border-bottom:1px solid var(--line); overflow-wrap:anywhere; }
  .notice p { margin-bottom:.35rem; }
  footer,.toast { flex-wrap:wrap; border-top:1px solid var(--line); }
  footer .insert { color:var(--note-accent-ink); font-weight:550; }
  footer .delete { color:var(--danger); }
  .toast { margin-top:auto; font-size:var(--eclipse-meta,.75rem); line-height:1.5; overflow-wrap:anywhere; }
  @media (pointer:coarse), (max-width:760px) {
    .search { font-size:1rem; }
    section button,.search,.source { min-width:44px; min-height:44px; }
    .source { align-content:center; }
  }
</style>
