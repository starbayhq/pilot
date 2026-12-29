<script lang="ts">
  import { getAbortSignal } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { visibleArguments, type ConversationSnapshot, type ProjectChanges } from '@starbayhq/pilot-core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { changedSpan } from './approval-text';
  import Icon from './Icon.svelte';

  let { url, chat, visible, review }: {
    url: string; chat: ConversationSnapshot; visible: boolean; review?: () => void;
  } = $props();
  const unauthorized = getUnauthorizedHandler();
  const expanded = new SvelteSet<string>();
  let result = $state.raw<ProjectChanges>(), error = $state('');
  let pending = $state(true), busy = $state(false), nextRead = 0;
  const signal = $derived(visible ? getAbortSignal() : undefined);
  const step = $derived(chat.messages.findLast(m => m.role === 'tool' && /^(edit|write|bash|bash_background|powershell|git_clone)$/.test(m.name ?? ''))?.id);
  const ended = $derived(chat.status !== 'running' && chat.messages.at(-1)?.id);
  $effect(() => { void step; if (visible) pending = true; });
  $effect(() => { if (ended) pending = true; });
  $effect(() => {
    const active = signal;
    if (!active || busy || !pending) return;
    const timer = setTimeout(() => refresh(active), Math.max(0, nextRead - Date.now()));
    return () => clearTimeout(timer);
  });

  async function refresh(signal: AbortSignal) {
    pending = false;
    busy = true;
    nextRead = Date.now() + 2000;
    try {
      const data = await api<ProjectChanges>(url, 'GET', undefined, signal);
      if (signal.aborted) return;
      if (!result?.files.length && data.files.length && data.files.length <= 4) expanded.add(data.files[0].path);
      result = data;
      error = '';
    } catch (cause) {
      if (!signal.aborted && !unauthorized(cause)) { result = undefined; error = (cause as Error).message; }
    } finally { busy = false; }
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
    return { text, marks };
  }
</script>

<header>
  {#if result?.files.length}
    <button disabled={!review} onclick={review}>Ask for a review</button>
  {/if}
  <button class="dialog-close" aria-label="Refresh changes" title="Refresh changes" disabled={busy || pending} onclick={() => pending = true}><Icon name="refresh"/></button>
</header>
<div class="files">
  {#if error}<p role="status">{error}</p>
  {:else if !result}<p role="status">Checking for changes…</p>
  {:else if result.noGit}<p>This project isn’t a Git repository.</p>
  {:else if result.omitted}<p>Some changes are missing. Pilot skips hidden files and links, and limits the number and size of files.</p>
  {:else if !result.files.length}<p>Nothing changed since the last commit.</p>{/if}
  {#each result?.files ?? [] as file (file.path)}
    <details open={expanded.has(file.path)} ontoggle={e => e.currentTarget.open ? expanded.add(file.path) : expanded.delete(file.path)}>
      <summary class="activity-heading">
        <span class="caret"><Icon name="chevron"/></span>
        <code class="exact">{visibleArguments(JSON.stringify(file.path).slice(1,-1)).arguments}</code>
        {#if file.binary}Binary{:else}
          <span class="plus">+{file.plus}<span class="visually-hidden"> added</span></span>
          <span class="minus">−{file.minus}<span class="visually-hidden"> removed</span></span>
        {/if}
      </summary>
      {#if !file.lines.length}<p>{file.binary ? 'Binary file. No preview.' : 'No lines changed.'}</p>
      {:else if expanded.has(file.path)}
        {const diff = $derived(highlight(file.lines))}
        <table aria-label="Changed lines">
          <thead class="visually-hidden"><tr><th>Old</th><th>New</th><th>Change</th><th>Code</th></tr></thead>
          <tbody>
            {#each file.lines as [old, next, text], i}
              {const part = $derived(diff.marks[i])}
              <tr class={{ plus: text[0] === '+', minus: text[0] === '-' }}>
                <td>{old || ''}</td><td>{next || ''}</td><td>{text[0]}</td>
                <td class="exact">{#if part}{part.prefix}<mark>{old ? part.find : part.insert}</mark>{part.suffix}{:else}{diff.text[i]}{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </details>
  {/each}
</div>

<style>
  header { display:flex; align-items:center; min-height:42px; padding:0 .5rem; border-bottom:1px solid var(--line); }
  header button { font-size:.8125rem; min-height:32px; }
  .dialog-close { margin-left:auto; color:var(--muted); }
  .files { overflow:auto; overscroll-behavior:contain; }
  @media (pointer:coarse), (max-width:760px) { header button { min-width:44px; min-height:44px; } }
  p { margin:1rem; font-size:.85rem; color:var(--muted); }
  details { border:0; border-bottom:1px solid var(--line); border-radius:0; margin:0; padding:0; }
  summary { display:flex; align-items:center; gap:.5rem; min-height:44px; padding:.4rem 1rem; list-style:none; font-variant-numeric:tabular-nums; }
  code { min-width:0; margin-right:auto; white-space:break-spaces; overflow-wrap:anywhere; }
  .plus { --tone:var(--syntax-green); color:var(--tone); }
  .minus { --tone:var(--danger); color:var(--tone); }
  mark { background:color-mix(in srgb,var(--tone) 18%,transparent); color:inherit; font-weight:650; }
  table { width:100%; border-collapse:collapse; background:var(--pilot-background); font: .78rem/1.65 var(--pilot-font-mono); }
  tr:is(.plus,.minus) { background:color-mix(in srgb,currentColor 12%,transparent); }
  td { padding:0 .4em; vertical-align:top; }
  td:nth-child(-n+2) { text-align:right; color:var(--muted); user-select:none; }
  td:last-child { width:100%; white-space:break-spaces; overflow-wrap:anywhere; tab-size:2; color:var(--pilot-foreground); }
</style>
