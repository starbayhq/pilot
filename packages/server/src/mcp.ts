import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { runInNewContext } from 'node:vm';
import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation';
import { GenerationTask, hook, section, ToolTask } from '@earendil-works/pi-durable';
import { fitImages } from '@earendil-works/pi-durable/images/fit';
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import {
  createMcpToolName, isMcpInputSchemaDeclarable, limitMcpContent, McpAbortError, normalizeMcpInputSchema, toMcpModelContent, type CallToolResult, type Tool
} from '@earendil-works/pi-mcp';
import { RuntimeError, type GuardedTool, type HostExtension } from '@starbayhq/pilot-core';
import type { McpIssue, McpServerView, McpState } from '@starbayhq/pilot-core/contracts';
import { logbookExtensionName, mcpExtensionPrefix, mcpToolPrefix } from './extension-names.ts';
import { imageLimits, images } from './images.ts';
import { parseMcpServer, parseSavedServer, record, redact, type McpServer } from './mcp-config.ts';
import { mcpPrograms } from './mcp-confine.ts';
import { CatalogError, definition, mcpConnections, uncertainOutcome, type Catalog } from './mcp-connections.ts';
import { discourseSignIn, removeDiscourse, removeUnusedProfiles } from './mcp-discourse.ts';
import { mcpOAuth } from './mcp-oauth.ts';
import { logbookNotes } from './logbook.ts';
import { processPdf, type PdfPart } from './pdf.ts';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';

const deferredCatalogBytes = 24 * 1024;
const forumBasics = new Set(['discourse_search', 'discourse_read_topic', 'discourse_topic_list', 'discourse_create_post', 'discourse_create_topic']);
type Connections = ReturnType<typeof mcpConnections>;

// Most servers mirror their JSON in the first text block. Memory and Filesystem also wrap a list, file or image in one field.
function includeFields({ content, structuredContent: data }: CallToolResult) {
  if (data === undefined || !content.length) return;
  const text = content.find(block => block.type === 'text')?.text;
  let parsed: unknown;
  if (text) try { parsed = JSON.parse(text); } catch { /* plain text */ }
  const repeated = (value: unknown) => value === text || isDeepStrictEqual(value, parsed) || isDeepStrictEqual(value, content);
  if (repeated(data)) return;
  if (record(data)) {
    const extra = Object.entries(data).filter(([key, value]) => {
      if (record(parsed) && isDeepStrictEqual(value, parsed[key])) return false;
      // A bare count or flag doesn't say what it measures. Keep its field name.
      return typeof value === 'number' || typeof value === 'boolean' || value === null || !repeated(value);
    });
    if (!extra.length) return;
    data = Object.fromEntries(extra);
  }
  content.push({ type: 'text', text: JSON.stringify(data) });
}

type Pdf = { uri: string; blob: string };
const pdfIn = (block: CallToolResult['content'][number]): Pdf | undefined =>
  block.type === 'resource' && 'blob' in block.resource && block.resource.mimeType === 'application/pdf' ? block.resource : undefined;

// Each PDF starts a process, so chats take turns.
let pdfTurn: Promise<unknown> = Promise.resolve();

// Give the model a PDF like one that the user attaches: its text, and its pages if the model sees images.
function readPdf({ uri, blob }: Pdf, vision: boolean, abort?: AbortSignal): Promise<PdfPart[]> {
  const read = pdfTurn.then(async (): Promise<PdfPart[]> => {
    if (abort?.aborted) throw new McpAbortError();
    try {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-pdf-'));
      const path = join(dir.path, 'original');
      await writeFile(path, Buffer.from(blob, 'base64'), { mode: 0o600 });
      const { parts, mode } = await processPdf(path, vision);
      return [{ type: 'text', text: `[PDF ${uri}: ${mode}]` }, ...parts];
    } catch (error) {
      return [{ type: 'text', text: `[PDF ${uri} was not read: ${error instanceof Error ? error.message : 'unknown error'}]` }];
    }
  });
  pdfTurn = read.catch(() => {});
  return read;
}

// A provider refuses every later request of a chat over one picture that it can't read or that is too large, and over too many.
async function fitPictures(content: Awaited<ReturnType<typeof toMcpModelContent>>, abort?: AbortSignal) {
  let left = 12;
  // Uploads wait for the same decoder.
  const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...abort ? [abort] : []]);
  const kept = content.filter(block => block.type !== 'image' || left-- > 0);
  const fitted = await fitImages(kept, imageLimits, {
    prepare: (bytes, mimeType, limits) => images.prepare(bytes, mimeType, limits, signal)
  });
  const notes = fitted.kind === 'fitted' ? [...fitted.notes] : [];
  if (left < 0) notes.push(`${-left} more images were left out.`);
  return [...(fitted.kind === 'fitted' ? fitted.content : kept), ...notes.map(text => ({ type: 'text' as const, text }))];
}

// The server wrote the schema. Nested choices or a bad pattern can take hours to check, and Pi checks on the main thread,
// again after a restart. Check with a time limit first, also what `declaration` made of it.
function checkInTime(name: string, parameters: object, args: unknown): Record<string, unknown> {
  const check = () => validateToolArguments({ name, description: '', parameters }, { type: 'toolCall', id: '', name, arguments: args as never });
  try { return runInNewContext('check()', { check }, { timeout: 500 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    throw new Error('The MCP server describes these arguments in a way that takes too long to check.');
  }
}

/**
 * What the model sees of the arguments. OpenAI and Anthropic refuse every request of a chat over one tool with a choice at the
 * top, OpenAI also over a list without items, and some services over a pattern that looks ahead. Calls are checked against the original.
 */
function declaration(input: Record<string, unknown>) {
  const fields = new Map<string, unknown[]>();
  for (const branch of [input.anyOf, input.oneOf, input.allOf].flat()) {
    if (!record(branch) || !record(branch.properties)) continue;
    for (const [name, field] of Object.entries(branch.properties)) fields.getOrInsert(name, []).push(field);
  }
  const choices = Object.fromEntries(Array.from(fields, ([name, all]) => [name, all.length > 1 ? { anyOf: all } : all[0]]));
  const root = Object.entries({ ...input, properties: { ...choices, ...input.properties as object } })
    .filter(([key]) => !/^(anyOf|oneOf|allOf|not|if|then|else|enum)$/.test(key));
  return JSON.parse(JSON.stringify(Object.fromEntries(root), (key, value) =>
    key === 'pattern' && typeof value === 'string' && /\(\?<?[=!]/.test(value) ? undefined
      : record(value) && [value.type].flat().includes('array') && !value.items ? { ...value, items: {} } : value));
}

const resources: Tool = {
  name: 'resources', description: 'List resources and templates, or read a listed URI.', annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { uri: { type: 'string', minLength: 1 }, page: { type: 'integer', minimum: 1 } }, additionalProperties: false }
};
function offered(catalog: Catalog) {
  if (!catalog.resources) return catalog.tools;
  // Keep the names of existing remote tools when adding Pilot's resource reader.
  let name = resources.name;
  for (let suffix = 2; catalog.tools.some(tool => tool.name === name); suffix++) name = 'resources_' + suffix;
  return [...catalog.tools, { ...resources, name }];
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');

function extension(server: McpServer, id: string, catalog: Catalog, allowSearch: boolean, call: Connections['call'], discourse: boolean): HostExtension {
  const name = mcpExtensionPrefix + server.name;
  const logbook = name === logbookExtensionName && 'url' in server;
  const remoteNames = new Set<string>();
  const writes = new Set<string>();
  const serverUrl = 'url' in server ? redact(server, server.url) : undefined;
  // Not for an address that is partly masked.
  const site = discourse && 'url' in server && serverUrl === server.url && serverUrl.endsWith('/mcp') ? serverUrl.slice(0, -4) : undefined;
  const offeredTools = offered(catalog);
  let tools = offeredTools.map((tool, index): GuardedTool => {
    const { name: remoteName, description, inputSchema, annotations } = tool;
    const resource = index === catalog.tools.length;
    const input = normalizeMcpInputSchema(inputSchema);
    if (!remoteName || remoteNames.has(remoteName) || input.type !== 'object' || !record(input.properties)) {
      throw new CatalogError('invalid or duplicate tool definition');
    }
    const parameters = declaration(input);
    remoteNames.add(remoteName);
    const readOnly = annotations?.readOnlyHint === true;
    const raw = `${mcpToolPrefix}${server.name}__${remoteName}`;
    // Every provider accepts hyphens. Pi would replace them for code mode, which cannot call these tools.
    // Hash other lossy names and ambiguous separators regardless of present peers. A restart may
    // change the catalog, so assigning the plain name to the first tool seen is unsafe.
    const plain = /^[\w-]{1,64}$/.test(raw) && !server.name.includes('__') && !server.name.endsWith('_') && !/_[a-f0-9]{8}$/.test(raw);
    const toolName = plain ? raw : createMcpToolName(server.name, remoteName, () => true);
    if (!readOnly) writes.add(toolName);
    return {
      name: toolName, description: typeof description === 'string' && description.trim() ? description : 'Call this MCP tool.',
      parameters, callers: ['model'], replay: 'unsafe', prepareArguments: args => checkInTime(toolName, parameters, checkInTime(toolName, input, args)),
      // A request that waited while the operator moved the server, or while the server changed the tool, asks again.
      approval: { scope: 'mcp:' + digest([id, resource, definition(tool)]), serverUrl, ...(site && { discourse: true }), onlyOnChange: readOnly || server.approval === 'never' },
      // execute() bounds the text itself: 20 KiB of it, or 48 from Logbook, and the 32,768 characters that a PDF can have.
      outputLimits: { maxBytes: 160 * 1024, maxLines: Infinity },
      async execute(args, api, ctx) {
        const result = await call(server, String(api.conversationId), resource ? undefined : remoteName, args as Record<string, unknown>, tool,
          ctx.abortSignal, mcpProgress => { void api.details({ mcpProgress }, ctx).catch(() => {}); });
        includeFields(result);
        const [pdf, ...others] = result.content.flatMap(block => pdfIn(block) ?? []);
        const rest = pdf ? { content: result.content.filter(block => !pdfIn(block)) } : result;
        const content = await fitPictures(await toMcpModelContent(server.name, rest), ctx.abortSignal);
        // Logbook limits its answers itself. Without their middle, an agent would replace a note that it has not read whole.
        const output = logbook ? content : (await limitMcpContent(content)).content;
        if (pdf) {
          const { model } = await api.agent(ctx);
          const vision = model && api.models.getModel(model.provider, model.modelId)?.input.includes('image');
          // The reader has its own limits per PDF, so only one goes into an answer.
          output.push(...await readPdf(pdf, Boolean(vision), ctx.abortSignal),
            ...others.map(({ uri }) => ({ type: 'text' as const, text: `[PDF ${uri} was not read: only one fits in an answer. Read it in a call of its own.]` })));
        }
        return { isError: result.isError === true, output };
      }
    };
  });
  const sections = [];
  const instructions = catalog.instructions?.trim().slice(0, 4000);
  if (tools.length && instructions) {
    sections.push(section(`mcp_instructions_${server.name}`,
      () => `The MCP server ${name} describes its tools like this:\n${instructions}`, { tag: !/[A-Z]/.test(server.name) }));
  }
  if (site) sections.push(section('mcp_forum_' + server.name,
    () => `In answers and posting confirmations for ${name}, link to ${site}/t/{topic_id} for a topic or ${site}/p/{post_id} for a post.`, { tag: false }));
  if (allowSearch && server.exposure !== 'direct') {
    const definitions = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
    if (tools.length > 64 || Buffer.byteLength(JSON.stringify(definitions)) >= deferredCatalogBytes) {
      // Each server names itself, so a chat hears only of those that it has.
      sections.push(section(`mcp_discovery_${server.name}`,
        () => `The MCP server ${name} has more tools. Use tool_search to find them when needed.`, { tag: false }));
      tools = tools.map((tool, i) => server.discourse && forumBasics.has(offeredTools[i].name) ? tool : { ...tool, deferred: true });
    }
  }
  if (logbook && remoteNames.has('write')) {
    sections.push(section('logbook_tag',
      () => 'When you create a note in Logbook, end it with a line that says #pilot. Do not add this to notes that already exist.'));
  }
  // Stop replaces execute's error with Pi's abort diagnostic. A call still waiting for approval never ran.
  const hooks = writes.size ? [hook(ToolTask, {
    afterTool(call, result) {
      if (!writes.has(call.name) || record(result.details) && 'workspaceScope' in result.details) return;
      if (result.diagnostics?.some(d => d.code === 'aborted')) {
        return { ...result, diagnostics: result.diagnostics.map(d => d.code === 'aborted' ? { ...d, message: d.message + '.' + uncertainOutcome } : d) };
      }
    }
  })] : [];
  return { name, ...(!server.offline && { online: true }), sections, tools, hooks };
}

// Requests to newer models repeat every tool that the chat ever had, also from a server that is gone or from an older Pilot.
// So go by each saved declaration, in every chat. One field named like `$filter` makes Anthropic refuse every request of the
// chat, so its models don't get that tool.
const declarations: HostExtension = { name: 'pilot.mcp-declarations', hooks: [hook(GenerationTask, {
  async beforeRequest({ messages }, api, ctx) {
    const { model } = await api.agent(ctx);
    const anthropic = model && api.models.getModel(model.provider, model.modelId)?.api === 'anthropic-messages';
    const refused = new Set<string>();
    return { messages: messages.map(msg => msg.role !== 'system' ? msg : { ...msg,
      toolsRemoved: msg.toolsRemoved?.filter(tool => !refused.delete(tool.name)),
      toolsAdded: msg.toolsAdded?.map(tool => tool.name.startsWith(mcpToolPrefix) ? { ...tool, parameters: declaration(tool.parameters as Record<string, unknown>) } : tool)
        .filter(tool => !anthropic || isMcpInputSchemaDeclarable(tool.parameters) || !refused.add(tool.name)) }) };
  }
})] };

type Entry = Record<string, unknown>;
type Managed = {
  server: McpServer; id: string; entry?: Entry; state: McpState; message?: string;
  extension: HostExtension; catalog?: Catalog; retry?: NodeJS.Timeout; backoff?: number;
};
export type McpServers = Awaited<ReturnType<typeof loadMcpExtensions>>;

function view({ server, entry, state, message, catalog }: Managed, unconfined: boolean, discourse: McpServer['discourse']): McpServerView {
  const program = 'command' in server;
  const target = program ? [server.command, ...server.args ?? []].join(' ') : server.url;
  const secrets = Object.keys((program ? server.env : server.headers) ?? {});
  const safe = (value: unknown) => typeof value === 'string' ? redact(server, value) : undefined;
  return {
    name: server.name, source: entry ? 'settings' : 'file', kind: program ? 'program' : 'web',
    target: redact(server, target), state, message, discourse, privateMessages: server.privateMessages, approval: server.approval, offline: server.offline,
    ...(secrets.length && { secrets }), ...(program && unconfined && { unconfined }),
    tools: (catalog ? offered(catalog) : []).map(({ name, title, description, annotations }) => ({
      name: redact(server, name, true), title: safe(title ?? annotations?.title), description: safe(description),
      asks: server.approval !== 'never' && annotations?.readOnlyHint !== true
    }))
  };
}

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
  // An existing operator file here must never turn unselected entries into active Settings servers.
  const ownerPaths = ownerFile ? [ownerFile, await realpath(ownerFile).catch(() => undefined)] : [];
  if (ownerPaths.includes(cache) || ownerPaths.includes(join(data, 'mcp-oauth.json'))) {
    throw new Error(`Move ${ownerFile} outside the data directory and update mcp.config. Pilot uses this path for its own MCP files.`);
  }
  const reserved = ownerPaths.includes(path);
  const useSettings = editable && !reserved;
  const settings = useSettings ? await read(path, settingsLimit) : undefined;
  if (settings !== undefined && !record(settings?.mcpServers)) throw new Error('Expected mcpServers in the private mcp.json file.');
  const saved = await read(cache, cacheLimit).catch(() => { console.warn('MCP: could not read saved tools. Refreshing them.'); });
  const allowSearch = !installed.some(ext => ext.name === 'tool-search' || ext.tools?.some(tool => tool.name === TOOL_SEARCH_TOOL_NAME));
  const conflict = installed.some(ext => ext.tools?.some(tool => tool.name.startsWith(mcpToolPrefix)));
  const managed = new Map<string, Managed>();
  let logbook: ReturnType<typeof logbookNotes> | undefined;
  let install: ((extension: HostExtension) => void) | undefined;
  let closed = false;
  let changes = Promise.resolve();
  let saving = Promise.resolve();
  const oauth = await mcpOAuth(data, managed);
  const programs = mcpPrograms(data, own);
  const pool = mcpConnections(data, listed, failed, oauth, programs);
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

  function save() {
    saving = saving.then(async () => {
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
    const ext = extension(m.server, m.id, catalog, allowSearch, pool.call, !!oauth.forumAccess(m.server));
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
    if (JSON.stringify(m.catalog) !== JSON.stringify(catalog)) {
      build(m, catalog);
      publish(m.extension);
      save();
    }
    clearTimeout(m.retry);
    m.backoff = undefined;
    m.message = oauth.forumNotice(server);
    m.state = 'ready';
  }
  function failed(server: McpServer, issue: McpIssue | 'signin', message: string, retryMs = 0) {
    const m = managed.get(server.name);
    if (!m || m.server !== server || closed) return;
    // Never put a program's stderr in the log.
    if (m.state !== issue) console.warn('command' in server ? `MCP mcp.${server.name}: ${issue}. See Settings.` : message);
    m.state = issue;
    m.message = message;
    clearTimeout(m.retry);
    if (issue === 'down') {
      m.backoff = Math.min((m.backoff ?? 2500) * 2, 300_000);
      m.retry = setTimeout(() => void refresh(m), Math.max(retryMs, m.backoff)).unref();
    }
  }
  function refresh(m: Managed) {
    if (closed || m.state === 'off') return;
    clearTimeout(m.retry);
    if (m.server.discourse && !oauth.connected(m.server.name)) {
      m.state = 'signin';
      m.message = 'Sign in to the forum to connect. If the link expired, choose Sign in again.';
      return;
    }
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
    return { server, entry, id, state, extension: { name, ...(!server.offline && { online: true }) } };
  }
  function set(name: string, m?: Managed) {
    if (m) managed.set(name, m);
    else managed.delete(name);
    if (name === 'logbook') logbook = m && m.state !== 'off' && 'url' in m.server ? logbookNotes(m.server, pool.call) : undefined;
  }
  function restore(m: Managed) {
    const { name } = m.server;
    if (managed.has(name)) throw new Error(`MCP mcp.${name} is configured twice.`);
    const previous = saved?.[name];
    if (previous?.id === m.id && previous.catalog && m.state !== 'off') {
      try { build(m, previous.catalog); }
      catch { console.warn(`MCP mcp.${name}: invalid saved tools. Refreshing them.`); }
    }
    set(name, m);
  }
  for (const server of servers) restore(prepare(server));
  for (const [name, entry] of Object.entries(settings?.mcpServers ?? {})) restore(prepare(parseSavedServer(name, entry as Entry), entry as Entry));
  await oauth.prune(useSettings);

  // Older releases saved no tools. Give their HTTP servers the same five seconds before replies resume.
  const initial = new Map<Managed, HostExtension>();
  if (!saved && servers.length && existsSync(join(data, 'durable.sqlite'))) {
    const previous = [...managed.values()].filter(m => !m.entry && 'url' in m.server);
    // A crash during discovery must not leave a partial cache that skips this step on the next start.
    saving = Promise.race([Promise.all(previous.map(refresh)).then(() => {}), delay(5000, undefined, { ref: false })]);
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

  function describe(m: Managed) {
    const { server } = m;
    const result = view(m, programs.unconfined, oauth.forumAccess(server) ?? discourse.access(server));
    if (result.discourse) {
      const forum = 'command' in server ? server.args?.[2] === '--site' && server.args[3]
        : oauth.connected(server.name) && server.url.endsWith('/mcp') && server.url.slice(0, -4);
      // Not for an address that is partly masked: Change access could not fill it in again.
      if (forum && redact(server, forum) === forum) result.connectedForum = forum;
    }
    return result;
  }
  function find(name: string) {
    const m = managed.get(name);
    if (!m) throw new RuntimeError(404, 'MCP server not found.');
    return m;
  }
  function checkEditable() {
    if (!editable) throw new RuntimeError(409, 'Settings can’t change MCP servers while pilot.mcp is off in config.toml.');
  }
  function change(name: string, patch?: { entry?: Entry; enabled?: boolean; approval?: 'never' | null; offline?: boolean }, add = false, forum?: () => boolean) {
    const write = changes.then(async () => {
      if (closed) throw new RuntimeError(503, 'Pilot is shutting down.');
      checkEditable();
      if (add && (managed.has(name) || !forum && discourse.has(name))) throw new RuntimeError(409, 'This MCP server name is already taken.');
      const old = add ? undefined : find(name);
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
      clearTimeout(old?.retry);
      const retiring = old && pool.remove(old.server, next?.server);
      set(name, next);
      publish(next?.extension ?? { name: mcpExtensionPrefix + name, available: () => false });
      save();
      const replaced = old && old.id !== next?.id;
      const removal = replaced && oauth.remove(name);
      if (next) void refresh(next);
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
      return [...extensions, declarations];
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
      void refresh(m);
      return describe(m);
    },
    signIn: oauth.start,
    async callback(...args: Parameters<typeof oauth.complete>) {
      const { name, message } = await oauth.complete(...args);
      const m = find(name);
      m.message = message;
      if (message || m.state === 'off') return;
      void pool.reset(m.server);
      m.state = 'starting';
      void refresh(m);
    },
    change, archive: pool.archive,
    get logbook() { return logbook; },
    enabled: () => [...managed.values()].flatMap(m => m.state === 'off' ? [] : [m.extension.name]),
    async close() {
      closed = true;
      discourse.close();
      for (const m of managed.values()) clearTimeout(m.retry);
      await changes;
      await pool.close();
      await oauth.close();
      await saving;
    }
  };
}
