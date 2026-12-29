<script lang="ts">
  import { visibleArguments, type WebSearchActivity } from '@starbayhq/pilot-core/contracts';
  import Icon from './Icon.svelte';
  import { now, runningTime } from './MessageActions.svelte';
  import { excerpt } from './tool-summary';

  let { searches, step, live }: { step: string; searches: WebSearchActivity[]; live: boolean } = $props();

  function action(search: WebSearchActivity) {
    if (search.action === 'open_page') return 'Open page';
    if (search.action === 'find' || search.action === 'find_in_page') return 'Find on page';
    return 'Search';
  }

  let open = $derived(live);
  const failed = $derived(searches.filter(search => search.status === 'failed'));
  const interrupted = $derived(searches.filter(search => search.status === 'interrupted'));
  const running = $derived(searches.find(search => search.status === 'running'));
  const sample = $derived(running ?? failed[0] ?? interrupted[0] ?? searches[0]);
  const hint = $derived(excerpt(sample.query || sample.queries?.[0] || sample.pattern || sample.url || ''));
  const single = $derived(searches.length === 1);
  const complete = $derived(!running && !failed.length && !interrupted.length);
</script>

<details bind:open data-step={step} class="search-activity">
  <summary class="activity-heading">
    <span class="caret"><Icon name="chevron" /></span>
    <span class="label">{single && action(sample) !== 'Search' ? action(sample) : 'Web search'}</span>
    {#if !open && hint}<bdi class="preview">“{hint}”</bdi>{/if}
    <span class="group-status">
      <span class={{ 'visually-hidden': single || !complete }}>{searches.length} {single ? 'step' : 'steps'}</span>
      {#if failed.length}<span class="failed">{failed.length} failed</span>{/if}
      {#if interrupted.length}<span class="failed">{interrupted.length} interrupted</span>{/if}
      {#if running}<span class="running">{runningTime(running.startedAt, $now)}</span>{/if}
      {#if complete}<span class="visually-hidden">Completed</span>{/if}
    </span>
  </summary>
  {#if open}<ol>
    {#each live ? searches : searches.toReversed() as search (search.id)}
      {const inputs = $derived(new Set([search.query, ...(search.queries ?? []), search.pattern, search.url]
        .filter((input): input is string => !!input)))}
      <li>
        {#if !single || !inputs.size}<strong>{action(search)}</strong>{/if}
        {#if !single && search.status !== 'completed'}
          <span class={{ failed: search.status !== 'running' }}>{search.status === 'running' ? runningTime(search.startedAt, $now) : search.status}</span>
        {/if}
        {#each inputs as input}<bdi>“{visibleArguments(input).arguments}”</bdi>{/each}
      </li>
    {/each}
  </ol>{/if}
</details>

<style>
  .search-activity { margin:0 0 .75rem; line-height:1.5; overflow-wrap:anywhere; }
  .activity-heading { gap:.5rem; }
  summary:hover { background:var(--tint); }
  .label { color:var(--pilot-foreground); }
  details[open] .label { font-weight:550; }
  .label, .group-status { flex:none; max-width:40%; }
  .group-status { display:flex; flex-wrap:wrap; justify-content:end; gap:.4rem; margin-inline-start:auto; font-size:.75rem; }
  .caret, .group-status, .preview, li bdi { color:var(--muted); }
  .preview { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .running { color:var(--accent-text); font-weight:600; }
  .failed { color:var(--danger); }
  ol { margin:0 .7rem .5rem 1.95rem; padding:.1rem 0 .1rem 1rem; list-style:none; border-inline-start:1px solid var(--line); }
  li + li { margin-top:.5rem; }
  strong { font-weight:550; margin-inline-end:.4rem; }
  li bdi { display:block; white-space:pre-wrap; }
</style>
