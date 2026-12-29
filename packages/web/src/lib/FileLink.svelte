<script lang="ts">
  let { url, caption, alt }: { url: string; caption?: string; alt?: string } = $props();
  let failed = $state<string>();
</script>

{#if failed === url && !caption}
  <span>{alt} is unavailable.</span>
{:else}
  <a href={url} target="_blank" rel="noopener noreferrer" title={caption ? 'Open original ' + caption : 'Open full size'}>
    {#if alt !== undefined && failed !== url}<img src={url} {alt} loading="lazy" onerror={() => failed = url}/>{/if}
    {#if caption}<span>{caption}</span>{/if}
  </a>
{/if}

<style>
  a { display:flex; flex-direction:column; align-items:flex-start; max-width:100%; gap:.3rem; justify-content:center;
    min-width:var(--activity-height,auto); min-height:var(--activity-height,auto); color:var(--accent-text); font-size:.82rem; overflow-wrap:anywhere; }
  img { width:100%; aspect-ratio:3/2; max-height:40dvh; object-fit:contain; background:var(--surface); border-radius:var(--radius-sm); }
  a:has(span) img { width:180px; max-width:100%; height:120px; max-height:none; object-fit:scale-down; }
</style>
