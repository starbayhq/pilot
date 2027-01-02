import type { McpServerView } from '@starbayhq/pilot-core/contracts';
import AddonView from './AddonView.svelte';
import { api, ApiError, apiPath } from './api';
import { builtIn, slots } from './load-ui-extensions';
import type { Theme } from './themes';
import type { PanelComponent, UiComponent, UiContext, UiExtension, UiPassage } from './ui-extensions';

/** `source` is “Pilot” for one that comes with Pilot. */
export type Addon = { id: string; name: string; description: string; source: string; on: boolean; version?: string; web?: true;
  /** It turns something on and off that Pilot has built in for the model. */
  feature?: true;
  /** About how many tokens its tools add to each request. */
  tokens?: number;
  themes?: Theme[]; error?: string };

/** What an add-on's page part gets. It has no access to Svelte, so a change reaches it through `update`. */
export type AddonContext = UiContext & {
  /** Ask for the passkey, where Pilot has them, before a request that the add-on's server part confirms. */
  confirm(): Promise<void>;
  /** Call the add-on's own request handler on the server. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** The address of a path there, for a link. */
  address(path: string): string;
  /** The MCP servers that the add-on connected. */
  servers(): Promise<AddonServer[]>;
  /**
   * Connect an MCP server for the add-on, or change the one of that name. It gets the add-on's ID as its name. Others
   * get a number after it, such as `recipes-2`. A server with a `scope` has a sign-in, and Pilot asks for only those rights.
   */
  connect(server: { name?: string; url: string; headers?: Record<string, string>; scope?: string; protocol?: string }): Promise<void>;
  /** Leave for the sign-in page of a server. Afterwards the user comes back to Settings. */
  signIn(name?: string): Promise<void>;
};
export type AddonServer = Pick<McpServerView, 'name' | 'state' | 'message' | 'scope'> & { url: string };
export type AddonMounted = { update?(context: AddonContext): void; destroy?(): void; beforeLeave?(back: boolean): boolean | Promise<boolean> };
export type AddonMount = (element: HTMLElement, context: AddonContext) => AddonMounted | void;

/** Turn an add-on's plain functions into an extension of the page. The caller checks commands, search and names. */
export function pageExtension(id: string, page: Record<string, unknown> | undefined): UiExtension {
  if (typeof page !== 'object' || page === null) throw new Error('web.js has no default export.');
  const address = (path: string) => apiPath(`extensions/${id}/${path.replace(/^\//, '')}`);
  const own = id.slice('addon.'.length);
  async function servers() {
    const { servers } = await api<{ servers: McpServerView[] }>('mcp/servers');
    return servers.filter(({ name }) => name.startsWith(own) && /^(-\d+)?$/.test(name.slice(own.length)))
      .map(({ name, target, state, message, scope }): AddonServer => ({ name, url: target, state, message, scope }));
  }
  const confirm = async (change: { mcp: true } | { addons: true }) => { await (await import('./passkey')).confirmChange(change); };
  const withRequest = (context: UiContext): AddonContext => ({ ...context, address, servers, confirm: () => confirm({ addons: true }),
    request: (path, init) => fetch(address(path), init),
    async connect({ name = own, ...entry }) {
      const known = (await servers()).some(server => server.name === name);
      await confirm({ mcp: true });
      if (known) await api('mcp/servers/' + name, 'PATCH', { connect: entry });
      else await api('mcp/servers', 'POST', { name, entry });
      await context.refreshHostExtensions?.();
    },
    async signIn(name = own) {
      await confirm({ mcp: true });
      const { url } = await api<{ url?: string }>(`mcp/servers/${name}/sign-in`, 'POST').catch(error => {
        if (error instanceof ApiError && error.authorizationServer) return { url: undefined };
        throw error;
      });
      if (!url) throw new Error(`This sign-in needs more from you. Open ${name} in Settings → MCP and choose Sign in there.`);
      try { sessionStorage.setItem('pilot.mcp-sign-in', name); } catch { /* Storage is optional. */ }
      location.assign(url);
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
/**
 * One loader for each add-on with a page part. The address holds its version, so an update is never served from a cache.
 * The same version gives the same components. A change to one add-on leaves the views of the others alone.
 */
export const pageModules = (addons: readonly Addon[]) => Object.fromEntries(addons.flatMap(({ id, version, web, on, source }) => {
  const name = 'addon.' + id;
  if (on && source === 'Pilot' && builtIn[id]) return [[name, builtIn[id]]];
  if (!web) return [];
  const address = apiPath(`addons/${id}/${version}/web.js`);
  return [[name, async () => {
    const page = loaded.get(address) ?? pageExtension(name, (await import(/* @vite-ignore */ address)).default);
    loaded.set(address, page);
    return page;
  }]];
}));
