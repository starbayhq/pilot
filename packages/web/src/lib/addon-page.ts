import AddonView from './AddonView.svelte';
import { api, apiPath } from './api';
import type { Theme } from './themes';
import type { PanelComponent, UiComponent, UiContext, UiExtension, UiPassage } from './ui-extensions';

/** `source` is “Pilot” for one that comes with Pilot. */
export type Addon = { id: string; name: string; description: string; source: string; on: boolean; version?: string; web?: true;
  themes?: Theme[]; error?: string };

/** What an add-on's page part gets. It has no access to Svelte, so a change reaches it through `update`. */
export type AddonContext = UiContext & {
  /** Call the add-on's own request handler on the server. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** The address of a path there, for a link. */
  address(path: string): string;
  /** Connect the MCP server that the add-on is for, or give it another address or key. It gets the add-on's ID as its name. */
  connect(server: { url: string; headers?: Record<string, string> }): Promise<void>;
};
export type AddonMounted = { update?(context: AddonContext): void; destroy?(): void; beforeLeave?(back: boolean): boolean | Promise<boolean> };
export type AddonMount = (element: HTMLElement, context: AddonContext) => AddonMounted | void;

const slots = ['newConversation', 'composerActions', 'sidebar', 'headerActions', 'appearance', 'settings'] as const;

/** Turn an add-on's plain functions into an extension of the page. The caller checks commands, search and names. */
export function pageExtension(id: string, page: Record<string, unknown> | undefined): UiExtension {
  if (typeof page !== 'object' || page === null) throw new Error('web.js has no default export.');
  const address = (path: string) => apiPath(`extensions/${id}/${path.replace(/^\//, '')}`);
  const withRequest = (context: UiContext): AddonContext => ({ ...context, address,
    request: (path, init) => fetch(address(path), init),
    async connect(entry) {
      const { confirmChange } = await import('./passkey');
      const name = id.slice('addon.'.length), { servers } = await api<{ servers: { name: string }[] }>('mcp/servers');
      await confirmChange({ mcp: true });
      if (servers.some(server => server.name === name)) await api('mcp/servers/' + name, 'PATCH', { entry });
      else await api('mcp/servers', 'POST', { name, entry });
      await context.refreshHostExtensions?.();
    } });
  function component(name: string, mount: unknown) {
    if (typeof mount !== 'function') throw new Error(`Expected a function for ${name}.`);
    const view: PanelComponent = (anchor, props) => AddonView(anchor, { mount: mount as AddonMount, get context() { return withRequest(props.context); } });
    return view;
  }
  const { commands, selectionActions, search, panel } = page as Pick<UiExtension, 'commands' | 'selectionActions' | 'search'> & {
    panel?(context: AddonContext): { title: string; view: AddonMount } | undefined;
  };
  let view: { mount: AddonMount; component: PanelComponent } | undefined;
  return {
    id,
    ...commands && { commands: !Array.isArray(commands) ? commands : commands.map(command => command && { ...command,
      ...command.available && { available: (context: UiContext) => command.available!(withRequest(context)) },
      run: typeof command.run === 'function' ? (context: UiContext) => command.run(withRequest(context)) : command.run }) },
    ...selectionActions && { selectionActions: !Array.isArray(selectionActions) ? selectionActions : selectionActions.map(action => action && { ...action,
      ...action.available && { available: (context: UiContext) => action.available!(withRequest(context)) },
      run: typeof action.run === 'function' ? (passage: UiPassage, context: UiContext) => action.run(passage, withRequest(context)) : action.run }) },
    ...search && { search: typeof search === 'function' ? (query: string, context: UiContext) => search(query, withRequest(context)) : search },
    ...panel && { panel: typeof panel !== 'function' ? panel : (context: UiContext) => {
      const shown = panel(withRequest(context));
      if (!shown) return;
      // The same function keeps its view. A new component would rebuild it with every change to the draft.
      if (!view || view.mount !== shown.view) view = { mount: shown.view, component: component('the panel’s view', shown.view) };
      return { title: shown.title, component: view.component };
    } },
    ...Object.fromEntries(slots.flatMap(slot => page[slot] === undefined ? [] : [[slot, component(slot, page[slot]) as UiComponent]]))
  };
}

const loaded = new Map<string, UiExtension>();
/** These come with Pilot and use its components, so their page parts are built with it. */
const own: Record<string, () => Promise<UiExtension>> = { notes: async () => (await import('../addons/notes/index')).default };
/**
 * One loader for each add-on with a page part. The address holds its version, so an update is never served from a cache.
 * The same version gives the same components. A change to one add-on leaves the views of the others alone.
 */
export const pageModules = (addons: readonly Addon[]) => Object.fromEntries(addons.flatMap(({ id, version, web, on, source }) => {
  const name = 'addon.' + id;
  if (on && source === 'Pilot' && own[id]) return [[name, own[id]]];
  if (!web) return [];
  const address = apiPath(`addons/${id}/${version}/web.js`);
  return [[name, async () => {
    const page = loaded.get(address) ?? pageExtension(name, (await import(/* @vite-ignore */ address)).default);
    loaded.set(address, page);
    return page;
  }]];
}));
