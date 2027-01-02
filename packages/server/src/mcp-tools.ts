import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { runInNewContext } from 'node:vm';
import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation';
import { GenerationTask, hook, section, ToolTask } from '@earendil-works/pi-durable';
import { fitImages } from '@earendil-works/pi-durable/images/fit';
import {
  createMcpToolName, isMcpInputSchemaDeclarable, limitMcpContent, McpAbortError, normalizeMcpInputSchema, toMcpModelContent, type CallToolResult, type Tool
} from '@earendil-works/pi-mcp';
import type { GuardedTool, HostExtension } from '@starbayhq/pilot-core';
import { graphemeSlice, type ToolLink } from '@starbayhq/pilot-core/contracts';
import { mcpExtensionPrefix, mcpToolPrefix } from './extension-names.ts';
import { imageLimits, images } from './images.ts';
import { digest, record, redact, type McpServer } from './mcp-config.ts';
import { CatalogError, definition, type mcpConnections, uncertainOutcome, type Catalog } from './mcp-connections.ts';
import { processPdf, type PdfPart } from './pdf.ts';

const deferredCatalogBytes = 24 * 1024;
const forumBasics = new Set(['discourse_search', 'discourse_read_topic', 'discourse_topic_list', 'discourse_create_post', 'discourse_create_topic']);

// Most servers mirror their JSON in the first text block. Memory and Filesystem also wrap a list, file or image in one field.
function includeFields({ content, structuredContent: data }: CallToolResult) {
  if (data === undefined || !content.length) return;
  const text = content.find(block => block.type === 'text')?.text;
  let parsed: unknown;
  if (text) try { parsed = JSON.parse(text); } catch { /* plain text */ }
  const repeated = (value: unknown) => value === text || isDeepStrictEqual(value, parsed) || isDeepStrictEqual(value, content);
  if (repeated(data)) return;
  if (record(data)) {
    const fields = Object.entries(data);
    const extra = fields.filter(([key, value]) => {
      if (record(parsed) && isDeepStrictEqual(value, parsed[key])) return false;
      // A bare count or flag doesn't say what it measures. Keep its field name.
      // Comparing each of thousands with the whole answer would block Pilot for minutes, and none of them wraps it.
      return typeof value === 'number' || typeof value === 'boolean' || value === null || fields.length > 20 || !repeated(value);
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

const fieldMaps = /^(properties|patternProperties|dependentSchemas|\$defs|definitions)$/;
// What a keyword can hold. Older drafts and careless servers write something else, such as null.
const keywords: [RegExp, (value: unknown) => boolean][] = [
  [/^(const|default)$/, () => true],
  [/^(required|enum|examples|anyOf|oneOf|allOf|prefixItems)$/, Array.isArray],
  [fieldMaps, record],
  [/^type$/, value => [value].flat().every(type => typeof type === 'string' && /^(string|number|integer|boolean|object|array|null)$/.test(type))],
  // Some services refuse a pattern that looks ahead.
  [/^pattern$/, value => typeof value === 'string' && !/\(\?<?[=!]/.test(value)],
  [/^(exclusive|multipleOf|m(in|ax)[A-Zi])/, value => typeof value === 'number'],
  [/^/, value => value !== null]
];

/**
 * A provider refuses every request of a chat over one invalid keyword or half an emoji in a tool. SQLite refuses a record with
 * 1,000 levels, which stops Pilot.
 */
function fitSchema(value: unknown, kind: 'schema' | 'fields' | 'data' = 'schema', depth = 0): unknown {
  if (typeof value === 'string') return value.toWellFormed();
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return depth > 101 ? [] : value.map(item => fitSchema(item, kind, depth + 1));
  if (depth > 100) return {};
  const copy = Object.fromEntries(Object.entries(value).filter(([key, item]) => kind !== 'schema' || keywords.find(([name]) => name.test(key))![1](item)).map(([key, item]) => {
    if (kind === 'fields') item = record(item) ? item : {};
    // Older drafts list the schema of each position here.
    else if (kind === 'schema' && key === 'items' && Array.isArray(item)) item = item.length ? { anyOf: item } : {};
    const inner = kind === 'fields' ? 'schema' : kind === 'data' || /^(const|default|enum|examples)$/.test(key) ? 'data' : fieldMaps.test(key) ? 'fields' : 'schema';
    return [key.toWellFormed(), fitSchema(item, inner, depth + 1)];
  }));
  return kind === 'schema' && [copy.type].flat().includes('array') && !copy.items ? { ...copy, items: {} } : copy;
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
  const fitted = fitSchema(Object.fromEntries(root)) as Record<string, unknown>;
  // Every turn of a chat reads and saves this again. No model could use a longer one, and it would block Pilot for seconds.
  return JSON.stringify(fitted).length > 256 * 1024 ? { type: 'object', properties: {} } : fitted;
}

const resources: Tool = {
  name: 'resources', description: 'List resources and templates, or read a listed URI.', annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { uri: { type: 'string', minLength: 1 }, page: { type: 'integer', minimum: 1 } }, additionalProperties: false }
};
export function offered(catalog: Catalog) {
  if (!catalog.resources) return catalog.tools;
  // Keep the names of existing remote tools when adding Pilot's resource reader.
  let name = resources.name;
  for (let suffix = 2; catalog.tools.some(tool => tool.name === name); suffix++) name = 'resources_' + suffix;
  return [...catalog.tools, { ...resources, name }];
}

type Args = Record<string, unknown>;
type LinkedResult = CallToolResult & { links?: ToolLink[] };
/** What an add-on does with the tools of an MCP server. `tool` is the server's own name for it. */
export type McpAddon = {
  sections?: { key: string; render(): string }[];
  /** The server limits its answers itself, so the model gets them whole. */
  whole?: boolean;
  /** Whether a call that can change something waits for the owner. Without this, each one does. */
  asks?(tool: string, args: Args, chat: string): boolean;
  /** What the owner can allow for good while deciding about a call. */
  remember?(tool: string, args: Args): ReturnType<NonNullable<NonNullable<GuardedTool['approval']>['remember']>>;
  /** Runs in place of a call. `next` makes it, or another one on the same server. Files lists the links. */
  call?(tool: string, args: Args, next: (tool?: string, args?: Args) => Promise<CallToolResult>, chat: string): Promise<LinkedResult>;
};

export function mcpExtension(server: McpServer, id: string, catalog: Catalog, allowSearch: boolean, call: ReturnType<typeof mcpConnections>['call'],
  discourse: boolean, addon: McpAddon = {}): HostExtension {
  const name = mcpExtensionPrefix + server.name;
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
    remoteNames.add(remoteName);
    const readOnly = annotations?.readOnlyHint === true;
    const { asks, remember } = readOnly || server.approval ? {} : addon;
    /** Only a clear no lifts the question. */
    function mustAsk(args: Args, chat: string) {
      try { return asks!(remoteName, args, chat) !== false; }
      catch (error) { console.warn(`MCP mcp.${server.name}: the add-on could not decide about a call, so Pilot asks.`, error); return true; }
    }
    const parameters = declaration(input);
    const raw = `${mcpToolPrefix}${server.name}__${remoteName}`;
    // Every provider accepts hyphens. Pi would replace them for code mode, which cannot call these tools.
    // Hash other lossy names and ambiguous separators regardless of present peers. A restart may
    // change the catalog, so assigning the plain name to the first tool seen is unsafe.
    const plain = /^[\w-]{1,64}$/.test(raw) && !server.name.includes('__') && !server.name.endsWith('_') && !/_[a-f0-9]{8}$/.test(raw);
    const toolName = plain ? raw : createMcpToolName(server.name, remoteName, () => true);
    if (!readOnly) writes.add(toolName);
    return {
      name: toolName, description: typeof description === 'string' && description.trim() ? description.slice(0, 32_768).toWellFormed() : 'Call this MCP tool.',
      executionMode: readOnly && !resource && 'url' in server ? 'parallel' : 'sequential',
      parameters, callers: ['model'], replay: 'unsafe', prepareArguments: args => checkInTime(toolName, parameters, checkInTime(toolName, input, args)),
      // A request that waited while the operator moved the server, or while the server changed the tool, asks again.
      approval: { scope: 'mcp:' + digest([id, resource, definition(tool)]), serverUrl, ...(site && { discourse: true }), onlyOnChange: readOnly || server.approval === 'never',
        ...remember && { remember: args => remember(remoteName, JSON.parse(args)) },
        ...asks && { review: async (args, api) => api.wake?.reason === 'signal' || mustAsk(args, String(api.conversationId)) || undefined } },
      // execute() bounds the text itself, to 20 KiB and the 32,768 characters that a PDF can have. Some servers do that on their side.
      outputLimits: { maxBytes: 160 * 1024, maxLines: Infinity },
      async execute(params, api, ctx) {
        const args = params as Args, chat = String(api.conversationId);
        const run = () => call(server, chat, resource ? undefined : remoteName, args, tool,
          ctx.abortSignal, mcpProgress => { void api.details({ mcpProgress }, ctx).catch(() => {}); });
        const result: LinkedResult = await (resource || !addon.call ? run()
          : addon.call(remoteName, args, (other, input = {}) => other === undefined ? run() : call(server, chat, other, input, undefined, ctx.abortSignal), chat));
        includeFields(result);
        const [pdf, ...others] = result.content.flatMap(block => pdfIn(block) ?? []);
        const rest = pdf ? { content: result.content.filter(block => !pdfIn(block)) } : result;
        const content = await fitPictures(await toMcpModelContent(server.name, rest), ctx.abortSignal);
        // Without the middle, an agent would replace a note or sum up a topic that it has not read whole.
        // Every later request would repeat each of thousands of small parts.
        const output = (addon.whole || discourse) && content.length <= 1000 ? content : (await limitMcpContent(content)).content;
        if (pdf) {
          const { model } = await api.agent(ctx);
          const vision = model && api.models.getModel(model.provider, model.modelId)?.input.includes('image');
          // The reader has its own limits per PDF, so only one goes into an answer.
          output.push(...await readPdf(pdf, Boolean(vision), ctx.abortSignal),
            ...others.map(({ uri }) => ({ type: 'text' as const, text: `[PDF ${uri} was not read: only one fits in an answer. Read it in a call of its own.]` })));
        }
        // Anthropic refuses every later request of a chat over an empty text or an error without content.
        const kept = output.filter(block => block.type !== 'text' || block.text.trim());
        // A saved link belongs to the connected forum at the time of the read. Never take its address from a post.
        const topic = result.structuredContent;
        const topics = site && remoteName === 'discourse_read_topic' && !result.isError && record(topic) && topic.id === args.topic_id
          && typeof topic.id === 'number' && Number.isSafeInteger(topic.id) && topic.id > 0 && typeof topic.title === 'string'
          ? [{ url: site + '/t/' + topic.id, title: graphemeSlice(topic.title, 0, 256) }] : [];
        const links = [...topics, ...result.links ?? []];
        return { isError: result.isError === true, details: links.length ? { links, ...api.wake?.reason === 'signal' && { decided: true } } : undefined, output: kept.length ? kept : [{ type: 'text', text: 'The server returned nothing.' }] };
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
  for (const { key, render } of addon.sections ?? []) sections.push(section(`mcp_${server.name}_${key}`, render, { tag: !/[A-Z]/.test(server.name) }));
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
export const mcpDeclarations: HostExtension = { name: 'pilot.mcp-declarations', hooks: [hook(GenerationTask, {
  async beforeRequest({ messages }, api, ctx) {
    const { model } = await api.agent(ctx);
    const anthropic = model && api.models.getModel(model.provider, model.modelId)?.api === 'anthropic-messages';
    const refused = new Set<string>();
    return { messages: messages.map(msg => msg.role !== 'system' ? msg : { ...msg,
      toolsRemoved: msg.toolsRemoved?.filter(tool => !refused.delete(tool.name)),
      toolsAdded: msg.toolsAdded?.map(tool => !tool.name.startsWith(mcpToolPrefix) ? tool
        : { ...tool, description: tool.description.toWellFormed(), parameters: declaration(tool.parameters as Record<string, unknown>) })
        .filter(tool => !anthropic || isMcpInputSchemaDeclarable(tool.parameters) || !refused.add(tool.name)) }) };
  }
})] };
