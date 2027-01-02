import { untrack } from 'svelte';
import type { Addon } from './addon-page';
import { api } from './api';
import type { SwitcherItem } from './CommandSwitcher.svelte';
import { builtIn, loadUiExtensions, UiRegistry } from './load-ui-extensions';
import { setThemes } from './themes';
import type { UiContext } from './ui-extensions';

const builtInKey = 'pilot.addons';
/** The built-in add-ons that were on at the last visit. They load with the page, so their fonts and layout don't arrive late. */
function rememberedAddons() {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(builtInKey)!);
    if (Array.isArray(ids)) return ids.filter(id => typeof id === 'string' && Object.hasOwn(builtIn, id));
  } catch { /* Start with the defaults. */ }
  return Object.keys(builtIn);
}

// Browser modules load once, but server capabilities belong to a signed-in session.
export function createExtensions(reserved: string[], ready: () => boolean, handleUnauthorized: (e: unknown) => boolean) {
  const starting = loadUiExtensions(reserved, Object.fromEntries(rememberedAddons().map(id => ['addon.' + id, builtIn[id]])));
  let registry = $state.raw(new UiRegistry());
  let host = $state.raw<readonly string[]>();
  let checked = $state(false);
  let request: AbortController | undefined;

  async function refresh() {
    if (!ready()) return;
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    try {
      const names = await api<string[]>('extensions', 'GET', undefined, signal);
      if (!signal.aborted) host = names;
    } catch (error) {
      // Keep the last known list and open extension panels on failure.
      if (!signal.aborted) handleUnauthorized(error);
    } finally { if (!signal.aborted) { request = undefined; checked = true; } }
  }
  // The workspace doesn't wait for the other add-ons.
  let changes = 0, failed = false, known = false, addonsLoaded = $state(false);
  async function loadAddons() {
    const change = ++changes;
    try {
      const all = await api<Addon[]>('addons');
      failed = false;
      if (change !== changes) return;
      setThemes(all.flatMap(addon => addon.themes ?? []));
      const { pageModules } = await import('./addon-page');
      const added = await loadUiExtensions(reserved, pageModules(all));
      if (change !== changes) return;
      registry = added;
      known = true;
      const own = all.flatMap(({ id, on, source }) => on && source === 'Pilot' && Object.hasOwn(builtIn, id) ? [id] : []);
      try { localStorage.setItem(builtInKey, JSON.stringify(own)); } catch { /* Storage is optional. */ }
    } catch (error) { failed = true; if (!handleUnauthorized(error)) console.error('Could not load add-ons.', error); }
    finally { if (change === changes) addonsLoaded = true; }
  }
  $effect(() => { if (ready()) untrack(() => void loadAddons()); });
  $effect(() => {
    if (!ready()) return;
    void refresh();
    return () => { request?.abort(); request = undefined; host = undefined; checked = addonsLoaded = false; };
  });

  async function search(query: string, context: UiContext): Promise<SwitcherItem[]> {
    const results = await Promise.all(registry.search.map(async ({ id, search }) => {
      try {
        return (await search(query, context)).map(item => ({
          ...item, id: id + ':' + item.id, group: 'Add-ons' as const
        }));
      } catch (error) {
        console.error('Could not search extension ' + id, error);
        return [];
      }
    }));
    return results.flat();
  }

  return {
    refresh, search, loadAddons,
    get ids() { return registry.ids; },
    async load() {
      const remembered = await starting;
      if (!known) registry = remembered;
    },
    /** Try again what could not load. */
    ensureHost() {
      if (!host && !request) void refresh();
      if (failed) void loadAddons();
    },
    get registry() { return registry; },
    /** A panel can still turn up. */
    get loading() { return !checked || !addonsLoaded; },
    get host() { return host; }
  };
}
