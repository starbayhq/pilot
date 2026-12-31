import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import { RuntimeError, type HostExtension } from '@starbayhq/pilot-core';
import type { McpIssue, McpServerView, McpState } from '@starbayhq/pilot-core/contracts';
import { logbookExtensionName, mcpExtensionPrefix, mcpToolPrefix } from './extension-names.ts';
import { digest, parseMcpServer, parseSavedServer, record, redact, type McpServer } from './mcp-config.ts';
import { mcpPrograms } from './mcp-confine.ts';
import { CatalogError, mcpConnections, type Catalog } from './mcp-connections.ts';
import { discourseSignIn, removeDiscourse, removeUnusedProfiles } from './mcp-discourse.ts';
import { mcpOAuth } from './mcp-oauth.ts';
import { mcpDeclarations, mcpExtension, offered } from './mcp-tools.ts';
import { logbookFolders, logbookNotes, logbookPath } from './logbook.ts';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';

type Entry = Record<string, unknown>;
type Managed = {
  server: McpServer; id: string; entry?: Entry; state: McpState; message?: string;
  extension: HostExtension; catalog?: Catalog; retry?: NodeJS.Timeout; backoff?: number;
  logbook?: ReturnType<typeof logbookNotes>;
  notes?: ReturnType<typeof logbookFolders>;
};
export type McpServers = Awaited<ReturnType<typeof loadMcpExtensions>>;

const settingsLimit = 2 * 1024 * 1024;
const cacheLimit = 32 * 1024 * 1024;
async function read(path: string, limit: number) {
  const text = await readPrivateFile(path, limit).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (text === undefined) return;
  try { return JSON.parse(text); }
  catch { throw new Error(`Invalid JSON in ${path}.`); }
}

/** Restore declarations under the store lock. Only start talking to servers after the registry is available. */
export async function loadMcpExtensions(data: string, servers: readonly McpServer[], installed: readonly HostExtension[] = [], ownerFile?: string, editable = true, own?: readonly string[]) {
  const path = join(data, 'mcp.json');
  const cache = join(data, 'mcp-tools.json');
  const folderFile = join(data, 'logbook-folders.json');
  // An existing operator file here must never turn unselected entries into active Settings servers.
  const ownerPaths = ownerFile ? [ownerFile, await realpath(ownerFile).catch(() => undefined)] : [];
  if (ownerPaths.includes(cache) || ownerPaths.includes(join(data, 'mcp-oauth.json')) || ownerPaths.includes(folderFile)) {
    throw new Error(`Move ${ownerFile} outside the data directory and update mcp.config. Pilot uses this path for its own MCP files.`);
  }
  const reserved = ownerPaths.includes(path);
  const useSettings = editable && !reserved;
  const settings = useSettings ? await read(path, settingsLimit) : undefined;
  if (settings !== undefined && !record(settings?.mcpServers)) throw new Error('Expected mcpServers in the private mcp.json file.');
  const saved = await read(cache, cacheLimit).catch(() => { console.warn('MCP: could not read saved tools. Refreshing them.'); });
  let allowed = await read(folderFile, settingsLimit).catch(() => { console.warn('Logbook: could not read folders. Asking before changes.'); });
  const allowSearch = !installed.some(ext => ext.name === 'tool-search' || ext.tools?.some(tool => tool.name === TOOL_SEARCH_TOOL_NAME));
  const conflict = installed.some(ext => ext.tools?.some(tool => tool.name.startsWith(mcpToolPrefix)));
  const managed = new Map<string, Managed>();
  let install: ((extension: HostExtension) => void) | undefined;
  let closed = false;
  let changes = Promise.resolve();
  let saving = Promise.resolve();
  const oauth = await mcpOAuth(data, managed);
  const programs = mcpPrograms(data, own);
  const pool = mcpConnections(data, listed, failed, oauth, programs, (server, ms) => {
    // A tool call can set a wait without scheduling discovery. Coalesce changes into one check.
    const m = managed.get(server.name);
    if (!closed && m?.server === server && !m.retry) retry(m, ms);
  });
  const discourse = discourseSignIn(data, name => managed.has(name), async (name, entry, signal) => {
    const retry = entry.discourse ? [...managed.values()].find(m =>
      m.entry?.discourse && m.entry.url === entry.url && !oauth.connected(m.server.name)) : undefined;
    if (retry) name = retry.server.name;
    // A callback or a later Connect may win while the file is being written or the client is registering.
    const unsigned = (attempt: Managed) => () => managed.get(name) === attempt && !oauth.connected(name);
    await change(name, { entry }, !retry, signal ? () => !signal.aborted : retry && unsigned(retry));
    const attempt = find(name);
    return { name, discard: () => change(name, undefined, false, unsigned(attempt)) };
  });

  let saveQueued = false;
  function save() {
    // A queued write sees every catalog change up to the moment it starts.
    if (saveQueued) return;
    saveQueued = true;
    saving = saving.then(async () => {
      saveQueued = false;
      const contents = JSON.stringify(Object.fromEntries(Array.from(managed, ([name, { id, catalog }]) => [name, { id, catalog }])));
      if (Buffer.byteLength(contents) > cacheLimit) throw new Error();
      await replacePrivateFile(cache, contents);
    }).catch(() => { console.warn('MCP: could not save tool lists. Check disk space and permissions.'); });
  }
  function search(): HostExtension | undefined {
    if (!allowSearch) return;
    const deferred = [...managed.values()].filter(m => m.extension.tools?.some(tool => tool.deferred));
    if (deferred.length) return { ...createToolSearchExtension(), ...(!deferred.some(m => m.server.offline) && { online: true }) };
  }
  function publish(extension: HostExtension) {
    if (!install || closed) return;
    install(extension);
    if (allowSearch) install(search() ?? { name: 'tool-search', available: () => false });
  }
  function build(m: Managed, catalog: Catalog) {
    const ext = mcpExtension(m.server, m.id, catalog, allowSearch, pool.call, !!oauth.forumAccess(m.server), m.notes);
    const names = new Set<string>();
    for (const other of managed.values()) if (other.server.name !== m.server.name) {
      for (const tool of other.extension.tools ?? []) names.add(tool.name);
    }
    for (const tool of ext.tools ?? []) {
      if (names.has(tool.name)) throw new CatalogError('duplicate provider tool name');
      names.add(tool.name);
    }
    m.extension = ext;
    m.catalog = catalog;
  }
  function listed(server: McpServer, catalog: Catalog) {
    const m = managed.get(server.name);
    if (!m || m.server !== server || closed) return;
    const hadTools = m.extension.tools?.length;
    if (JSON.stringify(m.catalog) !== JSON.stringify(catalog)) {
      build(m, catalog);
      publish(m.extension);
      save();
    }
    // Keep the pending check or backoff when another chat returns a late empty list.
    if (m.extension.tools?.length) cancelRetry(m);
    else if (m.retry) return;
    else if (hadTools) retry(m, 5000);
    m.backoff = undefined;
    m.message = oauth.forumNotice(server);
    m.state = m.retry ? 'starting' : 'ready';
  }
  function failed(server: McpServer, issue: McpIssue | 'signin', message: string, retryMs = 0) {
    const m = managed.get(server.name);
    if (!m || m.server !== server || closed) return;
    // Never put a program's stderr in the log.
    if (m.state !== issue) console.warn('command' in server ? `MCP mcp.${server.name}: ${issue}. See Settings.` : message);
    m.state = issue;
    m.message = message;
    cancelRetry(m);
    if (issue === 'down') {
      m.backoff = Math.min((m.backoff ?? 2500) * 2, 300_000);
      retry(m, Math.max(retryMs, m.backoff));
    }
  }
  function cancelRetry(m: Managed) {
    clearTimeout(m.retry);
    m.retry = undefined;
  }
  function retry(m: Managed, ms: number) {
    // A permissions edit can replace the entry while this timer is running.
    const { name } = m.server;
    m.retry = setTimeout(() => void refresh(find(name)), ms).unref();
  }
  function refresh(m: Managed, manual = false) {
    if (closed || m.state === 'off') return;
    cancelRetry(m);
    if (m.server.discourse && !oauth.connected(m.server.name)) {
      m.state = 'signin';
      m.message = 'Sign in to the forum to connect. If the link expired, choose Sign in again.';
      return;
    }
    // Only Read again or a new sign-in can probe a server before its wait ends.
    const wait = pool.retryAt(m.server) - Date.now();
    if (!manual && wait > 0) return retry(m, wait);
    return pool.refresh(m.server).catch(() => {}); // failed() keeps the last good catalog.
  }
  function prepare(server: McpServer, entry?: Entry): Managed {
    const name = mcpExtensionPrefix + server.name;
    if (conflict) throw new Error('Non-MCP extensions cannot use the reserved mcp__ tool prefix when MCP is enabled.');
    if (installed.some(ext => ext.name === name)) throw new Error(`Extension ${name} is already installed.`);
    const identity = 'url' in server ? [server.url, Object.entries(server.headers ?? {}).sort()]
      : [server.command, server.args, server.cwd, Object.entries(server.env ?? {}).sort()];
    if (server.discourse) identity.push(server.discourse, String(!!server.privateMessages));
    const id = digest([...identity, server.protocol ?? 'auto']);
    const state = entry?.enabled === false ? 'off' : 'starting';
    const logbook = name === logbookExtensionName && state !== 'off' && 'url' in server ? logbookNotes(server, pool.call) : undefined;
    const notes = logbook && editable && !server.problem && 'url' in server ? logbookFolders(
      allowed?.address === digest(server.url) && Array.isArray(allowed.folders) && allowed.folders.every(logbookPath) ? allowed.folders : []) : undefined;
    return { server, entry, id, state, logbook, notes, extension: { name, ...(!server.offline && { online: true }) } };
  }
  function restore(m: Managed) {
    const { name } = m.server;
    if (managed.has(name)) throw new Error(`MCP mcp.${name} is configured twice.`);
    const previous = saved?.[name];
    if (previous?.id === m.id && previous.catalog && m.state !== 'off') {
      try { build(m, previous.catalog); }
      catch { console.warn(`MCP mcp.${name}: invalid saved tools. Refreshing them.`); }
    }
    managed.set(name, m);
  }
  for (const server of servers) restore(prepare(server));
  for (const [name, entry] of Object.entries(settings?.mcpServers ?? {})) restore(prepare(parseSavedServer(name, entry as Entry), entry as Entry));
  await oauth.prune(useSettings);

  // Older releases saved no tools. Give their HTTP servers the same five seconds before replies resume.
  const initial = new Map<Managed, HostExtension>();
  if (!saved && servers.length && existsSync(join(data, 'durable.sqlite'))) {
    const previous = [...managed.values()].filter(m => !m.entry && 'url' in m.server);
    // A crash during discovery must not leave a partial cache that skips this step on the next start.
    saving = Promise.race([Promise.all(previous.map(m => refresh(m))).then(() => {}), delay(5000, undefined, { ref: false })]);
    await saving;
    for (const m of previous) initial.set(m, m.extension);
  }

  // Pilot can stop in the middle of a removal. What no server uses is then revoked and deleted at the next start.
  async function removeUnused() {
    const servers = Array.from(managed.values(), m => m.server);
    // The owner's file can name programs that are switched off or not selected. They keep what they saved.
    const kept = ownerFile ? await readFile(ownerFile, 'utf8').then(text => Object.keys(JSON.parse(text).mcpServers)).catch(() => undefined) : [];
    const results = await Promise.allSettled([oauth.revokeUnused(), removeUnusedProfiles(data, servers),
      kept && programs.removeUnused(servers, kept.filter(name => !managed.has(name)))]);
    if (results.some(r => r.status === 'rejected')) {
      console.warn('MCP: the service of a removed server did not confirm revocation. Revoke Pilot’s access in your account settings there.');
    }
  }

  function describe({ server, entry, state, message, catalog, notes }: Managed): McpServerView {
    const program = 'command' in server;
    const target = program ? [server.command, ...server.args ?? []].join(' ') : server.url;
    const secrets = Object.keys((program ? server.env : server.headers) ?? {});
    const safe = (value: unknown) => typeof value === 'string' ? redact(server, value) : undefined;
    const access = oauth.forumAccess(server) ?? discourse.access(server);
    const forum = access && (program ? server.args?.[2] === '--site' && server.args[3]
      : oauth.connected(server.name) && server.url.endsWith('/mcp') && server.url.slice(0, -4));
    return {
      name: server.name, source: entry ? 'settings' : 'file', kind: program ? 'program' : 'web',
      target: redact(server, target), state, message, discourse: access, privateMessages: server.privateMessages, approval: server.approval, offline: server.offline,
      ...(secrets.length && { secrets }), ...(program && programs.unconfined && { unconfined: true }),
      ...(notes && { newNotes: notes.view }),
      tools: (catalog ? offered(catalog) : []).map(({ name, title, description, annotations }) => ({
        name: redact(server, name, true), title: safe(title ?? annotations?.title), description: safe(description),
        asks: server.approval !== 'never' && annotations?.readOnlyHint !== true
      })),
      // Change access can only fill in an address that is not partly masked.
      ...(forum && redact(server, forum) === forum && { connectedForum: forum })
    };
  }
  function find(name: string) {
    const m = managed.get(name);
    if (!m) throw new RuntimeError(404, 'MCP server not found.');
    return m;
  }
  function checkEditable() {
    if (!editable) throw new RuntimeError(409, 'Settings can’t change MCP servers while pilot.mcp is off in config.toml.');
  }
  function change(name: string, patch?: { entry?: Entry; enabled?: boolean; approval?: 'never' | null; offline?: boolean;
    logbookFolder?: { id: string; folder: string; remove?: boolean } }, add = false, forum?: () => boolean) {
    const write = changes.then(async () => {
      if (closed) throw new RuntimeError(503, 'Pilot is shutting down.');
      checkEditable();
      if (add && (managed.has(name) || !forum && discourse.has(name))) throw new RuntimeError(409, 'This MCP server name is already taken.');
      const old = add ? undefined : find(name);
      if (patch?.logbookFolder) {
        const { id, folder, remove } = patch.logbookFolder;
        if (!old?.notes || old.notes.view.id !== id || !('url' in old.server)) throw new RuntimeError(409, 'Logbook changed. Reload Pilot and try again.');
        if (Object.keys(patch).length !== 1 || !logbookPath(folder)) throw new RuntimeError(400, 'Enter a folder like Pilot/Daily News, without a leading or trailing slash.');
        const folders = new Set(old.notes.view.folders);
        if (remove) folders.delete(folder);
        else folders.add(folder);
        const next = { address: digest(old.server.url), folders: [...folders] };
        const contents = JSON.stringify(next);
        if (Buffer.byteLength(contents) > settingsLimit) throw new RuntimeError(400, 'Too many Logbook folders.');
        await replacePrivateFile(folderFile, contents);
        allowed = next;
        old.notes.view.folders = next.folders;
        return describe(old);
      }
      if (old && !old.entry) throw new RuntimeError(409, 'Edit this server in the owner’s MCP file.');
      if (reserved) throw new RuntimeError(409, 'Move the owner’s MCP file outside the data directory first.');
      let next: Managed | undefined;
      if (patch) {
        const { entry = old?.entry, ...changes } = patch;
        const raw = { ...entry, ...changes };
        if (raw.approval === null) delete raw.approval;
        try { next = prepare((patch.entry ? parseMcpServer : parseSavedServer)(name, raw), raw); }
        catch (error) { throw new RuntimeError(400, (error as Error).message); }
        if (next.state !== 'off' && old?.id === next.id && old.catalog) build(next, old.catalog);
      }
      const entries = new Map([...managed].flatMap(([key, m]) => m.entry ? [[key, m.entry] as const] : []));
      if (next) entries.set(name, next.entry!);
      else entries.delete(name);
      const contents = JSON.stringify({ mcpServers: Object.fromEntries(entries) }, null, 2) + '\n';
      if (Buffer.byteLength(contents) > settingsLimit) throw new RuntimeError(400, 'The MCP configuration exceeds 2 MiB.');
      if (!await replacePrivateFile(path, contents, forum)) {
        throw new RuntimeError(409, 'Forum sign-in cancelled.');
      }
      const replaced = old && old.id !== next?.id;
      if (old && next && !replaced) {
        pool.inheritLimit(old.server, next.server);
        next.backoff = old.backoff;
        if (old.retry && next.state !== 'off') {
          next.retry = old.retry;
          next.state = old.state;
          next.message = old.message;
        }
      }
      if (old && !next?.retry) cancelRetry(old);
      const retiring = old && pool.remove(old.server, next?.server);
      if (next) managed.set(name, next);
      else managed.delete(name);
      publish(next?.extension ?? { name: mcpExtensionPrefix + name, available: () => false });
      save();
      const removal = replaced && oauth.remove(name);
      if (next && !next.retry) void refresh(next);
      try {
        await removal;
        if (replaced) await removeDiscourse(data, old.server, next?.server);
      } finally {
        // Even if revocation failed, a queued add must not reuse a home that is still being deleted.
        await retiring;
      }
      if (next) return describe(next);
    });
    changes = write.then(() => {}, () => {});
    return write;
  }

  return {
    extensions() {
      const extensions = [...managed.values()].map(m => m.extension);
      const helper = search();
      if (helper) extensions.push(helper);
      return [...extensions, mcpDeclarations];
    },
    start(register?: typeof install) {
      install = register;
      if (useSettings) changes = removeUnused();
      return Promise.all([...managed.values()].map(m => {
        const before = initial.get(m);
        if (!before) return refresh(m);
        initial.delete(m);
        if (before !== m.extension) publish(m.extension); // Discovery finished while the runtime was opening.
      }));
    },
    discourse: { ...discourse, start(...args: Parameters<typeof discourse.start>) { checkEditable(); return discourse.start(...args); } },
    list: () => [...Array.from(managed.values(), describe), ...discourse.list()],
    issues: () => [...managed.values()].flatMap(({ server, state, catalog }) =>
      state === 'down' || state === 'failed' || state === 'denied' ? [{ name: server.name, reason: state }]
        : state === 'signin' && catalog ? [{ name: server.name, reason: 'failed' as const, signIn: true as const }] : []),
    unconfined: programs.check,
    refresh(name: string) {
      const m = find(name);
      if (m.state === 'off') throw new RuntimeError(409, 'Enable this server first.');
      m.state = 'starting';
      m.message = undefined;
      oauth.retry(name);
      const done = refresh(m, true);
      return { server: describe(m), done };
    },
    signIn: oauth.start,
    async callback(...args: Parameters<typeof oauth.complete>) {
      const { name, message } = await oauth.complete(...args);
      const m = find(name);
      m.message = message;
      if (message || m.state === 'off') return;
      void pool.reset(m.server);
      m.state = 'starting';
      void refresh(m, true);
    },
    change, archive: pool.archive,
    get logbook() { return managed.get('logbook')?.logbook; },
    enabled: () => [...managed.values()].flatMap(m => m.state === 'off' ? [] : [m.extension.name]),
    async close() {
      closed = true;
      discourse.close();
      for (const m of managed.values()) cancelRetry(m);
      await changes;
      await pool.close();
      await oauth.close();
      await saving;
    }
  };
}
