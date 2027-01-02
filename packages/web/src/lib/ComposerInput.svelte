<script lang="ts">
  import { messageLimit } from '@starbayhq/pilot-core/contracts';
  import type { Draft } from './attachments';
  import type { UploadProgress } from './message-delivery';
  import { getAbortSignal, tick, type Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import { slashPrefix } from './commands';
  import { mention, mentionAt } from './mentions';
  import { apiPath } from './api';

  let {
    element = $bindable(), draft, update, invalid, commands, findFiles, send, busy, archived, steering,
    onfiles, loadingFiles, uploading, supportsImages, children
  }: {
    element?: HTMLTextAreaElement;
    draft: Draft;
    invalid: boolean;
    update: (draft: Draft) => void;
    commands: { command: string; label: string; run: () => void }[];
    /** The project files that match a name. Unset without a project. */
    findFiles?: (query: string, signal: AbortSignal) => Promise<string[]>;
    send: (followUp?: true) => void;
    busy: boolean;
    archived: boolean;
    steering: boolean;
    uploading?: UploadProgress;
    supportsImages: boolean;
    onfiles: (files: File[]) => void;
    loadingFiles: boolean;
    children: Snippet;
  } = $props();

  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  const listId = $props.id();
  let picker: HTMLInputElement;
  let attachButton: HTMLButtonElement;
  let { text: value, attachments } = $derived(draft);
  let filesDisabled = $derived(busy || archived || loadingFiles);
  let showSuggestions = $state(false);
  let composing = $state(false);
  let highlighted = $state('');
  let caret = $state(0);
  let suggesting = $derived(showSuggestions && !filesDisabled && !composing);
  let mentioned = $derived(suggesting && findFiles ? mentionAt(value, caret) : undefined);
  let query = $derived(mentioned?.query);
  let paths = $state.raw<string[]>([]);
  $effect(() => {
    if (query === undefined) { paths = []; return; }
    const signal = getAbortSignal();
    // Without an answer, the name stays what somebody typed.
    findFiles!(query, signal).then(found => { if (!signal.aborted) paths = found; }, () => { if (!signal.aborted) paths = []; });
  });
  type Suggestion = { id: string; label: string; detail: string; run: () => void; complete: () => void };
  let matches = $derived<Suggestion[]>(mentioned ? paths.map(path => {
    const at = path.lastIndexOf('/') + 1, pick = () => insert(path);
    return { id: path, label: path.slice(at), detail: path.slice(0, at), run: pick, complete: pick };
  }) : suggesting && !attachments.length && slashPrefix.test(value)
    ? commands.filter(item => item.command.startsWith(value.toLowerCase())).map(({ command, label, run }) =>
      ({ id: command, label: command, detail: label, run, complete: () => update({ ...draft, text: command }) })) : []);
  let first = $derived(matches[0]);
  // Archiving pauses routines. Never preselect it for an incomplete command.
  let active = $derived(matches.find(item => item.id === highlighted)
    ?? (first?.id === '/archive' && value.toLowerCase() !== first.id ? undefined : first));
  const optionId = (item: Suggestion) => listId + '-' + matches.indexOf(item);
  async function insert(path: string) {
    const { start } = mentioned!, name = mention(path), end = start + name.length;
    // The space after the name may be there already.
    update({ ...draft, text: value.slice(0, start) + name + value.slice(caret).replace(/^ /, '') });
    showSuggestions = false;
    await tick();
    element?.setSelectionRange(end, end);
  }

  const preview = (file: File) => (image: HTMLImageElement) => {
    const url = URL.createObjectURL(file);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  };
  // Uploads are served with no-store. Move the loaded image to avoid fetching it again.
  const enlarge = (trigger: HTMLButtonElement) => (dialog: HTMLDialogElement) => {
    const image = trigger.querySelector('img')!;
    dialog.append(image);
    dialog.showModal();
    return () => trigger.append(image);
  };
  /** A text that no message can hold becomes a file. It also stays out of native layout and draft storage. */
  function takeText(event: ClipboardEvent | DragEvent) {
    const text = ('clipboardData' in event ? event.clipboardData : event.dataTransfer)?.getData('text/plain') ?? '';
    if (text.length <= messageLimit || filesDisabled) return false;
    event.preventDefault();
    event.stopPropagation();
    onfiles([new File([text], 'Pasted text.txt', { type: 'text/plain' })]);
    return true;
  }
  function paste(event: ClipboardEvent) {
    if (takeText(event)) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length || filesDisabled) return;
    if (!event.clipboardData?.types.includes('text/plain')) event.preventDefault();
    onfiles(files);
  }
  function resetSuggestions() {
    caret = element?.selectionEnd ?? 0;
    showSuggestions = element === document.activeElement;
    highlighted = '';
  }
  function keys(event: KeyboardEvent) {
    if (composing || event.isComposing || event.keyCode === 229) return;
    const modified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    if (event.key === 'Enter' && !event.shiftKey) {
      if (touch.matches && !modified && !first) return;
      event.preventDefault();
      if (event.repeat || filesDisabled) return;
      if (!first || modified) send(steering && event.altKey ? true : undefined);
      else if (active) active.run();
      else showSuggestions = false;
      return;
    }
    if (!first || modified) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const start = active ? matches.indexOf(active) : step === 1 ? -1 : 0;
      const index = (start + step + matches.length) % matches.length;
      const next = matches[index];
      highlighted = next.id;
      void tick().then(() => document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' }));
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      if (event.key === 'Escape') event.stopPropagation();
      else (active ?? first).complete();
      showSuggestions = false;
    } else if (mentioned && /^(?:Arrow(?:Left|Right)|Home|End)$/.test(event.key)) showSuggestions = false;
  }
</script>

{#if first}
  <div class="suggestions" id={listId} role="listbox" aria-label={mentioned ? 'Project files' : 'Slash commands'}>
    {#each matches as item (item.id)}
      <button type="button" role="option" tabindex="-1" id={optionId(item)}
        aria-selected={item === active} onmousedown={event => event.preventDefault()}
        onclick={() => item.run()}>
        <strong>{item.label}</strong> <span>{item.detail}</span>
      </button>
    {/each}
  </div>
{/if}
<div class="composer-body">
  {#if attachments.length}
    <ul class="attachments" aria-label="Attached files">
      {#each attachments as file, index (file)}
        <li>
          {#if file.kind === 'upload' && file.mimeType.startsWith('image/')}
            {let trigger = $state<HTMLButtonElement>()}
            <button type="button" class="preview" aria-haspopup="dialog" aria-label={'Preview ' + file.name} onclick={e => trigger = e.currentTarget}>
              {#if file.file}<img alt={file.name} {@attach preview(file.file)}/>
              {:else}<img alt={file.name} src={apiPath('uploads/' + file.uploadId)}/>{/if}
            </button>
            {#if trigger}
              {let dialog: HTMLDialogElement}
              <dialog bind:this={dialog} class="workspace-dialog" aria-label={'Preview ' + file.name} closedby="any"
                ondrop={event => { event.preventDefault(); event.stopPropagation(); }}
                {@attach enlarge(trigger)} onclose={() => trigger = undefined}>
                <header>
                  <span title={file.name}>{file.name}</span>
                  <button type="button" class="dialog-close" aria-label="Close preview" onclick={() => dialog.close()}>
                    <Icon name="close"/>
                  </button>
                </header>
              </dialog>
            {/if}
          {:else}<Icon name="page"/>{/if}
          <span title={file.name}>{file.name}</span>
          {#if file.kind === 'missing'}<small>Reattach to send</small>
          {:else if file.kind === 'upload' && file.mimeType === 'application/pdf'}
            <small>{supportsImages ? 'Page text and images' : 'Page text only'}</small>
          {/if}
          <button type="button" class="remove-file" aria-label={'Remove ' + file.name}
            disabled={filesDisabled} onclick={() => { update({ ...draft, attachments: attachments.filter((_, i) => i !== index) }); attachButton.focus(); }}>
            <Icon name="close"/>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if uploading}
    <div class="file-status">
      <span role="status">{uploading.total > 1 ? `Uploading… ${uploading.completed} of ${uploading.total} complete` : 'Uploading file…'}</span>
      {#key uploading.cancel}
        <button type="button" data-cancel-upload onclick={uploading.cancel}>Cancel upload</button>
      {/key}
    </div>
  {:else if loadingFiles}<div class="file-status" role="status">Reading files…</div>{/if}
  <!-- Svelte rewrites a static dir on each edit, slowing long multiline drafts in Chromium. -->
  <textarea aria-label="Message" {@attach input => { input.dir = 'auto'; }} aria-autocomplete="list" aria-haspopup="listbox"
    aria-controls={first ? listId : undefined} aria-activedescendant={active ? optionId(active) : undefined}
    aria-invalid={invalid} aria-describedby={invalid ? 'message-limit' : undefined}
    rows="1" bind:this={element} {value} oninput={event => { resetSuggestions(); update({ ...draft, text: event.currentTarget.value }); }}
    placeholder={archived ? 'Restore this conversation to send a message or resume its routines.' : steering ? 'Steer the response…' : draft.job ? 'Describe the job…' : 'Write a message…'}
    readonly={busy} disabled={archived} onkeydown={keys} onpaste={paste} ondrop={takeText}
    onfocus={resetSuggestions} onclick={resetSuggestions} onblur={() => showSuggestions = false}
    oncompositionstart={() => composing = true} oncompositionend={() => composing = false}></textarea>
  <div class="controls">
    <input type="file" hidden multiple aria-label="Choose text files, images, or PDFs" bind:this={picker} disabled={filesDisabled}
      onchange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        onfiles(files);
      }}/>
    <button type="button" class="attach-files" title="Attach files" aria-label="Attach files"
      bind:this={attachButton} aria-disabled={filesDisabled} onclick={() => picker.click()}>
      <Icon name="paperclip"/>
    </button>
    {@render children()}
  </div>
</div>

<style>
  .suggestions { position:absolute; z-index:2; bottom:calc(100% + .4rem); inset-inline:0;
    max-height:min(40dvh, 23rem); overflow-y:auto; overscroll-behavior:contain; padding:.3rem;
    border:2px solid var(--control-border); border-radius:var(--radius); background:var(--surface); }
  .suggestions button { display:flex; align-items:baseline; gap:.8rem; width:100%; padding:.45rem .65rem; text-align:left;
    font-size:.8rem; border:0; background:transparent; }
  button[aria-selected="true"] { box-shadow:inset 2px 0 var(--pilot-accent); background:var(--tint); }
  .suggestions button:hover { background:var(--tint); }
  strong { flex:none; }
  .suggestions span { color:var(--muted); }
  .attach-files, .remove-file, .preview { display:inline-grid; place-items:center; flex:none; padding:0; color:var(--muted); background:transparent; border:0; }
  /* Line the icon up with the text above it, however large the button is. */
  .attach-files { width:var(--composer-control); height:var(--composer-control); margin-inline-start:calc((1.5rem - var(--composer-control)) / 2); }
  .attach-files:hover:not([aria-disabled=true]) { color:var(--pilot-foreground); }
  .attachments { display:flex; flex-wrap:wrap; gap:.35rem; max-height:20dvh; overflow-y:auto; list-style:none; margin:0; padding:.35rem; }
  .attachments li { display:flex; align-items:center; gap:.35rem; min-width:0; max-width:100%; padding-inline:.5rem .1rem; background:var(--sidebar);
    border:1px solid var(--line); border-radius:var(--radius-sm); font-size:.76rem; }
  .attachments li > :global(svg) { flex:none; color:var(--muted); }
  .attachments span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .preview { cursor:zoom-in; }
  .attachments img { display:block; width:100%; max-height:calc(85dvh - 6rem); object-fit:contain; }
  .preview img, .preview, .remove-file { width:28px; height:28px; }
  .workspace-dialog { padding:.5rem .75rem max(.75rem, var(--dialog-bottom, 0px)); }
  @media (min-width:761px) { .workspace-dialog { width:fit-content; } }
  dialog header { display:flex; align-items:center; justify-content:space-between; gap:.5rem; margin-bottom:.5rem; }
  .dialog-close { flex:none; width:var(--composer-control); height:var(--composer-control); }
  .attachments small { color:var(--muted); font-size:.7rem; }
  .file-status { display:flex; align-items:center; gap:.65rem; padding:.25rem .5rem; color:var(--muted); font-size:.76rem; }
  .file-status button { min-height:var(--composer-control); color:var(--pilot-foreground); }
  @media (pointer:coarse), (max-width:760px) {
    .suggestions button { min-height:var(--composer-control); align-items:center; }
    .remove-file, .preview { width:var(--composer-control); height:var(--composer-control); }
  }
</style>
