<script lang="ts">
  import { getAbortSignal } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { visibleArguments, type ConversationSnapshot, type ProjectChanges } from '@starbayhq/pilot-core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { changedSpan } from './approval-text';
  import Icon from './Icon.svelte';

  let { url, chat, visible, review, onRead, view = $bindable() }: {
    url: string; chat: ConversationSnapshot; visible: boolean; onRead: (noGit: boolean) => void; view: 'commit' | 'reply' | 'chat'; review?: (text: string) => void;
  } = $props();
  const unauthorized = getUnauthorizedHandler();
  const skipped = 'Some changes are missing. Pilot skips hidden files and links, and limits the number and size of files.';
  const expanded = new SvelteSet<string>();
  let result = $state.raw<ProjectChanges>(), error = $state('');
  let pending = $state(true), busy = $state(false), nextRead = 0;
  // Only this machine keeps the project from before a reply or the chat.
  const choice = $derived(chat.location === 'local' && !result?.noGit);
  const from = $derived(chat.location === 'local' ? view : 'commit');
  const texts = {
    commit: { review: 'since the last commit', none: 'Nothing changed since the last commit.', missing: '' },
    chat: { review: 'made since this chat first changed a file', none: 'Every file is as it was before this chat changed anything.',
      missing: 'Pilot has no copy of the project from the start of this chat. It saves one before its first change.' },
    reply: { review: 'from your last reply', none: 'The last reply changed no files.', missing: 'Pilot has no copy of the project from before the last reply.' }
  };
  const request = $derived(visible ? url + (from === 'commit' ? '' : '&view=' + from) : undefined);
  // Changing the view abandons a read of the other one.
  const signal = $derived(request ? getAbortSignal() : undefined);
  const { messages, status } = $derived(chat);
  const step = $derived(messages.findLast(m => m.role === 'tool' && /^(edit|write|bash|bash_background|powershell|git_clone)$/.test(m.name ?? ''))?.id);
  const ended = $derived(status !== 'running' && messages.at(-1)?.id);
  $effect(() => { void step; if (visible) pending = true; });
  $effect(() => { if (ended) pending = true; });
  // The next message starts a reply of its own.
  $effect(() => { if (from === 'reply' && status) pending = true; });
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
      const data = await api<ProjectChanges>(request!, 'GET', undefined, signal);
      if (signal.aborted) return;
      if (!result?.files.length && data.files.length && data.files.length <= 4) expanded.add(data.files[0].path);
      result = data;
      onRead(!!data.noGit && !data.omitted);
      error = '';
    } catch (cause) {
      if (!signal.aborted && !unauthorized(cause)) { result = undefined; error = (cause as Error).message; }
    } finally { busy = false; }
  }

  function show(next: typeof view) {
    view = next;
    result = undefined;
    error = '';
    nextRead = 0;
    pending = true;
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

  function moveLine(event: KeyboardEvent & { currentTarget: HTMLButtonElement }) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const buttons = [...event.currentTarget.closest('table')!.querySelectorAll('button')];
    buttons[buttons.indexOf(event.currentTarget) + (event.key === 'ArrowUp' ? -1 : 1)]?.focus();
  }
</script>

{#snippet message()}
  {#if error}<p role="status">{error}</p>
  {:else if !result}<p role="status">Checking for changes…</p>
  {:else if result.noGit}<p>This project isn’t a Git repository.</p>
  {:else if result.unavailable}<p>{texts[from].missing}</p>
  {:else if !result.files.length}<p>{result.omitted ? skipped : texts[from].none}</p>
  {/if}
{/snippet}

<header class={{ empty: !choice && !result?.files.length }}>
  {#if choice}
    <span class="select-wrap"><select aria-label="Changes to show" value={from} onchange={event => show(event.currentTarget.value as typeof view)}>
      <option value="commit">Since last commit</option>
      <option value="chat">In this chat</option>
      <option value="reply">Last reply</option>
    </select></span>
  {/if}
  {#if !choice}{@render message()}{/if}
  {#if result?.files.length}
    <button disabled={!review} aria-label="Ask for a review" title="Ask for a review" onclick={() => review?.(`Review the changes ${texts[from].review} for bugs and missing tests. Don’t edit any files.`)}>Review</button>
  {/if}
  <button class="dialog-close" aria-label="Refresh changes" title="Refresh changes" aria-disabled={busy || pending}
    onclick={() => { if (!busy) pending = true; }}><Icon name="refresh"/></button>
</header>
{#if choice}{@render message()}{/if}
<div class="files">
  {#if result?.omitted && result.files.length}<p>{skipped}</p>{/if}
  {#each result?.files ?? [] as file (file.path)}
    {const path = $derived(visibleArguments(JSON.stringify(file.path).slice(1,-1)).arguments)}
    <details open={expanded.has(file.path)} ontoggle={e => e.currentTarget.open ? expanded.add(file.path) : expanded.delete(file.path)}>
      <summary class="activity-heading">
        <span class="caret"><Icon name="chevron"/></span>
        <code class="exact">{path}</code>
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
                {#if text[0] === '+' || text[0] === '-'}
                  {const line = $derived((old ? 'old line ' : 'new line ') + (old || next))}
                  {const label = $derived('Refer to ' + line + ' in message')}
                  <td colspan="2">
                    <button disabled={!review} title={label} aria-label={label} tabindex={i === diff.first ? 0 : -1}
                      onkeydown={moveLine} onclick={() => review?.('Check ' + line + ' of `' + path.replaceAll('`', '\\u0060') + '` in this diff.')}>
                      <span>{old || ''}</span><span>{next || ''}</span>
                    </button>
                  </td>
                {:else}
                  <td>{old || ''}</td><td>{next || ''}</td>
                {/if}
                <td>{text[0]}</td>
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
  header { display:flex; align-items:center; gap:.5rem; min-height:42px; padding:.25rem .5rem .25rem 1rem; border-bottom:1px solid var(--line); }
  .empty { border:0; }
  header p { margin:1rem .5rem 1rem 0; overflow-wrap:anywhere; }
  /* The menu keeps its full label in the narrowest sidebar. */
  .select-wrap { flex:none; max-width:100%; }
  header button { flex:none; font-size:.8125rem; min-height:34px; }
  select { min-height:34px; padding:0 .65rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); cursor:pointer;
    color:var(--pilot-foreground); background:var(--pilot-background); font:400 .8125rem/1.4 var(--pilot-font); }
  .dialog-close { margin-left:auto; color:var(--muted); }
  .files { overflow:auto; overscroll-behavior:contain; }
  @media (pointer:coarse), (max-width:760px) {
    header :is(button,select) { min-width:44px; min-height:44px; }
    td button { min-height:28px; }
  }
  p { margin:1rem; font-size:.85rem; color:var(--muted); }
  details { border:0; border-bottom:1px solid var(--line); border-radius:0; margin:0; padding:0; }
  summary { display:flex; align-items:center; gap:.5rem; min-height:44px; padding:.4rem 1rem; list-style:none; font-variant-numeric:tabular-nums; }
  code { min-width:0; margin-right:auto; white-space:break-spaces; overflow-wrap:anywhere; }
  .plus { --tone:var(--syntax-green); color:var(--tone); }
  .minus { --tone:var(--danger); color:var(--tone); }
  mark { background:color-mix(in srgb,var(--tone) 14%,transparent); color:inherit; font-weight:650; }
  table { width:100%; border-collapse:collapse; background:var(--pilot-background); font: .78rem/1.65 var(--pilot-font-mono); }
  tr:is(.plus,.minus) { background:color-mix(in srgb,currentColor 8%,transparent); }
  td { padding:0 .4em; vertical-align:top; }
  td:nth-last-child(n+3) { text-align:right; color:var(--muted); user-select:none; }
  td[colspan] { padding:0; }
  td button { display:grid; grid-template-columns:1fr 1fr; width:100%; min-width:4.5em; text-align:right; color:var(--tone);
    background:transparent; padding:0; border:0; outline-offset:-2px; text-decoration:underline dotted; text-underline-offset:.2em; }
  td button span { padding:0 .4em; }
  td:last-child { width:100%; white-space:break-spaces; overflow-wrap:anywhere; tab-size:2; color:var(--pilot-foreground); }
</style>
