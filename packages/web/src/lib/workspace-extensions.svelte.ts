import { untrack } from 'svelte';
import type { Addon } from './addon-page';
import { api } from './api';
import { bundledMcpForms } from './bundled-ui-extensions';
import type { SwitcherItem } from './CommandSwitcher.svelte';
import { readDisabledExtensions, setExtensionEnabled } from './extension-preferences';
import { installedModules, loadUiExtensions, UiRegistry } from './load-ui-extensions';
import { setThemes } from './themes';
import type { UiContext } from './ui-extensions';

// Browser modules load once, but server capabilities belong to a signed-in session.
export function createExtensions(reserved: string[], ready: () => boolean, handleUnauthorized: (e: unknown) => boolean) {
  const modules = installedModules();
  // A Git pin with the same ID keeps its usual startup and reload behavior.
  const optIn = bundledMcpForms.filter(id => !(id in modules));
  const startup = Object.keys(modules);
  const installed = [...startup, ...optIn].sort();
  const saved = readDisabledExtensions(installed, optIn);
  let savedDisabled = $state.raw(saved);
  function readPreferences() { savedDisabled = readDisabledExtensions(installed, optIn); }
  const initial = document.documentElement.dataset.disabledExtensions;
  const disabled = initial ? new Set<string>(JSON.parse(initial)) : saved;
  const loading = loadUiExtensions(reserved, modules, disabled);
  let registry = $state.raw(new UiRegistry());
  const mcpForms = $derived(optIn.filter(id => !savedDisabled.has(id)));
  const ids = $derived([...registry.ids, ...mcpForms].sort());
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
  // The workspace doesn't wait for add-ons.
  let changes = 0, hasAddons = false, failed = false, addonsLoaded = $state(false);
  async function loadAddons() {
    const change = ++changes;
    try {
      const all = await api<Addon[]>('addons');
      failed = false;
      if (change === changes) setThemes(all.flatMap(addon => addon.themes ?? []));
      const { pageModules } = await import('./addon-page');
      const pages = pageModules(all), some = Object.keys(pages).length > 0;
      if (!some && !hasAddons) return;
      const added = await loadUiExtensions(reserved, { ...modules, ...pages }, disabled);
      if (change !== changes) return;
      hasAddons = some;
      registry = added;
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
    installed, refresh, search, readPreferences, loadAddons,
    get ids() { return ids; },
    get mcpForms() { return mcpForms; },
    get savedDisabled() { return savedDisabled; },
    get needsReload() { return startup.some(id => savedDisabled.has(id) !== disabled.has(id)); },
    toggle(id: string, enabled: boolean) { setExtensionEnabled(id, enabled, optIn); readPreferences(); },
    async load() { registry = await loading; },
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
