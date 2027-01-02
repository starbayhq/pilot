<script module lang="ts">
  // Closing the sheet on a phone must not lose a comment.
  let unsaved = { chat: '', text: '' };
</script>

<script lang="ts">
  import { getAbortSignal, tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { visibleArguments, type ConversationSnapshot, type ProjectChanges, type ProjectFolder } from '@starbayhq/pilot-core/contracts';
  import { api, controlTimeout, getUnauthorizedHandler } from './api';
  import { changedSpan } from './approval-text';
  import Commit from './Commit.svelte';
  import Icon from './Icon.svelte';
  import LineComment from './LineComment.svelte';
  import { getOpenFile } from './WebArtifact.svelte';

  let { url, chat, visible, review, copy, deleteCopy, onRead, view = $bindable() }: {
    url: string; chat: ConversationSnapshot; visible: boolean; onRead: (noGit: boolean) => void; view: 'commit' | 'reply' | 'chat';
    /** Adds text to the draft, and goes there unless `stay` is set. */
    review?: (text: string, stay?: boolean) => void;
    /** Set if the project is a separate copy of another one. */
    copy?: ProjectFolder['copy'];
    deleteCopy: () => Promise<void>;
  } = $props();
  const unauthorized = getUnauthorizedHandler(), openFile = getOpenFile();
  const skipped = 'Pilot skips hidden files and links, and limits the number and size of files.';
  const expanded = new SvelteSet<string>();
  let result = $state.raw<ProjectChanges>(), error = $state('');
  const files = $derived(result?.files ?? []);
  const total = (key: 'plus' | 'minus') => files.reduce((sum, file) => sum + file[key], 0);
  let pending = $state(true), busy = $state(false), nextRead = 0;
  // Only this machine keeps the project from before a reply or the chat.
  const from = $derived(chat.location === 'local' ? view : 'commit');
  const texts = {
    chat: { review: 'made since this chat first changed a file', none: 'The files match the copy Pilot saved before its first edit or command in this chat.',
      missing: 'Pilot has no copy of the project from the start of this chat.' },
    reply: { review: 'from your last reply', none: 'The files match the start of the last reply.',
      missing: 'Pilot has no copy of the project from before the last reply.' },
    commit: { review: 'since the last commit', none: 'The files match the last commit.', missing: '' }
  };
  const request = $derived(visible ? url + (from === 'commit' ? '' : '&view=' + from) : undefined);
  // Changing the view, here or from outside, abandons a read of the other one.
  const signal = $derived(request ? getAbortSignal() : undefined);
  const { messages, status } = $derived(chat);
  const step = $derived(messages.findLast(m => m.role === 'tool' && /^(edit|write|bash|bash_background|powershell|git_clone)$/.test(m.name ?? ''))?.id);
  // An older chat can be missing a snapshot even though Pilot changed files.
  const newChat = $derived(from === 'chat' && !step && !chat.before && !chat.delegations?.length);
  const [title, detail] = $derived.by(() => {
    if (error) return ['Changes unavailable', error];
    if (!result) return ['Checking for changes…'];
    if (result.noGit) return ['This project isn’t a Git repository', 'Set up Git in this project, then refresh to see changes.'];
    if (result.unavailable) {
      if (newChat) return ['No changes yet', 'File changes will appear here after Pilot edits a file or runs a command.'];
      return ['No earlier copy', texts[from].missing];
    }
    return result.omitted ? ['Some changes are missing', skipped] : ['No file changes', texts[from].none];
  });
  /** The lines the owner comments on, from the first one they chose to the last one. */
  let comment = $state.raw<{ path: string; from: number; to: number }>();
  let note = $state(untrack(() => unsaved.chat === chat.id ? unsaved.text : ''));
  $effect(() => { unsaved = { chat: chat.id, text: note }; });
  let undoing = $state(false), moving = $state(false), deleting = $state(false), outcome = $state('');
  let menu = $state<HTMLSelectElement>();
  let reload: HTMLButtonElement, list: HTMLElement;
  const ended = $derived(status !== 'running' && messages.at(-1)?.id);
  $effect(() => {
    void from;
    outcome = error = '';
    result = comment = undefined;
    nextRead = 0;
    pending = true;
  });
  $effect(() => { void step; if (visible) pending = true; });
  $effect(() => { if (ended) pending = true; });
  // The next message starts a reply of its own.
  $effect(() => { if (from === 'reply' && status) pending = true; });
  $effect(() => { if (status === 'running') outcome = ''; });
  $effect(() => {
    const active = signal;
    // The lines stay in place while the owner writes about them.
    if (!active || busy || !pending || comment) return;
    const timer = setTimeout(() => refresh(active), Math.max(0, nextRead - Date.now()));
    return () => clearTimeout(timer);
  });

  async function refresh(signal: AbortSignal) {
    pending = false;
    busy = true;
    nextRead = Date.now() + 2000;
    try {
      const data = await api<ProjectChanges>(request!, 'GET', undefined, controlTimeout(signal));
      if (signal.aborted) return;
      if (comment) { pending = true; return; }
      if (!files.length && data.files.length && data.files.length <= 4) expanded.add(data.files[0].path);
      result = data;
      onRead(!!data.noGit && !data.omitted);
      error = '';
    } catch (cause) {
      if (!signal.aborted && !unauthorized(cause)) { result = undefined; error = (cause as Error).message; }
    } finally { busy = false; }
  }

  async function undo() {
    if (undoing || !window.confirm('Undo the last reply’s file changes?\n\nFiles go back to how they were before it, and you can’t redo this. ' +
      'Files that changed later stay as they are. So do commits, installed packages and databases.')) return;
    undoing = true;
    outcome = '';
    reload.focus(); // The button goes away with the changes.
    try {
      outcome = (await api<{ message: string }>(`conversations/${chat.id}/changes/undo`, 'POST',
        { undo: result!.undo, workspaceRevision: chat.workspaceRevision ?? 0 }, AbortSignal.timeout(60_000))).message;
    } catch (cause) {
      if (!unauthorized(cause)) outcome = (cause as Error).message;
    } finally {
      undoing = false;
      nextRead = 0;
      pending = true;
    }
  }

  async function move() {
    moving = true;
    outcome = '';
    try {
      const { files } = await api<{ files: number }>(`settings/workspace/folders/${encodeURIComponent(chat.project!)}/move`, 'POST', undefined, AbortSignal.timeout(300_000));
      outcome = files ? `Moved ${files === 1 ? '1 file' : files + ' files'} to ${copy!.source}. Nothing is committed there yet.` : `${copy!.source} already has all changes.`;
    } catch (cause) {
      if (!unauthorized(cause)) outcome = (cause as Error).message;
    } finally { moving = false; }
  }

  async function remove() {
    if (!window.confirm(`Delete this separate copy?\n\nThis chat goes on in “${copy!.source}”. Changes that you didn’t move or commit are lost. ` +
      `Commits stay on the branch ${copy!.branch}.`)) return;
    deleting = true;
    outcome = '';
    try { await deleteCopy(); }
    finally { deleting = false; }
  }

  function highlight(lines: ProjectChanges['files'][number]['lines']) {
    const text = lines.map(line => visibleArguments(line[2].slice(1)).arguments);
    const marks: ReturnType<typeof changedSpan>[] = [];
    const signs = lines.map(line => line[2][0]).join('');
    for (const { index, 1: removed, 2: added } of signs.matchAll(/(-+)(\+*)/g)) {
      if (removed.length !== added.length) continue;
      for (let i = index, j = i + removed.length; i < index + removed.length; i++, j++)
        marks[i] = marks[j] = changedSpan(text[i], text[j]);
    }
    return { text, marks, first: signs.search(/[+-]/) };
  }

  type Lines = ProjectChanges['files'][number]['lines'];
  const lineName = ([old, next]: Lines[number]) => (old ? 'old line ' : 'new line ') + (old || next);
  function places(lines: Lines, from: number, to: number) {
    const [first, last] = [lines[Math.min(from, to)], lines[Math.max(from, to)]];
    if (first === last) return lineName(first);
    if (!first[0] === !last[0]) return lineName(first).replace('line', 'lines') + '–' + (last[0] || last[1]);
    return lineName(first) + ' to ' + lineName(last);
  }
  async function closeComment() {
    const { path, to } = comment!;
    comment = undefined;
    await tick();
    list.querySelectorAll<HTMLElement>('details')[files.findIndex(file => file.path === path)]?.querySelector<HTMLElement>(`[data-line="${to}"]`)?.focus();
  }
  function addComment(path: string, lines: Lines, text: string[]) {
    const { from, to } = comment!, first = Math.min(from, to), last = Math.max(from, to) + 1;
    const code = lines.slice(first, Math.min(last, first + 20)).map(([, , line], i) => line === '…' ? line : line[0] + text[first + i]).join('\n').slice(0, 2000);
    const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map(([run]) => run.length + 1)));
    review!(`In \`${path.replaceAll('`', '\\u0060')}\`, ${places(lines, from, to)}:\n\n${fence}diff\n${code}${last - first > 20 ? '\n…' : ''}\n${fence}\n\n${note.trim()}`, true);
    note = '';
    outcome = 'Added to your message.';
    void closeComment();
  }

  function moveLine(event: KeyboardEvent & { currentTarget: HTMLButtonElement }) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const next = event.key === 'ArrowUp' ? 'previousElementSibling' : 'nextElementSibling';
    for (let row = event.currentTarget.closest('tr')?.[next]; row; row = row[next]) {
      const button = row.querySelector('button');
      if (button) return button.focus();
    }
  }
</script>

{#snippet counts(plus: number, minus: number)}
  {#if plus}<span class="plus">+{plus}<span class="visually-hidden"> added</span></span>{/if}
  {#if minus}<span class="minus">−{minus}<span class="visually-hidden"> removed</span></span>{/if}
{/snippet}

<header>
  {#if chat.location === 'local' && !result?.noGit}
    <span class="select-wrap"><select bind:this={menu} aria-label="Changes to show" value={from} onchange={event => view = event.currentTarget.value as typeof view}>
      <option value="chat">In this chat</option>
      <option value="reply">Last reply</option>
      <option value="commit">Since last commit</option>
    </select></span>
  {:else if !result?.noGit}
    <span>Since last commit</span>
  {/if}
  {#if files.length}
    <button class="review" disabled={!review} aria-label="Ask for a review" title="Ask for a review"
      onclick={() => review?.(`Review the changes ${texts[from].review} for bugs and missing tests. Don’t edit any files.`)}><Icon name="chats"/>Review</button>
  {/if}
  {#if result?.undo && !chat.archived}
    <button disabled={undoing || status === 'running'} aria-label="Undo the last reply’s changes" title="Undo the last reply’s changes"
      onclick={undo}><Icon name="undo"/>Undo</button>
  {/if}
  <button class="dialog-close" bind:this={reload} aria-label="Refresh changes" title="Refresh changes" aria-disabled={busy || pending}
    onclick={() => { if (!busy) pending = true; }}><Icon name="refresh"/></button>
</header>
{#if copy}
  {const off = $derived(moving || deleting || undoing || status === 'running')}
  <div class="copy">
    <p>Separate copy of <strong>{copy.source}</strong> on the branch <code>{copy.branch}</code></p>
    <button disabled={off} onclick={move}>Move changes to {copy.source}</button>
    <button disabled={off} onclick={remove}>Delete copy</button>
  </div>
{/if}
{#if result && !result.noGit && !chat.archived && status !== 'running'}
  <Commit {chat} changes={result} named={!!copy} disabled={undoing || moving || deleting} report={(text, changed) => {
    outcome = text;
    if (changed) { nextRead = 0; pending = true; }
  }}/>
{/if}
<p class="outcome" role="status">{undoing ? 'Undoing the changes…' : moving ? 'Moving the changes…' : deleting ? 'Deleting the copy…' : outcome}</p>
<div class="files" bind:this={list}>
  {#if files.length > 1}
    <div class="total"><span>{files.length} files {result?.omitted ? 'shown' : 'changed'}</span>{@render counts(total('plus'), total('minus'))}</div>
  {/if}
  {#if result?.omitted && files.length}<p>Some changes are missing. {skipped}</p>{/if}
  {#each files as file (file.path)}
    {const path = $derived(visibleArguments(JSON.stringify(file.path).slice(1,-1)).arguments)}
    {const start = $derived(path.lastIndexOf('/') + 1)}
    <details open={expanded.has(file.path)} ontoggle={e => {
      if (e.currentTarget.open) return expanded.add(file.path);
      expanded.delete(file.path);
      if (comment?.path === file.path) comment = undefined;
    }}>
      <summary class="activity-heading">
        <span class="caret"><Icon name="chevron"/></span>
        <code class="exact" title={path}>
          {#if start}<span class="folder">
            {#each path.slice(0, start - 1).split('/') as part}{part}/<wbr/>{/each}
          </span>{/if}<span>{path.slice(start)}</span>
        </code>
        {#if file.binary}<span>Binary</span>{:else}{@render counts(file.plus, file.minus)}{/if}
      </summary>
      {#if !file.lines.length}<p>{file.binary ? 'Binary file. No preview.' : 'No lines changed.'}</p>
      {:else if expanded.has(file.path)}
        {const diff = $derived(highlight(file.lines))}
        {const chosen = $derived(comment?.path === file.path ? comment : undefined)}
        {const last = $derived(chosen && Math.max(chosen.from, chosen.to))}
        <table aria-label="Changed lines">
          <thead class="visually-hidden"><tr><th>Old</th><th>New</th><th>Change</th><th>Code</th></tr></thead>
          <tbody>
            {#each file.lines as [old, next, text], i}
              {#if text === '…'}
                <tr class="gap"><td colspan="4"><Icon name="dots"/><span class="visually-hidden">Unchanged lines</span></td></tr>
              {:else}
                {const part = $derived(diff.marks[i])}
                <tr class={{ plus: text[0] === '+', minus: text[0] === '-', chosen: chosen && i <= last! && i >= Math.min(chosen.from, chosen.to) }}>
                  {#if text[0] === '+' || text[0] === '-'}
                    {const label = $derived('Comment on ' + lineName([old, next, text]))}
                    <td colspan="2">
                      <button disabled={!review} title={label} aria-label={label} data-line={i} tabindex={i === (chosen?.to ?? diff.first) ? 0 : -1}
                        onkeydown={moveLine} onclick={() => { outcome = ''; comment = { path: file.path, from: chosen?.from ?? i, to: i }; }}>
                        <span>{old || ''}</span><span>{next || ''}</span>
                      </button>
                    </td>
                  {:else}
                    <td>{old || ''}</td><td>{next || ''}</td>
                  {/if}
                  <td>{text[0]}</td>
                  <td class="exact">{#if part}{part.prefix}<mark>{old ? part.find : part.insert}</mark>{part.suffix}{:else}{diff.text[i]}{/if}</td>
                </tr>
                {#if chosen && i === last}
                  <tr><td colspan="4"><LineComment place={places(file.lines, chosen.from, chosen.to)} bind:text={note} disabled={!review}
                    add={() => addComment(path, file.lines, diff.text)} close={closeComment}/></td></tr>
                {/if}
              {/if}
            {/each}
          </tbody>
        </table>
      {/if}
      {#if file.plus || !file.minus}<button class="open-file" onclick={() => openFile({ path: file.path })}>Open file</button>{/if}
    </details>
  {:else}
    <div class={['empty', { loading: !result && !error }]} role="status">
      <Icon name={error ? 'refresh' : result?.noGit ? 'folder' : 'changes'}/>
      <strong>{title}</strong>
      {#if detail}<p>{detail}</p>{/if}
      {#if error}
        <button disabled={pending || busy} onclick={() => { reload.focus(); pending = true; }}>Try again</button>
      {:else if result?.unavailable && menu && !newChat}
        <button onclick={() => { menu?.focus(); view = 'commit'; }}>Show since last commit</button>
      {/if}
    </div>
  {/each}
</div>

<style>
  header, .total, summary { display:flex; align-items:center; gap:.5rem; }
  header { flex:none; min-height:44px; gap:.25rem; padding:.25rem .5rem; border-bottom:1px solid var(--line); font-size:.8125rem; }
  header > span { flex:none; margin-right:auto; }
  header > span:not(.select-wrap) { padding-left:.5rem; color:var(--muted); }
  header button, select { flex:none; min-height:34px; padding:0 .5rem; border:0; border-radius:var(--radius-sm);
    cursor:pointer; font:inherit; color:inherit; background:transparent; outline-offset:-2px; }
  select { field-sizing:content; font-weight:500; }
  select:hover, summary:hover { background:var(--tint); }
  option { background:var(--pilot-background); color:var(--pilot-foreground); }
  header button:not(.dialog-close) { display:flex; align-items:center; gap:.4rem; }
  .review { color:var(--accent-text); font-weight:600; }
  .copy { display:flex; flex:none; flex-wrap:wrap; gap:.4rem; padding:.6rem 1rem .7rem; border-bottom:1px solid var(--line); background:var(--sidebar); font-size:.8125rem; }
  .copy p { flex-basis:100%; margin:0; }
  .copy strong { color:var(--pilot-foreground); font-weight:600; }
  .copy code { display:inline; font-size:.78rem; font-weight:400; }
  .copy button { max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:.8rem; }
  .outcome { flex:none; max-height:30%; overflow:auto; margin:0; padding:.6rem 1rem; border-bottom:1px solid var(--line); white-space:pre-line; }
  .open-file { margin:.4rem 1rem .6rem; font-size:.78rem; }
  .outcome:empty { padding:0; border:0; }
  .dialog-close { min-width:34px; color:var(--muted); }
  header > :only-child { margin-left:auto; }
  .files { overflow:auto; overscroll-behavior:contain; scroll-padding-top:6rem; font-variant-numeric:tabular-nums; }
  .total { padding:.75rem 1rem .5rem; font-size:.78rem; font-weight:500; color:var(--muted); }
  .total > :first-child { margin-right:auto; }
  p { margin:1rem; font-size:.8125rem; line-height:1.55; color:var(--muted); overflow-wrap:anywhere; }
  .empty { margin:clamp(1rem,16vh,9rem) auto 0; padding:1rem; max-width:21rem; text-align:center; text-wrap:balance; }
  .empty :global(svg) { display:block; margin:0 auto 1rem; width:2.25rem; height:2.25rem; stroke-width:1.35; color:var(--accent-text); }
  .empty strong { font-size:1rem; font-weight:600; }
  .empty p { margin:.4rem 0 0; }
  .empty button { margin-top:1rem; font-size:.8125rem; }
  .loading { transition:opacity 0s .3s; }
  @starting-style { .loading { opacity:0; } }
  details { border:0; border-bottom:1px solid var(--line); border-radius:0; margin:0; padding:0; background:transparent; }
  summary { min-height:44px; padding:.65rem 1rem .65rem .875rem; list-style:none; color:var(--muted); cursor:pointer; }
  details[open] > summary { background:var(--sidebar); border-bottom:1px solid var(--line); }
  @media (min-height:32rem) { details[open] > summary { position:sticky; top:0; z-index:1; } }
  code { display:flex; flex-direction:column-reverse; min-width:0; margin-right:auto; gap:.1rem; white-space:break-spaces;
    font-size:.8125rem; line-height:1.45; font-weight:500; color:var(--pilot-foreground); overflow-wrap:anywhere; }
  .folder { font:400 .75rem/1.4 var(--pilot-font); color:var(--muted); text-wrap:balance; }
  .plus { --tone:var(--syntax-green); color:var(--tone); }
  .minus { --tone:var(--danger); color:var(--tone); }
  :is(summary,.total) :is(.plus,.minus) { flex:none; font:500 .75rem/1.5 var(--pilot-font-mono); }
  mark { background:color-mix(in srgb,var(--tone) 16%,transparent); color:inherit; font-weight:650; }
  table { width:100%; border-collapse:collapse; background:var(--pilot-background); font:.78rem/1.65 var(--pilot-font-mono); }
  tr:is(.plus,.minus) { background:color-mix(in srgb,currentColor 8%,transparent); }
  .chosen :is(td:first-child,td button) { box-shadow:inset 3px 0 var(--pilot-accent); }
  td { padding:0 .4em; vertical-align:top; }
  td:nth-last-child(n+3) { text-align:right; color:var(--muted); user-select:none; }
  td[colspan] { padding:0; }
  td button { display:grid; grid-template-columns:1fr 1fr; width:100%; min-width:4.5em; text-align:right; color:var(--tone);
    background:transparent; padding:0; border:0; outline-offset:-2px; }
  td button:is(:hover,:focus-visible) { text-decoration:underline; text-underline-offset:.2em; }
  td button span { padding:0 .4em; }
  td:last-child { width:100%; white-space:break-spaces; overflow-wrap:anywhere; tab-size:2; color:var(--pilot-foreground); }
  .gap td { text-align:center; color:var(--muted); background:var(--sidebar); }
  .gap :global(svg) { display:block; margin:auto; }
  @media (pointer:coarse), (max-width:760px) {
    header :is(button,select), .empty button { min-width:44px; min-height:44px; }
    td button { min-height:28px; }
  }
</style>
