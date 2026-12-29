import { api } from './api';
import type { SwitcherItem } from './CommandSwitcher.svelte';
import { readDisabledExtensions, setExtensionEnabled } from './extension-preferences';
import { installedModules, loadUiExtensions, UiRegistry } from './load-ui-extensions';
import type { UiContext } from './ui-extensions';

// Browser modules load once, but server capabilities belong to a signed-in session.
export function createExtensions(reserved: string[], ready: () => boolean, handleUnauthorized: (e: unknown) => boolean) {
  const modules = installedModules();
  // The bundled Discourse form loads from MCP settings, unless an older Git pin owns the ID.
  const optIn = 'discourse' in modules ? undefined : 'discourse';
  const startup = Object.keys(modules);
  const installed = (optIn ? [...startup, optIn] : startup).sort();
  const saved = readDisabledExtensions(installed, optIn);
  let savedDisabled = $state.raw(saved);
  function readPreferences() { savedDisabled = readDisabledExtensions(installed, optIn); }
  const initial = document.documentElement.dataset.disabledExtensions;
  const disabled = initial ? new Set<string>(JSON.parse(initial)) : saved;
  const loading = loadUiExtensions(reserved, modules, disabled);
  let registry = $state.raw(new UiRegistry());
  const discourse = $derived(!!optIn && !savedDisabled.has(optIn));
  const ids = $derived(discourse ? [...registry.ids, 'discourse'].sort() : registry.ids);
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
  $effect(() => {
    if (!ready()) return;
    if (registry.usesHostExtensions) void refresh();
    return () => { request?.abort(); request = undefined; host = undefined; checked = false; };
  });

  async function search(query: string, context: UiContext): Promise<SwitcherItem[]> {
    const results = await Promise.all(registry.search.map(async ({ id, search }) => {
      try {
        return (await search(query, context)).map(item => ({
          ...item, id: id + ':' + item.id, group: 'Extensions' as const
        }));
      } catch (error) {
        console.error('Could not search extension ' + id, error);
        return [];
      }
    }));
    return results.flat();
  }

  return {
    installed, refresh, search, readPreferences,
    get ids() { return ids; },
    get discourse() { return discourse; },
    get savedDisabled() { return savedDisabled; },
    get needsReload() { return startup.some(id => savedDisabled.has(id) !== disabled.has(id)); },
    toggle(id: string, enabled: boolean) { setExtensionEnabled(id, enabled, optIn); readPreferences(); },
    async load() { registry = await loading; },
    ensureHost() { if (!host && !request) void refresh(); },
    get registry() { return registry; },
    get checkingHost() { return registry.usesHostExtensions && !checked; },
    get host() { return host; }
  };
}
