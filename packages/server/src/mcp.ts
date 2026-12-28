import { createHash } from 'node:crypto';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { section } from '@earendil-works/pi-durable';
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import {
  createMcpToolName, isJsonRpcNotification, JSON_RPC_ERROR_CODES, limitMcpContent, McpAbortError, McpClient, McpError,
  McpHttpError, McpInitializeRejectedError, McpSessionExpiredError, McpTimeoutError,
  normalizeMcpInputSchema, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport, toMcpModelContent,
  type CallToolResult, type JsonRpcMessage, type McpTransportSendOptions
} from '@earendil-works/pi-mcp';
import { compile, obj } from '@earendil-works/pi-schema';
import type { GuardedTool, HostExtension } from '@starbayhq/pilot-core';
import type { McpIssue } from '@starbayhq/pilot-core/contracts';
import { logbookExtensionName, mcpExtensionPrefix, mcpToolPrefix } from './extension-names.ts';
import type { McpServer } from './mcp-config.ts';
import { processPdf, type PdfPart } from './pdf.ts';

const discoveryTimeout = 5_000;
const defaultTimeout = 30_000;
const maxTools = 128;
const deferredCatalogBytes = 24 * 1024;
// Base64 and JSON around the 5 MiB of pictures and PDFs that Logbook puts in one answer.
const maxMessageBytes = 8 * 1024 * 1024;
const maxInstructionChars = 4_000;
const objectSchema = compile(obj({}, { open: true }));

class CatalogError extends Error {}
class ServerError extends Error {
  readonly down: boolean;
  constructor(message: string, down: boolean, cause: unknown) {
    super(message, { cause });
    this.down = down;
  }
}

class McpHttpTransport extends StreamableHttpTransport {
  private cancellation?: Promise<void>;

  override send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void> {
    const sent = super.send(message, options);
    if (isJsonRpcNotification(message) && message.method === 'notifications/cancelled') {
      this.cancellation = sent.catch(() => {});
    }
    return sent;
  }

  async finishCancellation() {
    if (this.cancellation) await Promise.race([this.cancellation, delay(250, undefined, { ref: false })]);
  }
}

function failure(error: unknown): string {
  if (error instanceof McpInitializeRejectedError) return failure(error.rejection);
  if (error instanceof McpTimeoutError) return 'request timed out';
  if (error instanceof McpSessionExpiredError) return 'the session expired (HTTP 404). The next request starts a new session';
  if (error instanceof McpHttpError) {
    const status = `(HTTP ${error.status})`;
    if (error.status === 401 || error.status === 403) return `access denied ${status}. Check the credentials and permissions for this server`;
    if (error.status === 408) return 'request timed out';
    if (error.status === 429) return 'too many requests. Try again later';
    if (error.status >= 500) return `server unavailable ${status}. Check that it is running`;
    return `request refused ${status}. Check the server address and settings`;
  }
  // Pi has no error class for this, and reports it as a protocol error if the server streams its answer.
  if (error instanceof Error && /^MCP .+ exceeds \d+ bytes$/.test(error.message)) return 'the answer is larger than 8 MiB. Ask for less at once';
  if (error instanceof McpError && error.code === -32021) return 'the server needs a client feature that Pilot does not have, such as sampling, roots or elicitation';
  if (error instanceof McpError) return error.code === JSON_RPC_ERROR_CODES.invalidParams
    ? 'the server rejected the arguments. If the server has changed its tools, Pilot needs a restart to see them'
    : 'the server reported an error. Check its logs for details';
  if (error instanceof CatalogError) return error.message;
  return 'could not get a reply from the server. Check that it is running';
}

/** Whether the server could not answer, such as during its own restart. A refusal or a bad catalog stays until someone changes it. */
function serverDown(error: unknown): boolean {
  if (error instanceof McpInitializeRejectedError) return serverDown(error.rejection);
  if (error instanceof McpSessionExpiredError) return true;
  if (error instanceof McpHttpError) return error.status >= 500 || error.status === 408 || error.status === 429;
  return !(error instanceof McpError) && !(error instanceof CatalogError);
}

/** Whether the server turned a call down before it did anything. */
function refused(error: unknown) {
  if (error instanceof McpHttpError) return error.status >= 400 && error.status < 500;
  return error instanceof McpError && (error.code === JSON_RPC_ERROR_CODES.invalidParams || error.code === JSON_RPC_ERROR_CODES.methodNotFound);
}

async function withClient<T>(server: McpServer, timeout: number, abort: AbortSignal | undefined,
  use: (client: McpClient, signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  const signal = abort ? AbortSignal.any([abort, deadline]) : deadline;
  const client = new McpClient({ name: 'starbay-pilot', version: '1', protocol: server.protocol, requestTimeoutMs: timeout });
  let connected = false;
  let transport: McpHttpTransport | undefined;
  try {
    signal.throwIfAborted();
    transport = new McpHttpTransport({
      url: server.url, headers: server.headers, maxMessageBytes, openGetStream: false, reconnect: { maxRetries: 0 },
      // Pi's connect has no signal, so bound the handshake fetches here. Afterward Pi cancels
      // requests via their own signal and the transport stays open briefly to deliver that notice.
      fetch: (input, init) => fetch(input, {
        ...init, redirect: 'error',
        signal: connected || init?.method === 'DELETE' ? init?.signal
          : init?.signal ? AbortSignal.any([signal, init.signal]) : signal
      })
    });
    await client.connect(transport);
    connected = true;
    signal.throwIfAborted();
    const result = await use(client, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (abort?.aborted) throw new McpAbortError();
    // A session-based server can reject server/discover or list only earlier versions. Pi throws a plain Error for the latter.
    if (!connected && server.protocol === STATELESS_PROTOCOL_VERSION && (error instanceof McpError
      ? error.code === JSON_RPC_ERROR_CODES.methodNotFound || error.code === -32022
      : error instanceof Error && error.message.startsWith("MCP server supports none of this client's protocol versions:"))) {
      error = new CatalogError(`the server does not support ${server.protocol}. Set protocol to "auto" and restart Pilot`);
    }
    throw new ServerError(`MCP ${mcpExtensionPrefix}${server.name}: ${deadline.aborted ? 'request timed out' : failure(error)}.`,
      deadline.aborted || serverDown(error), error);
  } finally {
    await transport?.finishCancellation();
    await client.close().catch(() => {});
  }
}

async function listCatalog(client: McpClient, signal: AbortSignal) {
  const catalog = await client.listTools({ signal });
  if (catalog.length > maxTools) throw new CatalogError(`tool catalog exceeds ${maxTools} tools`);
  return catalog;
}

function requestTimeout(server: McpServer) {
  return server.timeout === undefined ? defaultTimeout : Math.ceil(server.timeout * 1000);
}

export function callMcpTool(server: McpServer, name: string, args: Record<string, unknown>, abort?: AbortSignal, changesData = false) {
  let maybeDone = false;
  return withClient(server, requestTimeout(server), abort, async (client, signal) => {
    if (client.protocolVersion === STATELESS_PROTOCOL_VERSION) {
      // Pi learns x-mcp-header bindings from tools/list on this client.
      const current = await listCatalog(client, signal);
      if (current.filter(tool => tool.name === name).length !== 1) {
        throw new CatalogError('tool is unavailable in the current catalog');
      }
    }
    maybeDone = changesData;
    return client.callTool(name, args, { signal });
  }).catch(error => {
    // Without an answer, a second try could make the same change twice.
    if (maybeDone && error instanceof ServerError && !refused(error.cause)) error.message += ' The action may already have happened. Check before you try again.';
    throw error;
  });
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

// What a server says about using its tools, such as how to link to what they return.
function instructionSections(server: McpServer, instructions = '') {
  const text = instructions.trim().slice(0, maxInstructionChars);
  return text && [section(`mcp_instructions_${server.name}`,
    () => `The MCP server ${mcpExtensionPrefix}${server.name} describes its tools like this:\n${text}`)];
}

async function discover(server: McpServer, allowSearch: boolean, failed: Map<McpServer, McpIssue>, abort?: AbortSignal): Promise<HostExtension> {
  const name = mcpExtensionPrefix + server.name;
  const logbook = name === logbookExtensionName;
  const bare: HostExtension = { name, ...(!server.offline && { online: true }) };
  try {
    const extension: HostExtension = await withClient(server, Math.min(requestTimeout(server), discoveryTimeout), abort, async (client, signal) => {
      if (!client.serverCapabilities?.tools) return bare;
      const catalog = await listCatalog(client, signal);
      const remoteNames = new Set<string>();
      // A request that waited while the operator moved the server to another address asks again.
      const approval = { scope: 'mcp:' + createHash('sha256').update(server.url).digest('base64url') };
      let tools = catalog.map(({ name: remoteName, description, inputSchema, annotations }): GuardedTool => {
        const input = normalizeMcpInputSchema(inputSchema);
        if (!remoteName || remoteNames.has(remoteName) || input.type !== 'object' || !objectSchema.check(input.properties)) {
          throw new CatalogError('invalid or duplicate tool definition');
        }
        remoteNames.add(remoteName);
        const readOnly = annotations?.readOnlyHint === true;
        const raw = `${mcpToolPrefix}${server.name}__${remoteName}`;
        // Hash lossy names and ambiguous separators regardless of present peers. A restart may
        // change the catalog, so assigning the plain name to the first tool seen is unsafe.
        const toolName = createMcpToolName(server.name, remoteName, candidate =>
          candidate !== raw || server.name.includes('__') || server.name.endsWith('_') || /_[a-f0-9]{8}$/.test(raw)
        );
        return {
          name: toolName, description: typeof description === 'string' && description.trim() ? description : 'Call this MCP tool.',
          parameters: input, callers: ['model'], replay: 'unsafe',
          ...(server.approval !== 'never' && !readOnly && { approval }),
          // execute() bounds the text itself: 20 KiB of it, or 48 from Logbook, and the 32,768 characters that a PDF can have.
          outputLimits: { maxBytes: 160 * 1024, maxLines: Infinity },
          async execute(args, api, ctx) {
            const result = await callMcpTool(server, remoteName, args as Record<string, unknown>, ctx.abortSignal, !readOnly);
            const [pdf, ...others] = result.content.flatMap(block => pdfIn(block) ?? []);
            const rest = pdf ? { content: result.content.filter(block => !pdfIn(block)) } : result;
            const content = await toMcpModelContent(server.name, rest);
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
      const sections = tools.length && instructionSections(server, client.instructions) || [];
      if (allowSearch && server.exposure !== 'direct') {
        const definitions = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
        if (Buffer.byteLength(JSON.stringify(definitions)) >= deferredCatalogBytes) {
          // Each server names itself, so a chat hears only of those that it has.
          sections.push(section(`mcp_discovery_${server.name}`,
            () => `The MCP server ${name} has more tools. Use tool_search to find them when needed.`, { tag: false }));
          tools = tools.map(tool => ({ ...tool, deferred: true }));
        }
      }
      if (logbook && remoteNames.has('write')) {
        sections.push(section('logbook_tag',
          () => 'When you create a note in Logbook, end it with a line that says #pilot. Do not add this to notes that already exist.'));
      }
      return { ...bare, sections, tools };
    });
    console.info(`MCP ${name}: discovered ${extension.tools?.length ?? 0} tools.`);
    return extension;
  } catch (error) {
    const isDown = error instanceof ServerError && error.down;
    let cause = error instanceof ServerError ? error.cause : error;
    while (cause instanceof McpInitializeRejectedError) cause = cause.rejection;
    failed.set(server, isDown ? 'down' : cause instanceof McpHttpError && (cause.status === 401 || cause.status === 403) ? 'denied' : 'failed');
    // Later attempts pass a signal. They have nothing new to report while the server stays down.
    if (!abort || !(isDown || abort.aborted)) console.warn(error instanceof Error ? error.message : `MCP ${name}: discovery failed.`);
    // A chat without web access must not hold the name, or it gets the tools once the server answers.
    return bare;
  }
}

/** Only a server that was down gets another try. Clear the reason once its tools are installed. */
export type MissingServer = { name: string; reason?: McpIssue; find(signal: AbortSignal): Promise<HostExtension[] | undefined> };

export async function loadMcpExtensions(servers: readonly McpServer[], installed: readonly HostExtension[] = [],
  missing: MissingServer[] = []): Promise<HostExtension[]> {
  const allowSearch = !installed.some(ext => ext.name === 'tool-search' || ext.tools?.some(tool => tool.name === TOOL_SEARCH_TOOL_NAME));
  const failed = new Map<McpServer, McpIssue>();
  const extensions = await Promise.all(servers.map(server => discover(server, allowSearch, failed)));
  const names = new Set<string>();
  function claimNames(extension: HostExtension) {
    for (const tool of extension.tools ?? []) {
      if (names.has(tool.name)) throw new Error(`MCP provider tool name collision in ${extension.name}.`);
      names.add(tool.name);
    }
  }
  extensions.forEach(claimNames);
  const isDeferred = (extension: HostExtension) => !!extension.tools?.some(tool => tool.deferred);
  let searchable = extensions.some(isDeferred);
  // The search itself stays in Pilot. Without a server to keep, a chat without web access has nothing to find.
  const search: HostExtension = { ...createToolSearchExtension(), ...(!servers.some(server => server.offline) && { online: true }) };
  missing.push(...Array.from(failed, ([server, reason]): MissingServer => ({
    name: server.name, reason,
    async find(signal: AbortSignal) {
      const retry = new Map<McpServer, McpIssue>();
      const extension = await discover(server, allowSearch, retry, signal);
      if (retry.size) { this.reason = retry.get(server); return; }
      claimNames(extension);
      if (!isDeferred(extension)) return [extension];
      if (searchable) return [extension];
      searchable = true;
      return [search, extension];
    }
  })));
  if (searchable) extensions.push(search);
  // A reply that has started gets new tools only under a name that it had from the start.
  else if (allowSearch && missing.some(server => server.reason === 'down')) extensions.push({ ...search, tools: undefined });
  return extensions;
}
