<script module lang="ts">
  import { createContext } from 'svelte';
  import type { ChatSource, WebArtifactRef } from '@starbayhq/pilot-core/contracts';

  export const [getOpenFile, setOpenFile] = createContext<(target: WebArtifactRef | ChatSource[] | { path: string }) => void>();
  export const previewNotice = 'This preview can send data over WebRTC. Don’t enter sensitive information. Downloaded HTML runs outside Pilot’s sandbox.';
</script>

<script lang="ts">
  import { apiPath } from './api';

  let { artifact, anchor = false }: { artifact: WebArtifactRef; anchor?: boolean } = $props();
  const noticeId = $props.id();
  const open = getOpenFile();
  const messageId = $derived(anchor ? artifact.id + '.0' : undefined);
  const path = $derived(apiPath(`conversations/${artifact.conversationId}/artifacts/${artifact.id}`));
</script>

<section class="artifact" aria-label={artifact.title} id={messageId && 'message-' + messageId} data-message-id={messageId}>
  <div class="controls">
    <strong>{artifact.title}</strong>
    {#if artifact.kind === 'file'}
      <a href={path + '/download'} download>{artifact.revises ? 'Download updated file' : 'Download file'}</a>
    {:else}
      <span>
        <button type="button" aria-describedby={noticeId} onclick={() => open(artifact)}>Open preview</button>
        <a href={path + '/download'} aria-describedby={noticeId} download>Download HTML</a>
      </span>
    {/if}
  </div>
  {#if artifact.kind !== 'file'}
    <p id={noticeId}>{previewNotice}</p>
  {/if}
</section>

<style>
  .artifact { min-width:0; border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); }
  .controls, .controls span { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem .75rem; }
  .controls { padding:.65rem .75rem; }
  strong { flex:auto; min-width:0; overflow-wrap:anywhere; font-size:.9rem; }
  button, a { font-size:.8rem; min-height:var(--composer-control); }
  a { display:inline-flex; align-items:center; color:var(--accent-text); }
  p { margin:0; padding:0 .75rem .65rem; font-size:.8rem; line-height:1.5; color:var(--muted); }
</style>
