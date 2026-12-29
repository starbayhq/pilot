<script lang="ts">
  import type { Activity } from './transcript.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import ToolActivity from './ToolActivity.svelte';

  let { group, target, follow = false }: { group: Activity; target?: string; follow?: boolean } = $props();
  const calls = $derived(group.role === 'tools' ? group.calls : []);
  // Mount one page around the requested step even when it is hundreds of calls into a reply.
  const at = $derived(calls.findIndex(call => target ? call.key === target : call.status === 'running'));
  const page = $derived(Math.max(0, Math.floor(at / 100) * 100));
  let start = $derived(page), end = $derived(page + 100);
</script>

{#if group.role === 'search'}
  <SearchActivity searches={group.searches} step={group.id} live={follow}/>
{:else}
  {#if start}<button onclick={() => start -= 100}>Show earlier calls</button>{/if}
  {#each calls.slice(start, end) as call (call.key)}
    <ToolActivity name={call.name} args={call.arguments} status={call.status} output={call.output} step={call.key} followLive={follow}/>
  {/each}
  {#if end < calls.length}<button onclick={() => end += 100}>Show more calls</button>{/if}
{/if}
