<script lang="ts">
  import { getAbortSignal, tick } from 'svelte';
  import type { ChatFile, ChatFiles, ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
  import { api, apiPath, getUnauthorizedHandler } from './api';
  import { chatTime } from './dates';
  import { now, relativeTime } from './MessageActions.svelte';
  import { previewNotice } from './WebArtifact.svelte';
  import Icon from './Icon.svelte';

  let { chat, selected = $bindable(), show }: {
    chat?: ConversationSnapshot; selected?: ChatFile; show: (file: ChatFile) => void;
  } = $props();
  const unauthorized = getUnauthorizedHandler(), notice = $props.id();
  let files = $state.raw<ChatFile[]>([]), before = $state<string>(), error = $state('');
  let read = $state.raw<{ id: string; before?: string }>(), busy = $state(false);
  const chatId = $derived(chat?.id);
  const key = (file: ChatFile) => 'artifact' in file ? file.artifact.id : file.messageId + ':' + file.index;

  // Keyed by chat. Remember a publication even if later tool rounds push it out of the live window.
  let newest: number | undefined, pending = false, paged = false;
  $effect(() => {
    if (!chat) return;
    const latest = Math.max(0, ...chat.messages.map(m => m.artifact || m.attachments?.length ? parseInt(m.id) : 0),
      ...chat.delegations?.map(task => Number(task.artifacts?.at(-1)?.id ?? 0)) ?? []);
    if (newest === undefined) read = { id: chat.id };
    else if (latest > newest) pending = true;
    newest = Math.max(newest ?? 0, latest);
    if (pending && chat.status !== 'running') { read = { id: chat.id }; pending = false; }
  });

  $effect(() => {
    if (!read) return;
    const { id, before: cursor } = read, signal = getAbortSignal();
    busy = true;
    error = '';
    api<ChatFiles>('conversations/' + id + '/files' + (cursor ? '?before=' + cursor : ''), 'GET', undefined, signal).then(page => {
      if (signal.aborted) return;
      const merged = new Map(files.map(file => [key(file), file]));
      for (const file of page.files) merged.set(key(file), file);
      files = [...merged.values()].sort((a, b) => parseInt(key(b)) - parseInt(key(a)));
      if (cursor) paged = true;
      if (cursor || !paged) before = page.before;
    }).catch(cause => { if (!signal.aborted && !unauthorized(cause)) error = cause.message; })
      .finally(() => { if (!signal.aborted) busy = false; });
  });

  function describe(file: ChatFile) {
    if ('attachment' in file) {
      const { attachment: item } = file;
      return 'id' in item ? { name: item.name, kind: item.mimeType === 'application/pdf' ? 'PDF' : 'Image', url: apiPath('uploads/' + encodeURIComponent(item.id)) }
        : { name: item.name, kind: 'Text' };
    }
    const { id, title: name, kind } = file.artifact;
    const path = apiPath(`conversations/${chatId}/artifacts/${id}`);
    return { name, url: path + '/download', preview: !kind ? path + '/preview' : undefined,
      kind: !kind ? 'HTML page' : /\.pdf$/i.test(name) ? 'PDF' : /\.(png|jpe?g|gif|webp)$/i.test(name) ? 'Image'
        : /\.(txt|md|csv|tsv|log|diff|patch|json|xml|ya?ml|toml|html?|css|[cm]?[jt]sx?|py|sh)$/i.test(name) ? 'Text' : 'File' };
  }
  let detail = $derived(selected && describe(selected));
  let content = $state<string>(), failed = $state(false);
  $effect(() => {
    content = undefined;
    failed = false;
    if (!detail?.url || !['PDF', 'Text'].includes(detail.kind)) return;
    const signal = getAbortSignal(), pdf = detail.kind === 'PDF';
    let blob: string | undefined;
    fetch(detail.url, { signal }).then(async res => {
      if (!res.ok) throw new Error();
      const body = pdf ? new Blob([await res.arrayBuffer()], { type: 'application/pdf' }) : await res.text();
      if (!signal.aborted) content = typeof body === 'string' ? body : blob = URL.createObjectURL(body);
    }).catch(() => { if (!signal.aborted) failed = true; });
    return () => { if (blob) URL.revokeObjectURL(blob); };
  });

  async function back() {
    const id = selected && key(selected);
    selected = undefined;
    await tick();
    document.getElementById('file-' + id)?.focus();
  }
</script>

{#snippet warning()}
  <p id={notice}>{previewNotice}</p>
{/snippet}
{#snippet jump(file: ChatFile)}
  <button class="jump-link" onclick={() => show(files.find(row => key(row) === key(file)) ?? file)}>Show in chat</button>
{/snippet}

{#if selected && detail}
  {const item = $derived(selected)}
  <!-- svelte-ignore a11y_no_static_element_interactions (Escape belongs to the whole detail.) -->
  <div class="viewer" onkeydown={e => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); void back(); } }}>
    <div class="bar">
      <button {@attach el => { el.focus(); }} onclick={back}>‹ Files</button>
      <strong title={detail.name}>{detail.name}</strong>
      {@render jump(item)}
      <a href={detail.url} download={detail.name} aria-describedby={detail.preview ? notice : undefined}>Download</a>
    </div>
    {#if detail.preview}
      {@render warning()}
      <iframe title={detail.name + ' preview'} src={detail.preview} sandbox="allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer"></iframe>
    {:else if detail.kind === 'Image'}
      <img src={detail.url} alt={detail.name}/>
    {:else if failed}
      <p>Could not load the preview. <a href={detail.url} target="_blank" rel="noopener noreferrer">Open original</a></p>
    {:else if content === undefined}<p>Loading…</p>
    {:else if detail.kind === 'PDF'}
      <object type="application/pdf" data={content} aria-label={detail.name}><a href={detail.url} target="_blank" rel="noopener noreferrer">Open original</a></object>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable preview needs keyboard focus.) -->
      <pre tabindex="0">{content}</pre>
    {/if}
  </div>
{:else}
  {#if files.some(file => 'artifact' in file && !file.artifact.kind)}{@render warning()}{/if}
  {#each files as file (key(file))}
    {const info = $derived(describe(file))}
    {#snippet label()}
      <Icon name={'artifact' in file ? 'page' : 'paperclip'}/>
      <span><bdi title={info.name}>{info.name}</bdi><small>{info.kind} · {'artifact' in file ? file.artifact.revises ? 'Updated by Pilot' : 'From Pilot' : 'Attached by you'}</small></span>
      {#if file.timestamp}<small title={chatTime.format(file.timestamp)}>{relativeTime(file.timestamp, $now)}</small>{/if}
    {/snippet}
    <div class="row">
      {#if info.kind === 'File' || (info.kind === 'PDF' && !navigator.pdfViewerEnabled)}
        <a id={'file-' + key(file)} href={info.url} target="_blank" rel="noopener noreferrer" download={info.kind === 'File'}>{@render label()}</a>
      {:else}
        <button id={'file-' + key(file)} aria-describedby={info.preview ? notice : undefined} onclick={() => info.url ? selected = file : show(file)}>{@render label()}</button>
      {/if}
      {@render jump(file)}
    </div>
  {/each}
  {#if error}<p role="alert">{error} <button onclick={() => read = { ...read! }}>Retry</button></p>
  {:else if busy}<p role="status">Loading files…</p>
  {:else if before}<p><button onclick={() => read = { id: chat!.id, before }}>Look further back</button></p>
  {:else if !files.length}<p>Files and pages from this chat appear here.</p>{/if}
{/if}

<style>
  .viewer { height:100%; display:flex; flex-direction:column; }
  .row, .bar { display:flex; align-items:center; gap:.5rem; padding:0 .75rem; font-size:.8125rem; }
  .bar { flex-wrap:wrap; border-bottom:1px solid var(--line); }
  .bar strong { flex:1 1 4em; }
  button, a { display:inline-flex; align-items:center; min-height:var(--composer-control); padding:.3rem; text-align:start; }
  .bar button, .row button, .row a { background:none; border:0; text-decoration:none; color:inherit; }
  .row > :first-child { flex:1; min-width:0; gap:.5rem; padding-block:.55rem; }
  .row:hover { background:var(--tint); }
  .row span { flex:1; min-width:0; }
  bdi, strong { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .jump-link, small, p { color:var(--muted); font-size:.75rem; }
  small { display:block; margin-top:.15rem; }
  p { padding:.6rem 1rem; line-height:1.5; }
  a { color:var(--accent-text); }
  iframe, img, object, pre { width:100%; flex:1; min-height:8rem; border:0; }
  iframe { background:white; color-scheme:light; }
  img { object-fit:contain; }
  pre { overflow:auto; margin:0; padding:1rem; white-space:pre-wrap; overflow-wrap:anywhere; }
  :global(body:has(.divider.dragging)) :is(iframe, object) { pointer-events:none; }
  @media (max-width:960px), (pointer:coarse) { a, button { min-height:44px; } }
</style>
