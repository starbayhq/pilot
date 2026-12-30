<script module lang="ts">
  import { createContext } from 'svelte';
  export const [getOpenSummary, setOpenSummary] = createContext<(text: string) => void>();
  let Markdown = $state.raw<typeof import('./Markdown.svelte').default | null>();
  let loading: Promise<void> | undefined;

  export function loadMarkdown() {
    return loading ??= import('./Markdown.svelte').then(
      module => { Markdown = module.default; },
      () => { Markdown = null; }
    );
  }

  // On failure the escaped text is the final layout. Message links can still land on it.
  export function markdownReady() {
    return Markdown !== undefined;
  }
</script>

<script lang="ts">
  import { chatSources, type ChatMessage } from '@starbayhq/pilot-core/contracts';
  import Mark from './Mark.svelte';
  import Icon from './Icon.svelte';
  import MessageActions from './MessageActions.svelte';
  import SentMessage from './SentMessage.svelte';
  import WebArtifact, { getOpenFile } from './WebArtifact.svelte';
  import { chatTime } from './dates';
  import { linkTargetHint } from './link-target';

  let { msg, anchor, branch, assistantName, userName, continued = false, followed = false }: {
    msg: Omit<ChatMessage, 'id'> & { id?: string }; anchor: boolean; branch?: () => void; assistantName: string; userName: string;
    /** The same reply has already said who is speaking. */
    continued?: boolean;
    /** The same reply goes on, or is still running. */
    followed?: boolean;
  } = $props();
  const openSummary = getOpenSummary(), openFile = getOpenFile();
  let messageId = $derived(anchor ? msg.id : undefined);
  // The controls of a note on the way wait for the pointer, a tap or the keyboard.
  const interim = $derived(followed && !!msg.calls?.length);
</script>

{#if msg.artifact}
  <WebArtifact artifact={msg.artifact} {anchor}/>
{:else}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (A tap on a progress note shows its controls.) -->
  <article id={messageId && 'message-' + messageId} data-message-id={messageId} class={{ user: msg.role === 'user', continued, interim }}
    tabindex={interim ? -1 : undefined}
    aria-busy={msg.id === undefined}>
    {#if msg.role === 'user'}
      <SentMessage {messageId} {branch} text={msg.text} timestamp={msg.timestamp} attachments={msg.attachments}
        speaker={msg.routineName ? ['Routine', msg.routineName, msg.workspaceName].filter(Boolean).join(' · ') : userName}/>
    {:else if msg.workspaceChange || msg.notice}
      <div class="workspace-change">{msg.text}</div>
    {:else if msg.role === 'system' && msg.failed}
      <div class="workspace-change failed">
        <span dir="auto">{msg.text}{#if msg.timestamp !== undefined}{' '}<time datetime={new Date(msg.timestamp).toISOString()}>{chatTime.format(msg.timestamp)}</time>{/if}</span>
      </div>
    {:else if anchor && msg.compaction}
      <div class="workspace-change"><button class="activity-heading" onclick={() => openSummary(msg.text)}>Earlier messages summarized</button></div>
    {:else if msg.role === 'system'}
      <div class="speaker">System</div>
      <div class="plain">{msg.text}</div>
    {:else}
      <!-- Switching position on the same speaker suppresses scroll anchoring in Chromium. -->
      {#if msg.id === undefined}
        <h2 class="speaker"><Mark size={20} /><span><bdi>{assistantName}</bdi> · generating</span></h2>
      {:else}
        <h2 class="assistant-name"><span class="speaker"><Mark size={20} /><bdi class="name">{assistantName}</bdi></span></h2>
      {/if}
      {#if msg.text && Markdown && !msg.questions}
        <Markdown text={msg.text} streaming={msg.id === undefined}/>
      {:else if msg.text}
        <div class="plain" dir="auto">{msg.text}</div>
      {/if}
      {const sources = $derived(msg.sources && chatSources(msg.id ?? '', msg.sources))}
      {const long = $derived(messageId && sources && sources.length > 3 ? sources : undefined)}
      {#if sources?.length && (!long || !msg.text.trim())}
        <div class="sources">
          <strong>Sources</strong>
          <ul>{#each long ? sources.slice(0, 1) : sources as source}
            <li><a href={source.url} target="_blank" rel="noopener noreferrer"><bdi>{source.title || source.url}</bdi>{source.title && linkTargetHint(source.title, source.url)}</a></li>
          {/each}</ul>
        </div>
      {/if}
      {#if long}
        <button class="activity-line" aria-haspopup="dialog" aria-controls="side-panel" onclick={() => openFile(long!)}>
          <Icon name="chevron"/>{long.length} sources
        </button>
      {/if}
      {#if msg.outputLimited}
        <small role="status">The model reached its output limit.</small>
      {:else if msg.failed}
        <small role="status">Response incomplete.</small>
      {:else if msg.id !== undefined && !msg.text.trim() && !msg.calls?.length && !sources?.length}
        <small role="status">The model finished without a reply.</small>
      {/if}
      {#if msg.id !== undefined && (msg.text || sources?.length)}
        <MessageActions {messageId} {branch} text={msg.text} timestamp={msg.timestamp} {sources} assistant/>
      {/if}
    {/if}
  </article>
{/if}
