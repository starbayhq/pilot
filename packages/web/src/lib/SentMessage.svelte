<script lang="ts">
  import { tick } from 'svelte';
  import Icon from './Icon.svelte';
  import FileLink from './FileLink.svelte';
  import { formatMessageText, type MessageAttachment } from '@starbayhq/pilot-core/contracts';
  import MessageActions from './MessageActions.svelte';
  import { apiPath } from './api';

  let { text, timestamp, messageId, branch, attachments, speaker, pendingFiles, delivery }: {
    text: string; timestamp?: number; messageId?: string; attachments?: MessageAttachment[]; speaker: string;
    branch?: () => void; pendingFiles?: string[]; delivery?: string;
  } = $props();

  // Whoever pasted a log knows what is in it. Fold only what is clearly longer than the lines that stay.
  const long = $derived(text.split('\n', 13).reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / 80)), 0) > 12);
  let open = $state(false);
  async function toggle({ currentTarget: button }: MouseEvent & { currentTarget: HTMLButtonElement }) {
    open = !open;
    await tick();
    // Folding a long message can leave the reader far below it.
    if (!open) button.scrollIntoView({ block: 'nearest' });
    // The chat keeps its place, as it does for a details element.
    button.dispatchEvent(new Event('toggle'));
  }
</script>

<div class="bubble">
  <div class="speaker">{speaker}{#if delivery}<span role="status">· {delivery}</span>{/if}</div>
  {#if text}<div class={['plain', long && !open && 'folded']} dir="auto">{text}</div>{/if}
  {#if long}<button type="button" class="fold" aria-expanded={open} onclick={toggle}>{open ? 'Show less' : 'Show full message'}</button>{/if}
  {#each pendingFiles ?? [] as name}<div class="pending-file">{name}</div>{/each}
  {#if attachments?.length}
    <ul class="sent-files" aria-label="Message attachments">
      {#each attachments as file}
        <li>
          {#if 'text' in file}
            <details class="text-file">
              <summary class="activity-heading"><span class="caret"><Icon name="chevron"/></span>{file.name}</summary>
              <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable preview needs keyboard focus.) -->
              <pre tabindex="0">{file.text}</pre>
            </details>
          {:else}
            <FileLink url={apiPath('uploads/' + encodeURIComponent(file.id))} caption={file.name} alt={file.mimeType.startsWith('image/') ? '' : undefined}/>
            {#if file.mode}<small>{file.mode}</small>{/if}
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>
{#if !delivery}<MessageActions text={formatMessageText(text, attachments)} {timestamp} {messageId} {branch} />{/if}

<style>
  .bubble { width:fit-content; max-width:100%; margin-inline-start:auto; padding:.75rem 1rem;
    background:var(--sidebar); border:1px solid var(--line); border-radius:var(--radius); }
  .folded { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:8; line-clamp:8; overflow:hidden; }
  .fold { margin-top:.35rem; padding:.25rem 0; background:none; border:0; color:var(--accent-text); font-size:.8125rem; }
  /* Leave room for the jump controls that can appear as the message folds. */
  .fold[aria-expanded=false] { scroll-margin-block-end:calc(var(--composer-control) + .5rem); }
  .text-file { max-width:100%; overflow-wrap:anywhere; }
  .text-file pre { max-height:45dvh; white-space:pre-wrap; overflow-wrap:anywhere; }
  .pending-file { font-size:.82rem; color:var(--muted); }
  .sent-files { display:flex; flex-wrap:wrap; align-items:flex-start; gap:.65rem; margin:.35rem 0 0; padding:0; list-style:none; }
  .sent-files li { display:flex; flex-direction:column; align-items:flex-start; max-width:100%; }
  .sent-files small { color:var(--muted); font-size:.72rem; }
  .speaker { color:var(--muted); }
</style>
