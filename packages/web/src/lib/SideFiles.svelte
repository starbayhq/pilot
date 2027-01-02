<script lang="ts">
  import { getAbortSignal, tick } from 'svelte';
  import type { Transcript } from './transcript.svelte';
  import { chatNotes, chatSources, visibleArguments, type ChatFile, type ChatFiles, type ChatNote, type ChatSource, type ConversationSnapshot, type WebArtifactRef, type WebSource } from '@starbayhq/pilot-core/contracts';
  import { readText } from './attachments';
  import { fileFinder } from './mentions';
  import { excerpt } from './tool-summary';
  import { api, apiPath, getUnauthorizedHandler } from './api';
  import { chatTime } from './dates';
  import { now, relativeTime } from './MessageActions.svelte';
  import { previewNotice } from './WebArtifact.svelte';
  import Icon from './Icon.svelte';

  let { transcript, modal, logbook, show }: { transcript: Transcript; modal: boolean; logbook: boolean; show: (file: ChatFile | ChatSource) => void } = $props();
  /** A file of the project, which no message has to hold. */
  type Opened = { path: string };
  const { id: chatId, messages, delegations, status, location, project, workspaceUnavailable } = $derived<Partial<ConversationSnapshot>>(transcript.snapshot ?? {});
  let selected = $state.raw<ChatFile | Opened>(), answer = $state.raw<ChatSource[]>();
  let direct = false;
  export function open(target: WebArtifactRef | ChatSource[] | Opened) {
    direct = true;
    answer = Array.isArray(target) ? target : undefined;
    selected = Array.isArray(target) ? undefined : 'path' in target ? target : { artifact: target, messageId: target.id + '.0' };
  }
  export function beforeLeave(escape: boolean) {
    if (!escape || (!selected && !answer) || (direct && modal)) return true;
    void back();
    return false;
  }
  const unauthorized = getUnauthorizedHandler(), notice = $props.id();
  const newTab = notice + '-tab';
  let files = $state.raw<ChatFile[]>([]), before = $state<string>(), error = $state('');
  let pages = $state.raw<ChatFiles & { from: number }>();
  let topics = $state.raw<WebSource[]>([]);
  // A long run moves the loaded messages on. Then look again instead of leaving out the answers in between.
  const older = $derived(pages && pages.from >= (transcript.tailBefore ?? 0) ? pages : undefined);
  const sourceBefore = $derived(older ? older.before : transcript.tailBefore ? transcript.tailBefore + '.0' : undefined);
  const groups = $derived.by(() => {
    if (answer) return answer.map(source => ({ source, refs: [] }));
    const loaded = transcript.rows.toReversed().flatMap(row =>
      row.role === 'assistant' && row.sources ? chatSources(row.id, row.sources) : []);
    // A jump or a history read can load an answer that was also on a sources page.
    const seen = new Set(loaded.map(source => source.messageId));
    for (const source of older?.sources ?? []) if (!seen.has(source.messageId)) loaded.push(source);
    loaded.sort((a, b) => parseInt(b.messageId) - parseInt(a.messageId));
    const cited = Map.groupBy(loaded, source => source.url);
    return [...Array.from(cited.values(), refs => ({ source: refs[0], refs })),
      ...topics.filter(topic => !cited.has(topic.url)).map(source => ({ source, refs: [] }))];
  });
  let notes = $state.raw<ChatNote[]>([]);
  const openLogbook = apiPath('extensions/mcp.logbook/open');
  let read = $state.raw<{ id: string; before?: string; sources?: boolean }>(), busy = $state(false);
  const key = (file: ChatFile | Opened) => 'path' in file ? 'project' : 'artifact' in file ? file.artifact.id : file.messageId + ':' + file.index;

  // Tasks can hand back a page after the parent has already published a newer one.
  const seen = new Set<string>(), publications = new Set<string>();
  let pending = false, paged = false;
  $effect(() => {
    if (!chatId || !messages) return;
    const count = seen.size, published = publications.size;
    if (logbook) for (const m of messages) {
      if (m.role === 'tool' && !m.failed && /^mcp__logbook__(write|edit|read)$/.test(m.name ?? '')) seen.add(m.id);
    }
    const newNote = seen.size > count;
    for (const m of messages) {
      if (m.artifact) publications.add(m.artifact.id);
      else if (m.attachments?.length || m.name?.endsWith('__discourse_read_topic')) seen.add(m.id);
    }
    for (const task of delegations ?? []) if (task.artifacts?.length) publications.add(task.artifacts.at(-1)!.id);
    const newFile = publications.size > published;
    if (newFile || seen.size > count) pending = true;
    if (!read || newNote || (newFile && files.length === 1) || (pending && status !== 'running')) { read = { id: chatId }; pending = false; }
  });

  $effect(() => {
    if (!read) return;
    const { id, before: cursor, sources } = read, signal = getAbortSignal();
    const query = cursor ? (sources ? '?sources=1&before=' : '?before=') + cursor : '';
    busy = true;
    error = '';
    api<ChatFiles>('conversations/' + id + '/files' + query, 'GET', undefined, signal).then(page => {
      if (signal.aborted) return;
      if (page.topics?.length) {
        const incoming = page.topics.map(({ url, title }) => ({ url, title: excerpt(title ?? '') }));
        const merged = cursor ? [...topics, ...incoming] : [...incoming, ...topics];
        topics = [...Map.groupBy(merged, topic => topic.url).values()].map(group => group[0]);
      }
      if (page.sources) {
        pages = { ...page, from: older?.from ?? parseInt(cursor!), sources: [...(older?.sources ?? []), ...page.sources] };
        return;
      }
      if (page.notes) notes = chatNotes([...page.notes, ...notes]);
      const merged = new Map(files.map(file => [key(file), file]));
      for (const file of page.files) merged.set(key(file), file);
      files = [...merged.values()].sort((a, b) => parseInt(key(b)) - parseInt(key(a)));
      if (cursor) paged = true;
      if (cursor || !paged) before = page.before;
    }).catch(cause => { if (!signal.aborted && !unauthorized(cause)) error = cause.message; })
      .finally(() => { if (!signal.aborted) busy = false; });
  });

  const findFiles = $derived(location && location !== 'none' && !workspaceUnavailable ? fileFinder(location, project) : undefined);
  let search = $state(''), found = $state.raw<string[]>();
  $effect(() => {
    const query = search.trim();
    if (!query || !findFiles) { found = undefined; return; }
    const signal = getAbortSignal();
    findFiles(query, signal).then(paths => { if (!signal.aborted) found = paths; }, cause => { if (!signal.aborted && !unauthorized(cause)) found = []; });
  });
  const kindOf = (name: string) => /\.pdf$/i.test(name) ? 'PDF' : /\.(png|jpe?g|gif|webp)$/i.test(name) ? 'Image'
    : /\.(txt|md|csv|tsv|log|diff|patch|json|xml|ya?ml|toml|html?|css|[cm]?[jt]sx?|py|sh)$/i.test(name) ? 'Text' : 'File';
  function describe(file: ChatFile | Opened) {
    if ('path' in file) {
      const { path } = file, kind = kindOf(path);
      return { name: path, kind: kind === 'PDF' ? 'File' : kind, url: apiPath('settings/workspace/file?' + new URLSearchParams({ location: location!, ...(project && { project }), path })) };
    }
    if ('attachment' in file) {
      const { attachment: item } = file;
      return 'id' in item ? { name: item.name, kind: item.mimeType === 'application/pdf' ? 'PDF' : item.mimeType === 'text/plain' ? 'Text' : 'Image', url: apiPath('uploads/' + encodeURIComponent(item.id)) }
        : { name: item.name, kind: 'Text' };
    }
    const { id, title: name, kind } = file.artifact;
    const path = apiPath(`conversations/${chatId}/artifacts/${id}`);
    return { name, url: path + '/download', preview: !kind ? path + '/preview' : undefined,
      kind: !kind ? 'HTML page' : kindOf(name) };
  }
  const detail = $derived(selected && describe(selected));
  // Preview a lone text file in the list. Interactive pages still require a click.
  const candidate = $derived(detail ?? (!answer && files.length === 1 ? describe(files[0]) : undefined));
  const url = $derived(candidate?.url), kind = $derived(candidate?.kind), name = $derived(candidate?.name);
  let content = $state<string>(), failed = $state<'binary' | 'load'>(), retry = $state(0);
  $effect(() => {
    void retry;
    content = undefined;
    failed = undefined;
    if (!url || !name || (kind !== 'Text' && kind !== 'File')) return;
    const signal = getAbortSignal();
    fetch(url, { signal }).then(async res => {
      if (!res.ok) throw new Error();
      const bytes = await res.arrayBuffer();
      const text = await readText(bytes, name).catch(() => undefined);
      if (signal.aborted) return;
      if (text === undefined) failed = 'binary';
      else content = visibleArguments(text.replaceAll('\r\n', '\n')).arguments;
    }).catch(() => { if (!signal.aborted) failed = 'load'; });
  });

  // A page can take the focus by itself and read what is typed next. While a text field has the focus, the frame is
  // inert, so that a click in it first lands here. Focus that gets there all the same was taken by the page.
  let typing = $state<HTMLElement>();
  function watchTyping({ target }: Event) {
    typing = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement ? target : undefined;
  }
  function guardTyping() {
    if (!typing || !detail?.preview || !(document.activeElement instanceof HTMLIFrameElement)) return;
    selected = undefined;
    error = 'Pilot closed the page because it took the keyboard while you were typing.';
    typing.focus({ preventScroll: true });
  }

  async function back() {
    const id = selected ? 'file-' + key(selected) : 'sources';
    direct = false;
    selected = answer = undefined;
    await tick();
    document.getElementById(id)?.focus();
  }
</script>

<svelte:window onfocusin={watchTyping} onpointerdown={watchTyping} onblur={guardTyping}/>
{#snippet warning()}
  <p id={notice}>{previewNotice}</p>
{/snippet}
{#snippet jump(file: ChatFile)}
  <button class="jump-link" aria-describedby={'file-name-' + key(file)} onclick={() => show(files.find(row => key(row) === key(file)) ?? file)}>Show in chat</button>
{/snippet}

{#if selected && detail}
  {const item = $derived(selected)}
  <div class="viewer">
    <div class="bar">
      <button {@attach el => { el.focus(); }} onclick={back}>‹ Files</button>
      <strong id={'file-name-' + key(item)} title={detail.name}>{detail.name}</strong>
      {#if !('path' in item)}{@render jump(item)}{/if}
      <a href={detail.url} download={detail.name} aria-describedby={detail.preview ? notice : undefined}>Download</a>
    </div>
    {#if detail.preview}
      {@render warning()}
      <iframe inert={!!typing} title={detail.name + ' preview'} src={detail.preview} sandbox="allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer"></iframe>
    {:else if detail.kind === 'Image' && !failed}
      <img src={detail.url} alt={detail.name} onerror={() => failed = 'load'}/>
    {:else if failed === 'binary'}
      <p>No text preview available. Download the file to open it.</p>
    {:else if failed && detail.kind !== 'Image'}
      <p role="alert">Could not load the preview. <button onclick={() => retry++}>Retry</button></p>
    {:else if failed}
      <p>Could not load the preview. <a href={detail.url} target="_blank" rel="noopener noreferrer" aria-describedby={newTab}>Open original</a></p>
    {:else if content === undefined}<p>Loading…</p>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable preview needs keyboard focus.) -->
      <pre tabindex="0">{content}</pre>
    {/if}
  </div>
{:else if answer}
  <div class="bar">
    <button {@attach el => { el.focus(); }} onclick={back}>‹ Files</button>
    <button class="jump-link" onclick={() => show(answer![0])}>Show in chat</button>
  </div>
{:else}
  {#if findFiles}
    <input type="search" id="file-project" aria-label="Open a project file" placeholder="Open a project file…" autocomplete="off" spellcheck="false" bind:value={search}
      onkeydown={event => { if (event.key === 'Enter' && found?.length) { event.preventDefault(); selected = { path: found[0] }; } }}/>
    {#each found as path (path)}
      <div class="row"><button onclick={() => selected = { path }}><Icon name="page"/><span><strong>{path.slice(path.lastIndexOf('/') + 1)}</strong><small>{path.slice(0, path.lastIndexOf('/') + 1)}</small></span></button></div>
    {:else}{#if found}<p role="status">No file has this name. Pilot leaves out hidden and ignored files.</p>{/if}{/each}
  {/if}
  {#if files.some(file => 'artifact' in file && !file.artifact.kind)}{@render warning()}{/if}
  {#if files.length}<h2>Files in this chat</h2>{/if}
  {#each files as file (key(file))}
    {const info = $derived(describe(file))}
    {#snippet label()}
      <Icon name={info.kind === 'PDF' ? 'external' : 'artifact' in file ? 'page' : 'paperclip'}/>
      <span><strong id={'file-name-' + key(file)} dir="auto" title={info.name}>{info.name}</strong>
        <small title={file.timestamp ? chatTime.format(file.timestamp) : undefined}>
          {info.kind === 'File' && content !== undefined ? 'Text' : info.kind} · {'artifact' in file ? file.artifact.revises ? 'Updated by Pilot' : 'From Pilot' : 'Attached by you'}{file.timestamp ? ' · ' + relativeTime(file.timestamp, $now) : ''}
        </small>
      </span>
    {/snippet}
    <div class="row">
      <!-- A link in Chrome's PDF viewer can replace the tab that embeds it. -->
      {#if info.kind === 'PDF'}
        <a id={'file-' + key(file)} href={info.url} target="_blank" rel="noopener noreferrer" aria-describedby={newTab}>{@render label()}</a>
      {:else}
        <button id={'file-' + key(file)} aria-describedby={info.preview ? notice : undefined} onclick={() => info.url ? selected = file : show(file)}>{@render label()}</button>
      {/if}
      {#if files.length === 1 && info.url && (info.kind === 'File' || info.kind === 'Text')}
        <a href={info.url} download={info.name} aria-describedby={'file-name-' + key(file)}>Download</a>
      {/if}
      {@render jump(file)}
    </div>
    {#if files.length === 1 && content && content.length <= 1200 && content.split('\n').length <= 9}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (A long line can wrap past the preview height.) -->
      <pre class="sample" tabindex="0" aria-labelledby={'file-name-' + key(file)}>{content}</pre>
    {/if}
  {/each}
  {#if error}<p role="alert">{error} <button onclick={() => read = { ...read! }}>Retry</button></p>
  {:else if busy}<p role="status">{read?.sources ? 'Loading sources…' : 'Loading files…'}</p>
  {:else if before}<p><button onclick={() => read = { id: chatId!, before }}>Look further back</button></p>
  {:else if !files.length && !notes.length && !groups.length && !sourceBefore}<p>Attach a file to a message or ask Pilot to create one. Sources from replies also appear here.</p>{/if}
  {#if logbook}
    {#if notes.length}<h2>Notes in Logbook</h2>{/if}
    {#each notes as { path, saved, timestamp } (path)}
      {const [, folder, name] = $derived(/^(?:(.*)\/)?(.*?)(?:\.md)?$/.exec(path)!)}
      <div class="row">
        <a href={openLogbook + '?path=' + encodeURIComponent(path)} target="_blank" rel="noreferrer" aria-describedby={newTab}><Icon name="external"/>
          <span><strong dir="auto" title={name}>{name}</strong>
            <small title={chatTime.format(timestamp)}>{saved ? 'Saved' : 'Read'} by Pilot{folder ? ' · in ' + folder : ''} · {relativeTime(timestamp, $now)}</small>
          </span></a>
      </div>
    {/each}
  {/if}
{/if}
{#if !selected && (groups.length || sourceBefore)}
  {#if groups.length}<h2 id="sources" tabindex="-1">{answer ? 'Sources for this answer' : 'Sources'}</h2>{/if}
  {#each groups as { source, refs }, i}
    <div class="row citation">
      <a href={source.url} target="_blank" rel="noopener noreferrer" aria-describedby={newTab}>
        {#if answer}[{answer[i].number}]{/if}
        <span><bdi id={'source-' + i}>{source.title || source.url}</bdi><small dir="ltr">{new URL(source.url).host}</small></span>
      </a>
      {#each refs as ref}
        <button class="jump-link" aria-describedby={'source-' + i} onclick={() => show(ref)}>Show in chat [{ref.number}]</button>
      {/each}
    </div>
  {/each}
  {#if !answer && sourceBefore && !busy}<p><button onclick={() => read = { id: chatId!, before: sourceBefore, sources: true }}>Look for older sources</button></p>{/if}
{/if}

{#if logbook && !selected && !answer}
  <a class="logbook" href={openLogbook} target="_blank" rel="noreferrer" aria-describedby={newTab}>Open Logbook <Icon name="external"/></a>
{/if}
<span hidden id={newTab}>Opens in a new tab</span>

<style>
  h2 { font-size:.9375rem; margin:1rem 1rem .25rem; }
  .row.citation a { color:var(--accent-text); overflow-wrap:anywhere; line-height:1.4; font-variant-numeric:tabular-nums; }
  input { box-sizing:border-box; flex:none; width:auto; min-height:var(--composer-control,32px); margin:.75rem .75rem .25rem; padding:.35rem .6rem; border:1px solid var(--control-border); border-radius:var(--radius-sm);
    color:var(--pilot-foreground); background:var(--pilot-background); font:400 .8125rem/1.4 var(--pilot-font); }
  input:focus-visible { outline:2px solid var(--pilot-accent); outline-offset:1px; }
  .viewer { height:100%; display:flex; flex-direction:column; }
  .row, .bar { display:flex; align-items:center; gap:.5rem; padding:0 .75rem; font-size:.8125rem; }
  .row { flex-wrap:wrap; gap:0; }
  .row:has(a[download]) > :first-child { flex-basis:9rem; }
  .bar { min-height:42px; flex-wrap:wrap; border-bottom:1px solid var(--line); }
  .bar strong { flex:1 1 4em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  button, a { display:inline-flex; align-items:center; min-height:var(--composer-control,32px); padding:.3rem; text-align:start; }
  .bar :is(button,a), .row :is(button,a) { background:none; border:0; text-decoration:none; color:inherit; }
  .row > :first-child { flex:1 1 12rem; min-width:0; gap:.5rem; padding-block:.55rem; }
  .row:hover { background:var(--tint); }
  .jump-link { margin-left:auto; }
  .logbook { flex:none; margin-top:auto; border-top:1px solid var(--line); padding:.8rem 1rem; gap:.4rem; color:var(--muted); font-size:.8125rem; text-decoration:none; outline-offset:-2px; }
  .logbook:hover { background:var(--tint); }
  .sample { flex:none; width:auto; min-height:0; max-height:12rem; margin:.25rem 1rem; padding:.75rem; line-height:1.5; }
  .row span { flex:1; min-width:0; }
  .row strong { display:block; overflow-wrap:anywhere; }
  button.jump-link, small, p { color:var(--muted); font-size:.75rem; }
  small { display:block; margin-top:.15rem; overflow-wrap:anywhere; }
  p { padding:.6rem 1rem; line-height:1.5; }
  a { color:var(--accent-text); }
  iframe, img, pre { width:100%; flex:1; min-height:8rem; border:0; }
  iframe { background:white; color-scheme:light; }
  img { object-fit:contain; }
  pre { overflow:auto; margin:0; padding:1rem; white-space:pre-wrap; overflow-wrap:anywhere; }
  @media (max-width:960px), (pointer:coarse) { a, button, input { min-height:44px; min-width:44px; } input { font-size:1rem; } }
</style>
