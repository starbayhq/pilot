import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isJsonRpcNotification, isJsonRpcResponse, JSON_RPC_ERROR_CODES, McpAbortError, McpClient, McpConnectionClosedError, McpError,
  McpHttpError, McpInitializeRejectedError, McpSessionExpiredError, McpTimeoutError, MCP_OUTPUT_MAX_BYTES, STATELESS_PROTOCOL_VERSION,
  StdioTransport, StreamableHttpTransport, type CallToolResult, type JsonRpcMessage, type McpRequestOptions, type McpTransportSendOptions, type ProgressNotification, type Tool
} from '@earendil-works/pi-mcp';
import { McpOAuthAuthorizationRequiredError, OAuthError } from '@earendil-works/pi-mcp/oauth';
import { mcpPrograms } from './mcp-confine.ts';
import { discourseProgram } from './mcp-discourse.ts';
import { certificateProblem } from './mcp-signin.ts';
import type { mcpOAuth } from './mcp-oauth.ts';
import { graphemeSlice, type McpIssue } from '@starbayhq/pilot-core/contracts';
import { record, redact, type McpServer } from './mcp-config.ts';

// Base64 and JSON around the 5 MiB of pictures and PDFs that Logbook puts in one answer.
const maxMessageBytes = 8 * 1024 * 1024;
// Preparing a list blocks Pilot, for about a second at this size.
const maxListBytes = 4 * 1024 * 1024;
const idleMs = 10 * 60_000;
const connectionLimit = 8;
export type Catalog = { tools: Tool[]; instructions?: string; resources?: true };
export class CatalogError extends Error {}
class LocalRefusal extends Error {}
export class RateLimit extends McpHttpError {
  readonly seconds: number;
  readonly retryAt: number;
  constructor(value: string | null) {
    const now = Date.now();
    const wait = value && /^\d+$/.test(value) ? Number(value)
      : value?.endsWith(' GMT') ? Math.ceil((Date.parse(value) - now) / 1000) : Infinity;
    // Keep the same bound for both forms of Retry-After so the retry timer cannot overflow.
    const seconds = wait <= 999_999 ? Math.max(0, wait) : Infinity;
    super(429, 'too many requests. Try again ' + (Number.isFinite(seconds) ? `in ${seconds} second${seconds === 1 ? '' : 's'}` : 'later'));
    this.seconds = seconds;
    this.retryAt = now + (Number.isFinite(seconds) ? Math.min(Math.max(1, seconds), 3600) : 30) * 1000;
  }
}
const catalogLimit = 'tool catalog exceeds 1,024 tools or 4 MiB';
export const uncertainOutcome = ' The action may already have happened. Check before you try again.';

/** Pi reads up to 1,000 pages before anyone sees one. Together they get the room of one list. */
class CatalogClient extends McpClient {
  private room = 0;
  private remaining = 0;
  toolsExpireAt = Infinity;
  beforePage?: () => void;

  override async listTools(options?: McpRequestOptions) {
    // A partial list must not renew the previous tools.
    try { return await super.listTools(options); }
    catch (error) { this.toolsExpireAt = 0; throw error; }
  }

  override async request<T>(method: string, params?: Record<string, unknown>, options?: McpRequestOptions): Promise<T> {
    const key = method === 'tools/list' ? 'tools' : method === 'resources/list' ? 'resources'
      : method === 'resources/templates/list' ? 'resourceTemplates' : undefined;
    // The two resource lists run in order and share one budget, even if the first method is unsupported.
    if (key && key !== 'resourceTemplates' && !params) { this.room = maxListBytes; this.remaining = 1024; }
    else if (key) this.beforePage?.();
    const result = await super.request<T>(method, params, options);
    if (key) {
      const items = record(result) && result[key];
      if (Array.isArray(items)) this.remaining -= items.length;
      if (key === 'tools') {
        if (!params) this.toolsExpireAt = Infinity;
        const ttl = record(result) && result.ttlMs;
        if (typeof ttl === 'number' && ttl >= 0) this.toolsExpireAt = Math.min(this.toolsExpireAt, Date.now() + ttl);
      }
      this.room -= Buffer.byteLength(JSON.stringify(result));
      if (this.room < 0 || this.remaining < 0) throw new CatalogError(key === 'tools' ? catalogLimit : 'resource list exceeds 1,024 entries or 4 MiB');
    }
    return result;
  }
}

class McpHttpTransport extends StreamableHttpTransport {
  private cancellation?: Promise<void>;
  private answers = 0;

  override send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void> {
    // Each answer is a request of its own. A server that asks on and on without taking them gets no more.
    if (isJsonRpcResponse(message)) {
      if (this.answers >= 8) return Promise.resolve();
      this.answers++;
      return super.send(message, options).finally(() => { this.answers--; });
    }
    const sent = super.send(message, options);
    if (isJsonRpcNotification(message) && message.method === 'notifications/cancelled') {
      this.cancellation = Promise.allSettled([this.cancellation, sent]).then(() => {});
    }
    return sent;
  }

  async finishCancellation() {
    if (this.cancellation) await Promise.race([this.cancellation, delay(250, undefined, { ref: false })]);
  }
}

function failure(error: unknown): string {
  if (error instanceof RateLimit) return error.message;
  if (error instanceof McpInitializeRejectedError) return failure(error.rejection);
  if (error instanceof McpTimeoutError) return 'request timed out';
  if (error instanceof McpSessionExpiredError) return 'the session expired (HTTP 404). The next request starts a new session';
  if (error instanceof McpHttpError) {
    const status = `(HTTP ${error.status})`;
    if (error.status === 401 || error.status === 403) return `access denied ${status}. Check the credentials and permissions for this server`;
    if (error.status === 408) return 'request timed out';
    if (error.status >= 500) return `server unavailable ${status}. Check that it is running`;
    return `request refused ${status}. Check the server address and settings`;
  }
  // Pi has no error class for this, and reports it as a protocol error if the server streams its answer.
  if (error instanceof Error && /^MCP .+ exceeds \d+ bytes$/.test(error.message)) return 'the answer is larger than 8 MiB. Ask for less at once';
  if (error instanceof McpError && error.code === -32021) return 'the server needs a client feature that Pilot does not have, such as sampling, roots or elicitation';
  if (error instanceof McpError) return error.code === JSON_RPC_ERROR_CODES.invalidParams
    ? 'the server rejected the arguments. If the server has changed its tools, refresh its tools in Settings'
    : 'the server reported an error. Check its logs for details';
  if (error instanceof CatalogError) return error.message;
  return certificateProblem(error) ?? 'could not get a reply from the server. Check that it is running';
}

/** Whether the server could not answer, such as during its own restart. A refusal or a bad catalog stays until someone changes it. */
function serverDown(error: unknown): boolean {
  if (error instanceof McpInitializeRejectedError) return serverDown(error.rejection);
  if (error instanceof Error && error.message.startsWith("MCP server supports none of this client's protocol versions:")) return false;
  if (['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException)?.code ?? '')) return false;
  if (error instanceof McpSessionExpiredError) return true;
  if (error instanceof McpHttpError) return error.status >= 500 || error.status === 408 || error.status === 429;
  return !(error instanceof McpError) && !(error instanceof CatalogError);
}

/** Whether the server turned a call down before it did anything. */
function refused(error: unknown) {
  if (error instanceof McpHttpError) return [400, 401, 403, 405].includes(error.status);
  return error instanceof McpError && (error.code === JSON_RPC_ERROR_CODES.invalidParams || error.code === JSON_RPC_ERROR_CODES.methodNotFound);
}

type Connection = {
  admit?: Promise<void>; stale?: boolean; listRetry?: Operation;
  server: McpServer; chat?: string; client?: CatalogClient; transport?: StdioTransport | McpHttpTransport;
  tail: Promise<void>; idle?: NodeJS.Timeout; stop: AbortController; changed?: 'pending' | 'queued' | 'expired' | Operation; changedAt?: number; pause?: number; badOutput?: Error;
  tools?: Tool[]; resources?: Promise<ResourceList>; closing?: Promise<void>;
};
type Call = { name?: string; args: Record<string, unknown>; known?: Tool; readOnly: boolean; started?: boolean; progress?: (text: string) => void };
type Operation = { chat?: string; call?: Call; abort?: AbortSignal; override?: { until: number }; notification?: true; broadcast?: true };

/** What an approval covers. The card shows only the arguments, not what a new version of the tool makes of them. */
export const definition = ({ description, inputSchema, annotations }: Tool) => JSON.stringify([description, inputSchema, annotations]);

/** Whether this connection has another tool than the chat, or than the one that the owner approved. */
function toolChanged(c: Connection, { name, known, readOnly }: Call, tools = c.tools) {
  if (name === undefined) return !c.client?.serverCapabilities?.resources;
  if (!known) return false;
  const tool = tools?.find(t => t.name === name);
  return !tool || (readOnly ? tool.annotations?.readOnlyHint !== true : c.server.approval !== 'never' && definition(tool) !== definition(known));
}

type ResourceList = { pages: string[]; uris: Set<string>; templates: string[] };

// Match simple variables and reserved expansions such as file://{+path}. Never compile a server's template as a regular expression.
function matchesTemplate(uri: string, template: string) {
  if (uri.length > 8192 || template.length > 8192 || /[{}]/.test(uri)) return false;
  const parts = template.split(/\{(\+?[\w.]+)\}/);
  if (!uri.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length; i += 2) {
    const literal = parts[i + 1];
    const end = i + 2 === parts.length ? uri.length - literal.length : uri.indexOf(literal, at);
    if (end <= at || !uri.startsWith(literal, end)) return false;
    const allowed = parts[i].startsWith('+') ? /^(?:[\w.~:/?#[\]@!$&'()*+,;=-]|%[\da-f]{2})+$/i : /^(?:[\w.~-]|%[\da-f]{2})+$/i;
    if (!allowed.test(uri.slice(at, end))) return false;
    at = end + literal.length;
  }
  return at === uri.length;
}

function explain(error: unknown, connection: Connection, timedOut: boolean, unconfined: boolean) {
  const { server, transport, badOutput } = connection;
  if (timedOut || error instanceof McpTimeoutError) {
    return 'command' in server && !connection.tools
      ? 'starting the program timed out. The first npx or uvx install can take a while. Check network access or increase timeout'
      : 'request timed out. Check the server or increase its "timeout" setting (in seconds)';
  }
  if (badOutput instanceof CatalogError) return badOutput.message;
  if (badOutput) return /exceeds \d+ bytes/.test(badOutput.message) ? failure(badOutput)
    : 'the program printed something other than MCP messages on stdout. Send logs to stderr';
  if (server.discourse && error instanceof McpHttpError && error.status === 404) {
    return 'forum server not found (HTTP 404). An admin may have turned off MCP on the forum';
  }
  if (!connection.tools && 'url' in server && error instanceof McpHttpError && [404, 405, 410].includes(error.status)
    && /\/sse\/?$/i.test(new URL(server.url).pathname)) {
    return `request refused (HTTP ${error.status}). Use the server’s Streamable HTTP URL, often ending in /mcp instead of /sse`;
  }
  if (!connection.tools && server.protocol === STATELESS_PROTOCOL_VERSION && (error instanceof McpError
    ? error.code === JSON_RPC_ERROR_CODES.methodNotFound || error.code === -32022
    : error instanceof Error && error.message.startsWith("MCP server supports none of this client's protocol versions:"))) {
    return `the server does not support ${server.protocol}. Set protocol to "auto"`;
  }
  if ('command' in server) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return 'program or working directory not found. Check the command, PATH and cwd';
    if (code === 'ELOCK') return (error as Error).message;
    if (code === 'EACCES') return 'permission denied. Check that Pilot can run this program';
    if (error instanceof McpConnectionClosedError || code === 'EPIPE') {
      const { stderr } = transport as StdioTransport;
      // npm's update notice alone can fill the last four lines and hide why the program stopped.
      const tail = redact(server, stderr.trim()).split(/\r?\n/).filter(line => !/^npm notice\b/.test(line)).slice(-4).join('\n').slice(-600);
      const kept = !unconfined && /EACCES|EPERM|permission denied|not permitted/i.test(stderr)
        ? '. It can only use folders that you name in its cwd or arguments, never Pilot’s own, and no Unix sockets such as Docker’s' : '';
      return 'the program exited before replying' + kept + (tail ? ':\n' + tail : '. Check its command and arguments');
    }
  }
  return failure(error);
}

/** One queue per chat and server. An unclaimed connection belongs to discovery until the first chat takes it. */
export function mcpConnections(dataDir: string, listed: (server: McpServer, catalog: Catalog) => void,
  failed: (server: McpServer, issue: McpIssue | 'signin', message: string, retryMs?: number) => void,
  oauth?: Awaited<ReturnType<typeof mcpOAuth>>, programs = mcpPrograms(dataDir), defer?: (server: McpServer, ms: number) => void) {
  const connections = new Set<Connection>();
  const limits = new WeakMap<McpServer, { until: number }>();
  const published = new WeakMap<McpServer, number>();
  const lastList = new WeakMap<McpServer, { order: number; tools: Tool[] }>();
  const removed = new WeakSet<McpServer>();
  let sequence = 0;
  let closed = false;

  function acceptResult(server: McpServer, order: number, schedulesRetry = false) {
    // A call can fail after publishing its own list. Only a new retry supersedes every list in flight.
    if (order < (published.get(server) ?? 0)) return false;
    published.set(server, schedulesRetry ? ++sequence : order);
    return true;
  }

  async function disconnect(c: Connection) {
    if (c.transport instanceof McpHttpTransport) await c.transport.finishCancellation();
    await (c.closing ?? c.client?.close())?.catch(() => {});
    c.closing = undefined;
    c.client = c.transport = c.tools = c.resources = c.badOutput = c.stale = undefined;
  }
  // A chat can own another chat's change even while retrying a refused handshake.
  function releaseChange(c: Connection) {
    if (typeof c.changed === 'object' && c.changed.broadcast && !removed.has(c.server)) defer?.(c.server, 0);
    c.changed = undefined;
  }
  function retire(c: Connection) {
    if (!c.stop.signal.aborted) {
      clearTimeout(c.idle);
      releaseChange(c);
      c.stop.abort();
      c.tail = c.tail.then(() => disconnect(c)).finally(() => connections.delete(c));
    }
    return c.tail;
  }

  function queueChange(c: Connection, owner?: Operation) {
    if (c.changed !== 'pending' && (!owner || c.changed !== owner)) return;
    if (c.stop.signal.aborted || c.client?.connectionState !== 'connected') return releaseChange(c);
    c.changed = 'queued';
    void run(c.server, { chat: c.chat, notification: true }).catch(() => {});
  }

  async function open(c: Connection, signal: AbortSignal, timeout: number) {
    const { server } = c;
    if (server.problem) throw new CatalogError(server.problem);
    const client = c.client = new CatalogClient({ name: 'starbay-pilot', version: '1', protocol: server.protocol, requestTimeoutMs: timeout });
    if ('command' in server) {
      const forum = await discourseProgram(dataDir, server);
      const { env, ...program } = await programs.start(server, forum);
      c.transport = new StdioTransport({ ...program, inheritEnv: false, env: { ...env, ...forum?.env }, maxMessageBytes, maxStderrBytes: 4096 });
      c.transport.onError(error => {
        if (c.client !== client || (error as NodeJS.ErrnoException).code === 'EPIPE') return;
        c.badOutput = error;
        c.closing ??= client.close();
      });
    } else {
      c.transport = new McpHttpTransport({ url: server.url, headers: server.headers, authProvider: oauth?.provider(server), maxMessageBytes,
        // A GET with Last-Event-ID resumes a pending answer even on servers without tool notifications.
        fetch: async (input, init) => {
          if (init?.method === 'GET' && !client.serverCapabilities?.tools?.listChanged && !client.serverCapabilities?.resources?.listChanged &&
            !new Headers(init.headers).has('last-event-id')) return new Response(null, { status: 405 });
          const res = await fetch(input, { ...init, redirect: 'error' });
          // Pi translates stateless 4xx JSON replies to RPC errors, dropping Retry-After.
          if (res.status !== 429) return res;
          await res.body?.cancel();
          const limit = new RateLimit(res.headers.get('retry-after'));
          limits.set(server, { until: Math.max(limits.get(server)?.until ?? 0, limit.retryAt) });
          throw limit;
        } });
    }
    // Bound all progress, including unsolicited notifications with no matching call.
    let nextSecond = 0, updates = 0, bytes = 0;
    client.onNotification('notifications/progress', params => {
      const now = performance.now();
      if (now >= nextSecond) { nextSecond = now + 1000; updates = bytes = 0; }
      if (record(params) && typeof params.message === 'string') bytes += Buffer.byteLength(params.message);
      if (++updates > 1024 || bytes > maxMessageBytes) {
        c.badOutput = new CatalogError('too many progress updates');
        c.closing ??= client.close();
      }
    });
    client.onNotification('notifications/tools/list_changed', () => {
      if (c.stop.signal.aborted || client !== c.client) return;
      const owner = limits.has(server) && [...connections].find(peer => peer.server === server && peer.listRetry && !peer.stop.signal.aborted);
      if (!owner && (c.changed === 'pending' || c.changed === 'queued')) return;
      // The first changes are read at once. A server that reports one after every list has to wait longer each time.
      const now = Date.now();
      c.pause = now - (c.changedAt ?? 0) > 60_000 ? 0 : Math.min((c.pause || 50) * 2, 30_000);
      c.changedAt = now;
      // Share discovery before the delay can outlast Retry-After. Each other chat still needs its own list on next use.
      if (owner && owner.listRetry) {
        if (owner !== c) {
          c.changed = 'expired';
          owner.listRetry.broadcast = true;
        }
        owner.changed = owner.listRetry;
        return;
      }
      c.changed = 'pending';
      setTimeout(() => { if (client === c.client) queueChange(c); }, c.pause).unref();
    });
    client.onNotification('notifications/resources/list_changed', () => { if (client === c.client) c.resources = undefined; });
    // Pi's connect has no signal. Closing also stops a hung notifications/initialized POST.
    signal.throwIfAborted();
    const cancel = () => { c.closing ??= client.close(); };
    signal.addEventListener('abort', cancel, { once: true });
    try { await client.connect(c.transport); }
    finally { signal.removeEventListener('abort', cancel); }
    const toolsListChanged = client.serverCapabilities?.tools?.listChanged, resourcesListChanged = client.serverCapabilities?.resources?.listChanged;
    if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && (toolsListChanged || resourcesListChanged)) {
      void client.listen({ toolsListChanged, resourcesListChanged }).then(stream => stream.closed).catch(() => {});
    }
  }

  // A server might echo its credentials in a tool definition or result. Keep that out of the cache and the chat.
  function checkReply(server: McpServer, reply: unknown) {
    // An error often names the address that failed, with the key in it.
    const secrets = [...server.credentials ?? [], ...server.keys ?? []].flatMap(secret => [secret, encodeURIComponent(secret.toWellFormed())]);
    if (!secrets.length) return;
    const text = JSON.stringify(reply);
    if (secrets.some(secret => text.includes(JSON.stringify(secret).slice(1, -1)))) {
      throw new CatalogError('the server returned a private credential. Check the server before trying again');
    }
  }

  // Only the capability is saved globally. Names and addresses may depend on the current chat's session.
  async function resourceList(server: McpServer, client: McpClient, signal: AbortSignal): Promise<ResourceList> {
    const optional = (error: unknown): never[] => {
      if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return [];
      throw error;
    };
    const resources = await client.listResources({ signal }).catch(optional);
    const templates = await client.listResourceTemplates({ signal }).catch(optional);
    checkReply(server, [resources, templates]);
    const pages = [''];
    let used = 0;
    for (const item of [...resources, ...templates]) {
      const { name, title, description, mimeType } = item;
      const address = 'uri' in item ? { uri: item.uri } : { uriTemplate: item.uriTemplate };
      const line = JSON.stringify({ ...address, name, title, description, mimeType }) + '\n';
      const size = Buffer.byteLength(line);
      if (used && used + size > MCP_OUTPUT_MAX_BYTES - 32) { pages.push(''); used = 0; }
      pages[pages.length - 1] += line;
      used += size;
    }
    return { pages, uris: new Set(resources.map(r => r.uri)), templates: templates.map(t => t.uriTemplate) };
  }

  // A 429 can arrive while a notification is queued, a session is opening or a call is listing tools.
  function checkLimit(c: Pick<Connection, 'server' | 'client' | 'changed'>, operation: Operation) {
    const wait = limits.get(c.server);
    if (!wait || wait === operation.override || Date.now() >= wait.until) return;
    if (c.changed !== 'expired' && (!operation.call || c.changed === operation)) {
      if (c.client) c.client.toolsExpireAt = 0;
      c.changed = undefined;
      defer?.(c.server, wait.until - Date.now());
    }
    throw new LocalRefusal(`MCP mcp.${c.server.name}: too many requests. Try again later.`);
  }

  async function request(c: Connection, operation: Operation, retry: boolean, shared = false): Promise<CallToolResult | undefined> {
    const { server } = c, { call, abort, override } = operation;
    if (abort?.aborted || c.stop.signal.aborted) throw new McpAbortError();
    if (operation.notification && !retry) {
      // A read ahead of this notification may have handled the change already.
      if (c.changed !== 'queued' && c.tools) return;
      // A list waiting for Retry-After will start from page one and see this change too.
      if (c.listRetry) {
        c.changed = c.listRetry;
        return;
      }
    }
    checkLimit(c, operation);
    const order = ++sequence;
    if (call) call.started = true;
    const timeout = server.timeout !== undefined ? Math.ceil(server.timeout * 1000) : 'command' in server && !c.client ? 120_000 : 30_000;
    // Progress renews the shared setup/call timeout, at most tenfold or ten minutes. Never shorten a longer configured timeout.
    const expired = new AbortController(), deadline = expired.signal;
    using timers = new DisposableStack();
    const idle = timers.adopt(setTimeout(() => expired.abort(), timeout).unref(), clearTimeout);
    const report = call?.progress;
    const limit = Math.max(timeout, Math.min(10 * timeout, 600_000)), end = performance.now() + limit;
    if (report) timers.adopt(setTimeout(() => expired.abort(), limit).unref(), clearTimeout);
    const signal = AbortSignal.any([c.stop.signal, deadline, ...abort ? [abort] : []]);
    let nextUpdate = 0;
    const onProgress = report && (({ progress, total, message }: ProgressNotification) => {
      if (signal.aborted || !Number.isFinite(progress)) return;
      const now = performance.now();
      if (now >= end) return expired.abort();
      idle.refresh();
      if (now < nextUpdate) return;
      nextUpdate = now + 500;
      const amount = Number.isFinite(total) ? progress + '/' + total : String(progress);
      const text = typeof message === 'string' && message.length <= 4096 && redact(server, message).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
      report(text ? graphemeSlice(amount + ' · ' + text, 0, 140) : amount);
    });
    let sent = false;
    try {
      signal.throwIfAborted();
      // A session without either capability needs a new handshake to advertise tools.
      if (c.client && !c.client.serverCapabilities?.tools && !c.client.serverCapabilities?.resources) c.stale = true;
      if (c.stale || c.client?.connectionState === 'closed') await disconnect(c);
      if (!c.client) {
        await open(c, signal, timeout);
        checkLimit(c, operation);
      }
      const client = c.client!;
      signal.throwIfAborted();
      // Catalog and resource lists hold the connection exclusively, including between pages.
      if (!shared && 'url' in server) {
        client.beforePage = () => checkLimit(c, operation);
        timers.defer(() => { client.beforePage = undefined; });
      }
      if (!call || !shared && (!c.tools || c.changed || Date.now() >= client.toolsExpireAt || toolChanged(c, call))) {
        // A read can take over a delayed change. Keep it through a short retry and leave later changes pending.
        if (c.changed) c.changed = operation;
        const tools = client.serverCapabilities?.tools ? await client.listTools({ signal }) : [];
        signal.throwIfAborted();
        const catalog: Catalog = { tools, instructions: client.instructions?.slice(0, 4000), ...client.serverCapabilities?.resources && { resources: true } };
        checkReply(server, catalog);
        c.tools = tools;
        checkLimit(c, operation);
        // A session can use its own list. Only a newer request can replace the shared catalog or cancel its retry.
        if (acceptResult(server, order)) {
          listed(server, catalog);
          lastList.set(server, { order, tools });
          // Read again can clear the wait it started with, never a newer 429 from another chat.
          if (override && limits.get(server) === override) limits.delete(server);
        }
        if (c.changed === operation) c.changed = undefined;
        if (!call) return;
        // Check a newer catalog only if this session reported a change while its own list was in flight.
        const newer = c.changed && lastList.get(server);
        if (toolChanged(c, call) || newer && newer.order > order && toolChanged(c, call, newer.tools)) {
          throw new LocalRefusal('The tool or its permissions changed. Check the current tools before trying again.');
        }
      }
      signal.throwIfAborted();
      sent = true;
      let result: CallToolResult;
      const options = { signal, onProgress, timeoutMs: Infinity }; // The shared deadline already covers this request.
      if (call.name !== undefined) result = await client.callTool(call.name, call.args, options);
      else if (typeof call.args.uri === 'string') {
        const uri = call.args.uri;
        const list = await c.resources;
        if (!list || !c.resources || !list.uris.has(uri) && !list.templates.some(template => matchesTemplate(uri, template))) {
          return { isError: true, content: [{ type: 'text', text: 'Unknown resource. List resources without a URI, then use a listed address or template.' }] };
        }
        const { contents } = await client.readResource(uri, options);
        result = { content: contents.map(resource => ({ type: 'resource', resource })) };
      } else {
        const page = Number(call.args.page ?? 1);
        if (page === 1 && !client.serverCapabilities?.resources?.listChanged) c.resources = undefined;
        const { pages } = await (c.resources ??= resourceList(server, client, signal)).catch(error => { c.resources = undefined; throw error; });
        const text = (pages[page - 1] ?? 'No such page.') || 'No resources or templates.';
        result = { content: [{ type: 'text', text: text + (page < pages.length ? 'Next page: ' + (page + 1) : '') }] };
      }
      // Pi checks the array, but a malformed block saved to the transcript can break every later turn.
      if (result.content.some(block => {
        if (!block || typeof block.type !== 'string') return true;
        if (block.type === 'text') return typeof block.text !== 'string';
        if (block.type === 'image') return typeof block.data !== 'string' || typeof block.mimeType !== 'string';
        if (block.type !== 'resource') return false;
        const r = block.resource;
        return !r || typeof r.uri !== 'string' || typeof ('text' in r ? r.text : r.blob) !== 'string'
          || r.mimeType !== undefined && typeof r.mimeType !== 'string';
      })) throw new CatalogError('the server returned invalid content. Check the server’s reply');
      checkReply(server, result);
      return result;
    } catch (error) {
      if (error instanceof LocalRefusal) throw error;
      // Queue only the unfinished list. A sent call still needs the usual cancellation and session cleanup.
      if (abort?.aborted && c.changed) {
        queueChange(c, operation);
        if (!sent && c.client?.connectionState === 'connected') throw new McpAbortError();
      }
      // Discovery uses the manager's cancellable backoff even for a short rate limit.
      if (!retry && (!sent || call?.readOnly) && (error instanceof McpSessionExpiredError || call && error instanceof RateLimit && error.seconds <= 2)) {
        c.stale ||= error instanceof McpSessionExpiredError;
        if (!sent && error instanceof RateLimit) c.listRetry = operation;
        throw error; // run() tries once more.
      }
      if (sent && error instanceof RateLimit) throw new Error(`MCP mcp.${server.name}: ${error.message}.`);
      if (server.discourse && sent && error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.invalidParams && error.message === 'Unknown tool') {
        void run(server, { chat: c.chat }).catch(() => {});
        throw new Error('This tool is no longer available on the forum. Pilot is refreshing its tools.');
      }
      // Pi throws a plain Error for input_required without a handler. Keep the server available.
      if (error instanceof Error && error.message.startsWith('MCP server asked for input this client does not provide:')) {
        error = new McpError(-32021, error.message);
      }
      const denied = error instanceof McpInitializeRejectedError ? error.rejection : error;
      if (sent && oauth?.forumAccess(server)) {
        if (denied instanceof McpHttpError && denied.status === 403) {
          throw new Error('This tool needs a permission the forum did not grant. To change permissions, choose Change access beside the server in Settings → MCP servers.');
        }
        if (denied instanceof McpError && denied.code === -32001) throw new Error('Your account does not have permission to do that on the forum.');
      }
      const signIn = denied instanceof McpOAuthAuthorizationRequiredError || denied instanceof OAuthError ||
        denied instanceof McpHttpError && denied.status === 401 && oauth?.connected(server.name);
      const reason = signIn ? 'sign in to this server in Settings → MCP servers' : explain(error, c, deadline.aborted, programs.unconfined);
      const uncertain = sent && !signIn && !call?.readOnly && !refused(error);
      const message = `MCP mcp.${server.name}: ${reason}.`;
      if (!sent || !(error instanceof McpError)) {
        const issue = signIn ? 'signin' : serverDown(error) && !c.badOutput ? 'down'
          : denied instanceof McpHttpError && [401, 403].includes(denied.status) ? 'denied' : 'failed';
        if ((!signal.aborted || deadline.aborted) && acceptResult(server, order, issue === 'down')) {
          failed(server, issue, message, error instanceof RateLimit && Number.isFinite(error.seconds) ? error.seconds * 1000 : undefined);
        }
        // Keep listening for changes after a rate-limited background refresh.
        if (shared) c.stale = true;
        else if (call || !(error instanceof RateLimit) || c.client?.connectionState !== 'connected') await disconnect(c);
      }
      if (uncertain) throw new Error(message + uncertainOutcome);
      if (abort?.aborted || c.stop.signal.aborted) throw new McpAbortError();
      throw new Error(message);
    }
  }

  function enqueue(c: Connection, operation: Operation, retry: boolean) {
    const { call } = operation;
    clearTimeout(c.idle);
    c.idle = undefined;
    // Let the next read join at once. Everything else waits for all earlier calls and holds back later ones.
    const prior = c.tail, admitted = Promise.withResolvers<void>();
    const result = (c.admit ?? prior).then(async () => {
      if ('url' in c.server && call?.readOnly && call.name && !c.stale && c.client?.connectionState === 'connected' &&
          c.tools && !c.changed && Date.now() < c.client.toolsExpireAt && !toolChanged(c, call)) {
        admitted.resolve();
        return request(c, operation, retry, true);
      }
      await prior;
      return request(c, operation, retry);
    });
    c.admit = admitted.promise;
    const done = c.tail = Promise.allSettled([prior, result]).then(async () => {
      // The last read closes a session that failed. If another call waits, that one does it.
      if (c.stale && c.tail === done) await disconnect(c);
      admitted.resolve();
      if (c.tail !== done) return;
      connections.delete(c);
      if (!c.client) return;
      connections.add(c); // oldest idle first
      c.idle = setTimeout(() => void retire(c), idleMs).unref();
    });
    return result;
  }

  async function run(server: McpServer, operation: Operation): Promise<CallToolResult | undefined> {
    const { chat, call, abort } = operation;
    for (let retry = false; ;) {
      if (closed || abort?.aborted) throw new McpAbortError();
      if (removed.has(server)) throw new Error('This MCP server was changed or removed.');
      const current = [...connections].filter(c => c.server === server && !c.stop.signal.aborted);
      let c: Connection | undefined = current.find(c => c.chat === chat) ?? current.find(c => !c.chat);
      if (!c && connections.size < connectionLimit) connections.add(c = { server, tail: Promise.resolve(), stop: new AbortController() });
      if (c) {
        c.chat = chat;
        try { return await enqueue(c, operation, retry); } catch (error) {
          // A refused read or setup gets a new turn and time limit, behind the calls that still use the old session.
          if (!(error instanceof McpHttpError)) throw error;
          retry = true;
          if (call) call.started = false;
          // A timer can wake early. Wait only for this response, then check for any newer limit at admission.
          const signal = abort ? AbortSignal.any([abort, c.stop.signal]) : c.stop.signal;
          while (error instanceof RateLimit && !signal.aborted) {
            const ms = error.retryAt - Date.now();
            if (ms <= 0) break;
            await delay(ms, undefined, { signal, ref: false }).catch(() => {});
          }
          if (c.listRetry === operation) c.listRetry = undefined;
          if (c.stop.signal.aborted) throw new McpAbortError();
          if (abort?.aborted) queueChange(c, operation);
          continue;
        }
      }
      const idle = [...connections].filter(c => c.idle);
      if (idle.length) {
        // Check the caller's limit before closing a session that may belong to another server.
        if (call) checkLimit({ server }, operation);
        // A refused handshake leaves a closed client. Prefer its slot unless a call is still waiting to retry.
        const unused = idle.find(c => c.client?.connectionState === 'closed' && (!c.listRetry || c.listRetry.abort?.aborted));
        await retire(unused ?? idle[0]);
      } else await Promise.race(Array.from(connections, c => c.tail));
    }
  }

  return {
    retryAt: (server: McpServer) => limits.get(server)?.until ?? 0,
    inheritLimit(server: McpServer, next: McpServer) {
      const wait = limits.get(server);
      if (wait) limits.set(next, wait);
    },
    refresh(server: McpServer) {
      // A chat can have its own tools. Read them on its next call without losing the session.
      for (const c of connections) if (c.server === server && c.client) c.client.toolsExpireAt = 0;
      return run(server, { override: limits.get(server) });
    },
    async call(server: McpServer, chat: string, name: string | undefined, args: Record<string, unknown>, known?: Tool, abort?: AbortSignal, progress?: Call['progress']) {
      const call: Call = { name, args, known, readOnly: known?.annotations?.readOnlyHint === true, progress };
      // Stop can arrive while another call owns the connection, or while all eight slots are busy.
      const waiting = Promise.withResolvers<never>();
      using _cancel = abort && addAbortListener(abort, () => { if (!call.started) waiting.reject(new McpAbortError()); });
      return (await Promise.race([run(server, { chat, call, abort }), waiting.promise]))!;
    },
    archive: (chat: string) => { for (const c of connections) if (c.chat === chat) void retire(c); },
    reset: (server: McpServer) => Promise.all([...connections].filter(c => c.server === server).map(retire)),
    async remove(server: McpServer, next?: McpServer) {
      removed.add(server);
      await this.reset(server);
      await programs.remove(server, next);
    },
    async close() {
      closed = true;
      await Promise.all(Array.from(connections, retire));
    }
  };
}
