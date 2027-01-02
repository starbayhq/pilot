import { mkdirSync, watch, type FSWatcher } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JsonValue } from '@earendil-works/chord/json';
import { CompactionTask, GenerationTask, LiveDoc, ToolTask, defineDoc, hook } from '@earendil-works/pi-durable';
import type { HostExtension, HostProvider, PilotRuntime } from '@starbayhq/pilot-core';
import { Marked } from 'marked';
import { addonName, addonRoot, currentAddons, ownSource, readAddonFolder, type AddonFiles, type AddonTheme, type CurrentAddon } from './addon-files.ts';
import { builtins } from './builtins.ts';
import { chatExtension, checkModule, type ExtensionFetch } from './extensions.ts';
import type { McpAddonFor, McpServers } from './mcp.ts';
import type { Messenger, Messengers } from './messengers.ts';

/** What Settings shows. An add-on with an error may still run its previous version. */
export type AddonStatus = {
  id: string; name: string; description: string; source: string; on: boolean;
  /** The version in use. */
  version?: string;
  /** It turns something on and off that Pilot has built in for the model. */
  feature?: true;
  /** About how many tokens its tools add to each request. */
  tokens?: number;
  web?: true;
  themes?: AddonTheme[];
  error?: string;
};
type Loaded = Pick<AddonFiles, 'id' | 'name' | 'description' | 'version' | 'files' | 'parts' | 'themes'> & { dir: string; extension?: HostExtension; fetch?: ExtensionFetch; mcp?: McpAddonFor; messenger?: Messenger; providers?: HostProvider[] };

const webTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.wasm': 'application/wasm'
};

/**
 * Pi compares hooks, documents and signals by identity, and a bundled Pilot has Pi inside it. An add-on gets this Pi
 * because its own copy would silently do nothing.
 */
function piFor(id: string) {
  return {
    hook, GenerationTask, ToolTask, CompactionTask, LiveDoc,
    /** State of one chat. It is saved together with the messages. */
    chatState: <T extends Record<string, JsonValue>>(key: string, initial: () => T) => defineDoc<T>({
      kind: `${addonName(id)}.${key}`, version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial, checkpointWhen: () => true
    }),
    /** A follow-up for the model. The chat shows `shown` as a notice, not as a message from the user. */
    notice: (shown: string, text: string) => [{ type: 'text' as const, notice: shown,
      text: '[Automatic notice from Pilot, not from the user. It grants no permission.]\n' + text }]
  };
}
export type AddonPi = ReturnType<typeof piFor>;

async function loadServer(dataDir: string, { id, version, dir }: Pick<Loaded, 'id' | 'version' | 'dir'>, { mcpServer, reload }: { mcpServer: McpServers['use']; reload(): Promise<void> }) {
  let exported = (await import(pathToFileURL(join(dir, 'server.mjs')).href + '?' + version)).default;
  if (typeof exported === 'function') {
    exported = await exported({
      pi: piFor(id),
      /** The Markdown parser that Pilot uses itself. */
      Marked,
      /** An MCP server that is connected, to call its tools. */
      mcpServer,
      /** Runs this function again, such as after the owner has changed a setting that its tools or models depend on. */
      reload,
      get dataDir() {
        const dir = join(dataDir, 'extensions', addonName(id));
        mkdirSync(dir, { mode: 0o700, recursive: true });
        return dir;
      }
    });
  }
  const mod = checkModule(typeof exported === 'object' && exported ? { ...exported, name: addonName(id) } : exported);
  const prefix = id.replaceAll('-', '_');
  const tools = mod.tools?.map((tool: NonNullable<HostExtension['tools']>[number] & { approval?: { scope: string } }) => {
    const name = prefix + '__' + tool.name;
    if (!/^[\w-]{1,64}$/.test(name)) throw new Error(`Use up to ${62 - prefix.length} letters, digits, hyphens and underscores for the tool name ${tool.name}.`);
    // One answer covers a scope, so two add-ons must never share one.
    return { ...tool, name, ...tool.approval && { approval: { ...tool.approval, scope: `${addonName(id)}:${tool.approval.scope}` } } };
  });
  if (tools && new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('Two tools have the same name.');
  const sections = mod.sections?.map(section => ({ ...section, key: `addon_${prefix}_${section.key}` }));
  return { extension: chatExtension({ ...mod, ...tools && { tools }, ...sections && { sections } }), fetch: mod.fetch, mcp: mod.mcp, messenger: mod.messenger,
    providers: mod.providers?.length ? await modelProviders(addonName(id), mod.providers) : undefined };
}

/** The add-on's name in front keeps its models apart from all others. With a single provider, that is the whole ID. */
async function modelProviders(name: string, inputs: readonly { id?: string; destination?: string }[]): Promise<HostProvider[]> {
  const { modelProvider } = await import('./model-provider.ts');
  const ids = inputs.map(({ id }) => id === undefined ? name : name + '.' + id);
  if (new Set(ids).size !== ids.length) throw new Error('Give each model provider its own id.');
  return inputs.map((input, index) => {
    const item = modelProvider({ ...input, id: ids[index] });
    return item.destination ? { ...item, destination: name + '/' + item.destination } : item;
  });
}

export type Addons = Awaited<ReturnType<typeof openAddons>>;

/** Add-ons in the data directory. They load at the start and again whenever the owner changes them. */
export async function openAddons(dataDir: string, routes: Map<string, ExtensionFetch>, messengers?: Messengers, enabledExtensions?: readonly string[]) {
  const features = new Set(builtins.flatMap(({ addon }) => addon ?? []));
  const available = new Set(builtins.flatMap(({ addon, name }) => addon && (enabledExtensions?.includes(name) ?? true) ? [addon] : []));
  const loaded = new Map<string, Loaded>();
  let statuses: AddonStatus[] = [];
  let install: PilotRuntime['installExtension'] | undefined;
  let setProviders: PilotRuntime['setModelProviders'] | undefined;
  let servers: McpServers | undefined;
  let toolTokens = (_extension: string) => 0;
  let closed = false;
  let loading: string | undefined;

  async function unload(id: string) {
    const addon = loaded.get(id);
    if (!addon) return;
    loaded.delete(id);
    routes.delete(addonName(id));
    // Pi keeps an extension that chats have selected. An empty one in its place gives them nothing.
    if (addon.extension) install?.({ name: addonName(id), available: () => false });
    if (addon.providers) setProviders?.([], addon.providers);
    if (addon.mcp) servers?.rebuild();
    await messengers?.set(id);
  }

  async function load(id: string, { version, dir }: Pick<CurrentAddon, 'version' | 'dir'>) {
    const addon = await readAddonFolder(dir).catch(error => {
      throw error.code === 'ENOENT' ? new Error('Its files are missing. Add it again.') : error;
    });
    if (addon.id !== id || addon.version !== version) throw new Error('Its files have changed on disk. Add it again.');
    loading = id;
    let server;
    try { server = addon.parts.server ? await loadServer(dataDir, { id, version, dir }, { mcpServer: name => servers?.use(name), reload: () => reload(id) }) : undefined; }
    finally { loading = undefined; }
    if (closed) return;
    const before = loaded.get(id);
    if (server?.extension) install?.(server.extension);
    else if (before?.extension) install?.({ name: addonName(id), available: () => false });
    if (server?.fetch) routes.set(addonName(id), server.fetch);
    else routes.delete(addonName(id));
    if (server?.providers || before?.providers) setProviders?.(server?.providers ?? [], before?.providers);
    // The rest is on disk.
    const files = new Map([...addon.files].filter(([path]) => path.endsWith('/SKILL.md') || (addon.parts.web && extname(path) in webTypes)));
    loaded.set(id, { ...addon, dir, files, ...server });
    if (server?.mcp || before?.mcp) servers?.rebuild();
    await messengers?.set(id, server?.messenger);
  }

  async function sync() {
    const current = await currentAddons(dataDir);
    // config.toml leaves out the feature behind it, so there is nothing to turn on.
    for (const id of features.difference(available)) if (current[id]?.source === ownSource) delete current[id];
    for (const id of loaded.keys()) if (!current[id] || current[id].off) await unload(id);
    const next: AddonStatus[] = [];
    for (const [id, addon] of Object.entries(current)) {
      let error: string | undefined;
      if (!addon.off && loaded.get(id)?.version !== addon.version) {
        // Node remembers a failed import, so trying the same files again needs a restart or a new version.
        const known = statuses.find(status => status.id === id);
        try { await load(id, addon); }
        catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
          if (known?.error !== error) console.warn(`Add-on ${id} could not load. ${error}`);
        }
      }
      const running = loaded.get(id);
      // Show an add-on that is off, or that never loaded, by the name it gives itself.
      const info = running ?? await readAddonFolder(addon.dir).catch(() => undefined);
      const feature = addon.source === ownSource && features.has(id);
      const tokens = (feature ? builtins.filter(builtin => builtin.addon === id).map(({ name }) => name) : [addonName(id)]).reduce((sum, name) => sum + toolTokens(name), 0);
      next.push({ id, name: info?.name ?? id, description: info?.description ?? '', source: addon.source, on: !addon.off,
        ...running && { version: running.version }, ...feature && { feature: true as const }, ...tokens && { tokens }, ...running?.parts.web && { web: true as const },
        ...running?.themes.length && { themes: running.themes }, ...error && { error } });
    }
    statuses = next;
  }

  // One at a time: a change during a load waits, and the last one sees the final state.
  let line: Promise<void> = Promise.resolve();
  const queue = () => line = line.then(() => closed ? undefined : sync()).catch(error => { console.warn(error.message); });
  async function reload(id: string) {
    // It would wait for itself, and everything else for it.
    if (loading === id) throw new Error('Call reload() after the add-on has loaded.');
    const work = line.then(async () => {
      const addon = loaded.get(id);
      if (addon && !closed) await load(id, addon);
    });
    line = work.catch(() => {});
    return work;
  }
  await mkdir(addonRoot(dataDir), { mode: 0o700, recursive: true });
  await queue();
  let pending: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(addonRoot(dataDir), { persistent: false }, (_event, file) => {
      if (file !== null && file !== 'addons.json') return;
      clearTimeout(pending);
      pending = setTimeout(queue, 50);
    });
    watcher.on('error', () => watcher?.close());
  } catch { /* The system can run out of watchers. Opening Settings → Add-ons still loads what changed. */ }

  return {
    on: (id: string) => loaded.has(id),
    extensions: () => [...loaded.values()].flatMap(addon => addon.extension ?? []),
    modelProviders: () => [...loaded.values()].flatMap(addon => addon.providers ?? []),
    /** From now on, chats get changes while Pilot runs. */
    start(runtime: Pick<PilotRuntime, 'installExtension' | 'setModelProviders' | 'toolTokens'>, mcpServers?: McpServers) {
      install = runtime.installExtension;
      setProviders = runtime.setModelProviders;
      toolTokens = runtime.toolTokens;
      servers = mcpServers;
    },
    /** The first add-on that is about this server. */
    mcp(server: Parameters<McpAddonFor>[0]) {
      for (const [id, addon] of loaded) {
        // Without it, the server works like any other and asks before each change.
        try {
          const added = addon.mcp?.(server);
          if (added) return added;
        } catch (error) { console.warn(`Add-on ${id} could not join ${server.name}. ${error instanceof Error ? error.message : error}`); }
      }
    },
    async list() {
      await queue();
      return statuses;
    },
    /** A file for the page. Only add-ons that are on have any. */
    file(id: string, version: string, path: string) {
      const addon = loaded.get(id);
      const type = webTypes[extname(path)];
      const data = type && addon?.version === version ? addon.files.get(path) : undefined;
      return data && { data, type: type! };
    },
    skills: () => [...loaded.values()].flatMap(({ dir, parts, files }) =>
      parts.skills.map(name => ({ name, text: files.get(`skills/${name}/SKILL.md`)!.toString(), dir: join(dir, 'skills', name) }))),
    close() {
      closed = true;
      clearTimeout(pending);
      watcher?.close();
    }
  };
}
