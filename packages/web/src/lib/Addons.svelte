<script lang="ts">
  import { api, getUnauthorizedHandler } from './api';
  import type { Addon } from './addon-page';

  const handleUnauthorized = getUnauthorizedHandler();
  let addons = $state.raw<Addon[]>();
  let failed = $state(false);
  void api<Addon[]>('addons').then(list => { addons = list; }, error => { failed = !handleUnauthorized(error); });
</script>

<section aria-labelledby="addons-title">
  <h3 id="addons-title">Add-ons</h3>
  {#if failed}<p role="alert" class="error">Could not load your add-ons. Close Settings and try again.</p>
  {:else if addons?.length}
    <ul>
      {#each addons as { id, name, description, source, on, version, error } (id)}
        <li>
          <strong>{name}</strong>{#if !on}<em>Off</em>{/if}
          <p>{description}</p>
          <p class="source">{source}</p>
          {#if error}<p class="error">{version ? 'The new version could not load, so the previous one still runs.' : 'This add-on could not load.'} {error}</p>{/if}
        </li>
      {/each}
    </ul>
    <p>To change these, run <code>pnpm addon</code> in Pilot’s folder.</p>
  {:else if addons}<p>You have no add-ons. To add one, run <code>pnpm addon add</code> with its folder or Git address in Pilot’s folder.</p>{/if}
</section>

<style>
  section { margin-bottom:1.4rem; }
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  ul { margin:.6rem 0; padding:0; list-style:none; }
  li { padding:.6rem 0; border-top:1px solid var(--line); }
  strong { font-size:.88rem; font-weight:600; }
  em { margin-left:.5rem; color:var(--muted); font-size:.78rem; font-style:normal; }
  p { margin:.2rem 0 0; color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; text-wrap:pretty; }
  .source { font-family:var(--pilot-font-mono); font-size:.72rem; }
  .error { color:var(--danger); }
</style>
