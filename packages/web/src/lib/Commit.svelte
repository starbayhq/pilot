<script lang="ts">
  import { getAbortSignal, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { visibleArguments, type ConversationSnapshot, type ProjectChanges, type ProjectCommit } from '@starbayhq/pilot-core/contracts';
  import { api, controlTimeout, getUnauthorizedHandler } from './api';
  import Icon from './Icon.svelte';

  let { chat, changes, named, disabled, report }: {
    chat: ConversationSnapshot;
    /** What the panel has just read. Each read asks again what can be committed. */
    changes: ProjectChanges;
    /** The panel already says which branch this is. */
    named: boolean;
    disabled: boolean;
    /** Says how it went, and reads the changes again if something is different now. */
    report: (outcome: string, changed?: boolean) => void;
  } = $props();
  const unauthorized = getUnauthorizedHandler();
  const id = $props.id();
  const texts = { new: 'new', deleted: 'deleted', conflict: 'conflict', changed: '' };
  const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? '' : 's'}`;
  let project = $state.raw<ProjectCommit>(), open = $state(false), message = $state(''), work = $state<'draft' | 'commit' | 'push'>();
  // Files that appear while the form is open are chosen too, except a new one that looks like a password or key.
  const choices = new SvelteMap<string, boolean>();
  const secret = ({ path, change }: ProjectCommit['files'][number]) => change === 'new'
    && /(?:^|\/)(?:\.env(?!.*(?:example|sample|template))[^/]*|\.npmrc|\.netrc|id_(?:rsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx))$/i.test(path);
  const chosenFile = (file: ProjectCommit['files'][number]) => choices.get(file.path) ?? !secret(file);
  let input = $state<HTMLTextAreaElement>(), opener = $state<HTMLButtonElement>();
  const files = $derived(project?.files ?? []), chosen = $derived(files.filter(chosenFile).map(file => file.path));
  const conflict = $derived(files.some(file => file.change === 'conflict'));
  const revision = $derived(chat.workspaceRevision ?? 0);
  $effect(() => {
    void changes;
    const signal = getAbortSignal();
    // Without an answer there is nothing to offer. The panel itself tells what is wrong with the project.
    api<ProjectCommit>(`conversations/${chat.id}/commit?workspaceRevision=${revision}`, 'GET', undefined, controlTimeout(signal))
      .then(next => { if (!signal.aborted) project = next; }, cause => { if (!signal.aborted && !unauthorized(cause)) project = undefined; });
  });

  async function start() {
    open = true;
    await tick();
    input?.focus();
  }
  async function close() {
    open = false;
    await tick();
    opener?.focus();
  }
  async function run<T>(kind: NonNullable<typeof work>, path: string, data: object, done: (result: T) => void, timeout: number) {
    work = kind;
    report('');
    try { done(await api<T>(`conversations/${chat.id}/${path}`, 'POST', { ...data, workspaceRevision: revision }, AbortSignal.timeout(timeout))); }
    catch (cause) { if (!unauthorized(cause)) report((cause as Error).message); }
    finally { work = undefined; }
  }
  const draft = () => run<{ message: string }>('draft', 'commit/message', { files: chosen, expectedModel: chat.model }, result => { message = result.message; input?.focus(); }, 70_000);
  const push = () => run('push', 'push', {}, () => report(`Pushed to ${project!.push!.to}.`, true), 310_000);
  function commit(event: SubmitEvent) {
    event.preventDefault();
    const number = chosen.length;
    void run<{ id: string }>('commit', 'commit', { files: chosen, message }, result => {
      report(`Committed ${count(number, 'file')} as ${result.id}.`, true);
      message = '';
      choices.clear();
      void close();
    }, 310_000);
  }
</script>

{#if project && (files.length || project.push || project.pullRequest)}
  <div class="bar">
    {#if project.branch && !named}<p>On the branch <code>{project.branch}</code></p>{/if}
    {#if open && files.length}
      <form onsubmit={commit}>
        <label for={id}>Commit message</label>
        <textarea {id} bind:this={input} bind:value={message} rows="4" maxlength="10000" disabled={!!work} placeholder="What these changes do, and why"></textarea>
        {#if files.length > 1}
          <label class="file all"><input type="checkbox" checked={chosen.length === files.length} indeterminate={!!chosen.length && chosen.length < files.length} disabled={!!work}
            onchange={event => { for (const { path } of files) choices.set(path, event.currentTarget.checked); }}/>{files.length} files</label>
        {/if}
        <ul>
          {#each files as file (file.path)}
            <li><label class="file"><input type="checkbox" checked={chosenFile(file)} disabled={!!work} onchange={event => choices.set(file.path, event.currentTarget.checked)}/>
              <bdi>{visibleArguments(JSON.stringify(file.path).slice(1, -1)).arguments}</bdi>{#if texts[file.change]}<small>{secret(file) ? 'may hold a secret' : texts[file.change]}</small>{/if}</label></li>
          {/each}
        </ul>
        {#if project.omitted}<p>There are more files. Commit these first, and the others follow.</p>{/if}
        {#if conflict}<p role="status">Ask Pilot to resolve the conflicts before you commit.</p>{/if}
        <div class="actions">
          <button type="button" disabled={disabled || !!work || !chosen.length} onclick={draft}>{work === 'draft' ? 'Writing…' : 'Draft message'}</button>
          <span></span>
          <button type="button" disabled={!!work} onclick={close}>Cancel</button>
          <button class="primary" disabled={disabled || !!work || conflict || !chosen.length || !message.trim()}>{work === 'commit' ? 'Committing…' : 'Commit ' + count(chosen.length, 'file')}</button>
        </div>
      </form>
    {:else}
      {#if files.length}<button bind:this={opener} {disabled} onclick={start}><Icon name="check"/>Commit…</button>{/if}
      {#if project.push}<button disabled={disabled || !!work} onclick={push}>{work === 'push' ? 'Pushing…' : `Push ${count(project.push.commits, 'commit')} to ${project.push.to}`}</button>{/if}
      {#if project.pullRequest}<a href={project.pullRequest} target="_blank" rel="noopener noreferrer">Open a pull request</a>{/if}
    {/if}
  </div>
{/if}

<style>
  .bar { display:flex; flex:none; flex-wrap:wrap; align-items:center; gap:.4rem; padding:.6rem 1rem .7rem; border-bottom:1px solid var(--line); background:var(--sidebar); font-size:.8125rem; }
  p { flex-basis:100%; margin:0; color:var(--muted); }
  code { font-size:.78rem; }
  button { display:inline-flex; align-items:center; gap:.4rem; max-width:100%; overflow-wrap:anywhere; font-size:.8rem; }
  a { padding:.5rem; color:var(--pilot-accent); font-weight:600; text-decoration:none; }
  a:hover { text-decoration:underline; }
  form { display:grid; gap:.5rem; width:100%; min-width:0; }
  form > label:not(.file) { font-weight:600; }
  textarea { box-sizing:border-box; width:100%; padding:.5rem .6rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); resize:vertical;
    color:var(--pilot-foreground); background:var(--pilot-background); font:400 .8125rem/1.5 var(--pilot-font-mono); }
  textarea:focus-visible { outline:2px solid var(--pilot-accent); outline-offset:1px; }
  ul { max-height:12rem; margin:0; padding:0; overflow:auto; list-style:none; }
  .file { display:flex; align-items:baseline; gap:.5rem; min-height:1.75rem; }
  .file bdi { min-width:0; overflow-wrap:anywhere; font-family:var(--pilot-font-mono); font-size:.78rem; }
  .file input { flex:none; margin:0; accent-color:var(--pilot-accent); }
  .all { color:var(--muted); }
  small { flex:none; margin-left:auto; color:var(--muted); font-size:.75rem; }
  .actions { display:flex; flex-wrap:wrap; gap:.4rem; }
  .actions span { flex:1; }
  @media (pointer:coarse) { .file { align-items:center; min-height:44px; } textarea { font-size:1rem; } }
</style>
