<script lang="ts">
  import type { Activity } from './transcript.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import ToolActivity from './ToolActivity.svelte';

  let { group, target, follow = false }: { group: Activity; target?: string; follow?: boolean } = $props();
  const calls = $derived(group.role === 'tools' ? group.calls : []);
  // Mount one page around the requested step even when it is hundreds of calls into a reply.
  const at = $derived(calls.findIndex(call => target ? call.key === target : call.status === 'running'));
  // Tasks lists the newest step first, so without a requested or running step it starts on the last page.
  const page = $derived(Math.max(0, Math.floor((at < 0 && !follow ? calls.length - 1 : at) / 100) * 100));
  let start = $derived(page), end = $derived(page + 100);
  const visible = $derived(calls.slice(start, end));
</script>

{#snippet more(earlier: boolean)}
  {#if earlier && start}<button onclick={() => start -= 100}>Show earlier steps</button>
  {:else if !earlier && end < calls.length}<button onclick={() => end += 100}>Show later steps</button>{/if}
{/snippet}

{#if group.role === 'search'}
  <SearchActivity searches={group.searches} step={group.id} live={follow}/>
{:else}
  {@render more(follow)}
  {#each follow ? visible : visible.toReversed() as call (call.key)}
    <ToolActivity {call} followLive={follow}/>
  {/each}
  {@render more(!follow)}
{/if}
