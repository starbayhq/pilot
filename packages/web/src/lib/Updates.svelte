<script lang="ts">
  import { onDestroy } from 'svelte';
  import { api, ApiError, getUnauthorizedHandler, Unreachable } from './api';

  type Newest = { version: string; newer: boolean; installable: boolean; restarts: boolean };
  let { current, updating = $bindable(), reload }: { current: string; updating: boolean; reload: () => void } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  let newest = $state<Newest>();
  let step = $state<'Checking…' | 'Downloading…' | 'Restarting…' | 'ready'>();
  let error = $state('');
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());

  async function run(action: () => Promise<typeof step>) {
    if (step) return;
    error = '';
    try { step = await action(); }
    catch (cause) {
      step = undefined;
      if (!lifetime.signal.aborted && !handleUnauthorized(cause)) error = cause instanceof Error ? cause.message : 'Could not update Pilot.';
    }
    updating = false;
  }

  const check = () => run(async () => {
    step = 'Checking…';
    newest = await api<Newest>('updates', 'GET', undefined, lifetime.signal);
    return undefined;
  });

  const update = ({ version, restarts }: Newest) => run(async () => {
    updating = true;
    step = 'Downloading…';
    try { await api('updates', 'POST', { version }); }
    // Pilot can be gone before its answer is here.
    catch (cause) { if (!restarts || !(cause instanceof Unreachable)) throw cause; }
    if (!restarts) return 'ready';
    step = 'Restarting…';
    for (let tries = 0; tries < 60; tries++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      try {
        const { build } = await api<{ build: { version: string } }>('agent', 'GET', undefined, AbortSignal.timeout(5000));
        if (build.version === current) continue;
      } catch (cause) { if (!(cause instanceof ApiError && cause.status === 401)) continue; }
      reload();
      return step; // The page is on its way out.
    }
    throw new Error(`Pilot has not come back with version ${version}. Reload this page in a minute.`);
  });
</script>

<div class="updates">
  <div role="status">
    {#if step === 'ready'}
      <p><strong>Pilot {newest!.version} is ready.</strong> Stop Pilot in its terminal and start it again to use it.</p>
    {:else if newest?.newer}
      <p><strong>Pilot {newest.version} is available.</strong>
        <a href={'https://github.com/starbayhq/pilot/releases/tag/v' + newest.version} target="_blank" rel="noopener noreferrer" aria-describedby="settings-new-tab">What’s new</a></p>
      <p>{newest.restarts ? 'Pilot restarts for it. A running reply continues afterwards.'
        : newest.installable ? 'Pilot uses it after you restart it.'
        : 'You built this Pilot from its source. To update it, run git pull and node scripts/first-start.mjs in its folder.'}</p>
    {:else if newest}<p>You have the newest version.</p>{/if}
  </div>
  {#if newest?.newer && newest.installable}
    {#if step !== 'ready'}<button onclick={() => update(newest!)}>{step ?? 'Update'}</button>{/if}
  {:else if !newest?.newer}
    <button onclick={check}>{step ?? 'Check for updates'}</button>
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</div>

<style>
  .updates { margin-top:.5rem; }
  p { margin:0 0 .5rem; color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; text-wrap:pretty; }
  strong { color:var(--pilot-foreground); font-weight:600; }
  a { color:var(--accent-text); text-underline-offset:.22em; }
  button { font-size:.8rem; }
  .error { margin:.5rem 0 0; color:var(--danger); }
</style>
