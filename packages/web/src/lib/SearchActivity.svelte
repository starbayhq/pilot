<script lang="ts">
  import { visibleArguments, type WebSearchActivity } from '@starbayhq/pilot-core/contracts';
  import Icon from './Icon.svelte';
  import { now, runningTime } from './MessageActions.svelte';
  import { excerpt } from './tool-summary';

  let { searches, step, live, oldestFirst, bare }: {
    step: string; searches: WebSearchActivity[]; live: boolean; oldestFirst: boolean; bare: boolean;
  } = $props();

  function pageAction({ action }: WebSearchActivity) {
    if (action === 'open_page') return 'Open page';
    if (action === 'find' || action === 'find_in_page') return 'Find on page';
  }

  let open = $derived(live);
  // Keep the query being read in place when a second search adds a heading.
  $effect.pre(() => { if (bare) open = true; });
  const failed = $derived(searches.filter(search => search.status === 'failed'));
  const interrupted = $derived(searches.filter(search => search.status === 'interrupted'));
  const running = $derived(searches.find(search => search.status === 'running'));
  const sample = $derived(running ?? failed[0] ?? interrupted[0] ?? searches[0]);
  const hint = $derived(excerpt(sample.query || sample.queries?.[0] || sample.pattern || sample.url || ''));
  const single = $derived(searches.length === 1);
  const complete = $derived(!running && !failed.length && !interrupted.length);
</script>

{#snippet list()}
  <ol>
    {#each oldestFirst ? searches : searches.toReversed() as search (search.id)}
      {const inputs = $derived(new Set([search.query, ...(search.queries ?? []), search.pattern, search.url]
        .filter((input): input is string => !!input)))}
      <li>
        {#if !single || !inputs.size}<strong>{pageAction(search) ?? 'Search'}</strong>{/if}
        {#if !single && search.status !== 'completed'}
          <span class={{ failed: search.status !== 'running' }}>{search.status === 'running' ? runningTime(search.startedAt, $now) : search.status}</span>
        {/if}
        {#each inputs as input}<bdi>“{visibleArguments(input).arguments}”</bdi>{/each}
      </li>
    {/each}
  </ol>
{/snippet}

<details bind:open data-step={step} class={['search-activity', { bare }]}>
  {#if bare}<summary hidden></summary>
  {:else}
    <summary class="activity-heading">
      <span class={['kind', { failed: failed.length > 0 }]}><Icon name="search"/></span>
      <span class="label">{(single && pageAction(sample)) || 'Web search'}</span>
      {#if !open && hint}<bdi class="preview">“{hint}”</bdi>{/if}
      <span class="group-status">
        <span class={{ 'visually-hidden': single || !complete }}>{searches.length} {single ? 'step' : 'steps'}</span>
        {#if failed.length}<span>{failed.length} failed</span>{/if}
        {#if interrupted.length}<span>{interrupted.length} interrupted</span>{/if}
        {#if running}<span class="running">{runningTime(running.startedAt, $now)}</span>
        {:else if complete}<span class="mark"><Icon name="check"/></span><span class="visually-hidden">Completed</span>
        {:else}<span class="mark failed"><Icon name="close"/></span>{/if}
      </span>
    </summary>
  {/if}
  {#if open}{@render list()}{/if}
</details>

<style>
  .kind :global(svg), .mark :global(svg) { width:14px; height:14px; }
  .search-activity { margin:0 0 .75rem; line-height:1.5; overflow-wrap:anywhere; }
  .activity-heading { gap:.5rem; }
  summary:hover { background:var(--tint); }
  .label { font-weight:550; color:var(--pilot-foreground); }
  .label, .group-status { flex:none; max-width:40%; }
  .group-status { display:flex; align-items:center; flex-wrap:wrap; justify-content:end; gap:.4rem; margin-inline-start:auto; font-size:.75rem; }
  .kind, .mark { display:inline-flex; flex:none; }
  .kind, .group-status, .preview, li bdi { color:var(--muted); }
  .mark { color:var(--syntax-green); }
  .preview, li bdi { font-family:var(--pilot-font-mono); font-size:.75rem; font-variant-ligatures:none; }
  .preview { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .running { color:var(--accent-text); font-weight:600; }
  .failed, .kind.failed, .mark.failed { color:var(--danger); }
  ol { margin-block:0 .5rem; padding:.1rem 0; list-style:none; }
  li + li { margin-top:.5rem; }
  strong { font-weight:550; margin-inline-end:.4rem; }
  li bdi { display:block; white-space:pre-wrap; }
</style>
