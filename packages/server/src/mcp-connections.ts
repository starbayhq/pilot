import { addAbortListener } from 'node:events';
import { access, constants, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isJsonRpcNotification, isJsonRpcResponse, JSON_RPC_ERROR_CODES, McpAbortError, McpClient, McpConnectionClosedError, McpError,
  McpHttpError, McpInitializeRejectedError, McpSessionExpiredError, McpTimeoutError, STATELESS_PROTOCOL_VERSION,
  StdioTransport, StreamableHttpTransport, type CallToolResult, type JsonRpcMessage, type McpRequestOptions, type McpTransportSendOptions, type Tool
} from '@earendil-works/pi-mcp';
import { McpOAuthAuthorizationRequiredError, OAuthError } from '@earendil-works/pi-mcp/oauth';
import { discourseProgram } from './mcp-discourse.ts';
import type { mcpOAuth } from './mcp-oauth.ts';
import type { McpIssue } from '@starbayhq/pilot-core/contracts';
import { redact, type McpServer } from './mcp-config.ts';

// Base64 and JSON around the 5 MiB of pictures and PDFs that Logbook puts in one answer.
const maxMessageBytes = 8 * 1024 * 1024;
const idleMs = 10 * 60_000;
const connectionLimit = 8;
export type Catalog = { tools: Tool[]; instructions?: string };
export class CatalogError extends Error {}
const catalogLimit = 'tool catalog exceeds 1,024 tools or 8 MiB';
export const uncertainOutcome = ' The action may already have happened. Check before you try again.';

/** Pi reads up to 1,000 pages before anyone sees one. Together they get the room of one message. */
class CatalogClient extends McpClient {
  private room = 0;

  override async request<T>(method: string, params?: Record<string, unknown>, options?: McpRequestOptions): Promise<T> {
    const result = await super.request<T>(method, params, options);
    if (method === 'tools/list') {
      if (!params) this.room = maxMessageBytes;
      this.room -= Buffer.byteLength(JSON.stringify(result));
      if (this.room < 0) throw new CatalogError(catalogLimit);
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
    ? 'the server rejected the arguments. If the server has changed its tools, refresh its tools in Settings'
    : 'the server reported an error. Check its logs for details';
  if (error instanceof CatalogError) return error.message;
  return 'could not get a reply from the server. Check that it is running';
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
  if (error instanceof McpHttpError) return [400, 401, 403, 405, 429].includes(error.status);
  return error instanceof McpError && (error.code === JSON_RPC_ERROR_CODES.invalidParams || error.code === JSON_RPC_ERROR_CODES.methodNotFound);
}

async function programEnvironment(dataDir: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USER|LANG|LC_.*|TZ|TMPDIR|SHELL)$/.test(key))) as Record<string, string>;
  // npx sits beside the real node. PATH may only have a link to node, as under systemd.
  env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
  env.HOME ||= homedir();
  // The home of a service can be the folder with its chats and keys, and downloads would end up in its backups.
  const cache = process.env.CACHE_DIRECTORY;
  if (cache || !await access(env.HOME, constants.W_OK).then(() => true, () => false)) {
    env.HOME = join(cache || dataDir, 'mcp-home');
    await mkdir(env.HOME, { recursive: true, mode: 0o700 });
  }
  return env;
}

type Connection = {
  server: McpServer; chat?: string; client?: McpClient; transport?: StdioTransport | McpHttpTransport;
  tail: Promise<void>; idle?: NodeJS.Timeout; stop: AbortController; changed?: boolean; changedAt?: number; pause?: number; badOutput?: Error;
  tools?: Tool[]; closing?: Promise<void>;
};
type Call = { name: string; args: Record<string, unknown>; readOnly?: boolean; started?: boolean };

function explain(error: unknown, connection: Connection, timedOut: boolean) {
  const { server, transport, badOutput } = connection;
  if (timedOut || error instanceof McpTimeoutError) {
    return 'command' in server && !connection.tools
      ? 'starting the program timed out. The first npx or uvx install can take a while. Check network access or increase timeout'
      : 'request timed out. Check the server or increase its "timeout" setting (in seconds)';
  }
  if (badOutput) return /exceeds \d+ bytes/.test(badOutput.message) ? failure(badOutput)
    : 'the program printed something other than MCP messages on stdout. Send logs to stderr';
  if (!connection.tools && 'url' in server && error instanceof McpHttpError && [404, 405, 410].includes(error.status)
    && /\/sse\/?$/i.test(new URL(server.url).pathname)) {
    return `request refused (HTTP ${error.status}). Use the server’s Streamable HTTP URL, often ending in /mcp instead of /sse`;
  }
  if (!connection.tools && server.protocol === STATELESS_PROTOCOL_VERSION && (error instanceof McpError
    ? error.code === JSON_RPC_ERROR_CODES.methodNotFound || error.code === -32022
    : error instanceof Error && error.message.startsWith("MCP server supports none of this client's protocol versions:"))) {
    return `the server does not support ${server.protocol}. Set protocol to "auto"`;
  }
  if (transport instanceof StdioTransport) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return 'program or working directory not found. Check the command, PATH and cwd';
    if (code === 'EACCES') return 'permission denied. Check that Pilot can run this program';
    if (error instanceof McpConnectionClosedError || code === 'EPIPE') {
      const tail = redact(server, transport.stderr.trim()).split(/\r?\n/).slice(-4).join('\n').slice(-600);
      return 'the program exited before replying' + (tail ? ':\n' + tail : '. Check its command and arguments');
    }
  }
  return failure(error);
}

/** One queue per chat and server. An unclaimed connection belongs to discovery until the first chat takes it. */
export function mcpConnections(dataDir: string, listed: (server: McpServer, catalog: Catalog) => void,
  failed: (server: McpServer, issue: McpIssue | 'signin', message: string) => void, oauth?: Awaited<ReturnType<typeof mcpOAuth>>) {
  const connections = new Set<Connection>();
  const removed = new WeakSet<McpServer>();
  let environment: Promise<Record<string, string>> | undefined;
  let closed = false;

  async function disconnect(c: Connection) {
    if (c.transport instanceof McpHttpTransport) await c.transport.finishCancellation();
    await (c.closing ?? c.client?.close())?.catch(() => {});
    c.closing = undefined;
    c.client = c.transport = c.tools = c.badOutput = undefined;
  }
  function retire(c: Connection) {
    if (!c.stop.signal.aborted) {
      clearTimeout(c.idle);
      c.stop.abort();
      c.tail = c.tail.then(() => disconnect(c)).finally(() => connections.delete(c));
    }
    return c.tail;
  }

  async function open(c: Connection, signal: AbortSignal, timeout: number) {
    const { server } = c;
    const client = c.client = new CatalogClient({ name: 'starbay-pilot', version: '1', protocol: server.protocol, requestTimeoutMs: timeout });
    if ('command' in server) {
      const env = await (environment ??= programEnvironment(dataDir));
      const forum = await discourseProgram(dataDir, server);
      c.transport = new StdioTransport({ command: server.command, args: forum?.args ?? server.args, cwd: server.cwd, inheritEnv: false,
        env: { ...env, ...server.env, ...forum?.env }, maxMessageBytes, maxStderrBytes: 4096 });
      c.transport.onError(error => {
        if (c.client !== client || (error as NodeJS.ErrnoException).code === 'EPIPE') return;
        c.badOutput = error;
        c.closing ??= client.close();
      });
    } else {
      c.transport = new McpHttpTransport({ url: server.url, headers: server.headers, authProvider: oauth?.provider(server), maxMessageBytes,
        // A GET with Last-Event-ID resumes a pending answer even on servers without tool notifications.
        fetch: (input, init) => init?.method === 'GET' && !client.serverCapabilities?.tools?.listChanged
          && !new Headers(init.headers).has('last-event-id')
          ? Promise.resolve(new Response(null, { status: 405 })) : fetch(input, { ...init, redirect: 'error' }) });
    }
    client.onNotification('notifications/tools/list_changed', () => {
      if (c.changed || c.stop.signal.aborted || client !== c.client) return;
      c.changed = true;
      // The first changes are read at once. A server that reports one after every list has to wait longer each time.
      const now = Date.now();
      c.pause = now - (c.changedAt ?? 0) > 60_000 ? 0 : Math.min((c.pause || 50) * 2, 30_000);
      c.changedAt = now;
      setTimeout(() => {
        if (c.changed && client === c.client && !c.stop.signal.aborted) void enqueue(c).catch(() => {});
      }, c.pause).unref();
    });
    // Pi's connect has no signal. Closing also stops a hung notifications/initialized POST.
    signal.throwIfAborted();
    const cancel = () => { c.closing ??= client.close(); };
    signal.addEventListener('abort', cancel, { once: true });
    try { await client.connect(c.transport); }
    finally { signal.removeEventListener('abort', cancel); }
    if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && client.serverCapabilities?.tools?.listChanged) {
      void client.listen({ toolsListChanged: true }).then(stream => stream.closed).catch(() => {});
    }
  }

  // A server might echo its credentials in a tool definition or result. Keep that out of the cache and the chat.
  function checkReply(server: McpServer, reply: unknown) {
    if (!server.credentials?.length) return;
    const text = JSON.stringify(reply);
    if (server.credentials.some(secret => text.includes(JSON.stringify(secret).slice(1, -1)))) {
      throw new CatalogError('the server returned a private credential. Check the server before trying again');
    }
  }

  async function request(c: Connection, call?: Call, abort?: AbortSignal) {
    const { server } = c;
    if (abort?.aborted || c.stop.signal.aborted) throw new McpAbortError();
    if (call) call.started = true;
    const timeout = server.timeout !== undefined ? Math.ceil(server.timeout * 1000) : 'command' in server && !c.client ? 120_000 : 30_000;
    const deadline = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([c.stop.signal, deadline, ...abort ? [abort] : []]);
    let sent = false;
    for (let retry = false; ; retry = true) {
      try {
        signal.throwIfAborted();
        if (c.client?.connectionState === 'closed') await disconnect(c);
        if (!c.client) await open(c, signal, timeout);
        const client = c.client!;
        signal.throwIfAborted();
        if (!call || !c.tools || c.changed) {
          c.changed = false;
          const tools = client.serverCapabilities?.tools ? await client.listTools({ signal }) : [];
          if (tools.length > 1024) throw new CatalogError(catalogLimit);
          signal.throwIfAborted();
          const catalog = { tools, instructions: client.instructions?.slice(0, 4000) };
          checkReply(server, catalog);
          listed(server, catalog);
          c.tools = tools;
        }
        if (!call) return;
        const tool = c.tools.find(t => t.name === call.name);
        if (call.readOnly !== undefined && (!tool || call.readOnly && tool.annotations?.readOnlyHint !== true)) {
          throw new CatalogError('the tool or its permissions changed. Check the current tools before trying again');
        }
        signal.throwIfAborted();
        sent = true;
        const result = await client.callTool(call.name, call.args, { signal });
        checkReply(server, result);
        return result;
      } catch (error) {
        if (error instanceof McpSessionExpiredError && !retry && (!sent || call?.readOnly)) {
          await disconnect(c);
          sent = false;
          continue;
        }
        // Pi throws a plain Error for input_required without a handler. Keep the server available.
        if (error instanceof Error && error.message.startsWith('MCP server asked for input this client does not provide:')) {
          error = new McpError(-32021, error.message);
        }
        const denied = error instanceof McpInitializeRejectedError ? error.rejection : error;
        const signIn = denied instanceof McpOAuthAuthorizationRequiredError || denied instanceof OAuthError ||
          denied instanceof McpHttpError && denied.status === 401 && oauth?.connected(server.name);
        const reason = signIn ? 'sign in to this server in Settings → MCP servers' : explain(error, c, deadline.aborted);
        const uncertain = sent && !signIn && !call?.readOnly && !refused(error);
        const message = `MCP mcp.${server.name}: ${reason}.`;
        if (!sent || !(error instanceof McpError)) {
          if (!signal.aborted || deadline.aborted) failed(server, signIn ? 'signin' : serverDown(error) && !c.badOutput ? 'down'
            : denied instanceof McpHttpError && [401, 403].includes(denied.status) ? 'denied' : 'failed', message);
          await disconnect(c);
        }
        if (uncertain) throw new Error(message + uncertainOutcome);
        if (abort?.aborted || c.stop.signal.aborted) throw new McpAbortError();
        throw new Error(message);
      }
    }
  }

  function enqueue(c: Connection, call?: Call, abort?: AbortSignal) {
    clearTimeout(c.idle);
    c.idle = undefined;
    const result = c.tail.then(() => request(c, call, abort));
    const done = c.tail = result.then(() => {}, () => {}).then(() => {
      if (c.tail !== done) return;
      if (!c.client) { connections.delete(c); return; }
      connections.delete(c);
      connections.add(c); // oldest idle first
      c.idle = setTimeout(() => void retire(c), idleMs).unref();
    });
    return result;
  }

  async function run(server: McpServer, chat?: string, call?: Call, abort?: AbortSignal): Promise<CallToolResult | undefined> {
    for (;;) {
      if (closed || abort?.aborted) throw new McpAbortError();
      if (removed.has(server)) throw new Error('This MCP server was changed or removed.');
      const current = [...connections].filter(c => c.server === server && !c.stop.signal.aborted);
      const existing = current.find(c => c.chat === chat) ?? current.find(c => !c.chat);
      if (existing) {
        existing.chat = chat;
        return enqueue(existing, call, abort);
      }
      if (connections.size < connectionLimit) {
        const c = { server, chat, tail: Promise.resolve(), stop: new AbortController() };
        connections.add(c);
        return enqueue(c, call, abort);
      }
      const idle = [...connections].find(c => c.idle);
      if (idle) await retire(idle);
      else await Promise.race(Array.from(connections, c => c.tail));
    }
  }

  return {
    refresh: (server: McpServer) => run(server),
    async call(server: McpServer, chat: string, name: string, args: Record<string, unknown>, readOnly?: boolean, abort?: AbortSignal) {
      const call: Call = { name, args, readOnly };
      // Stop can arrive while another call owns the connection, or while all eight slots are busy.
      const waiting = Promise.withResolvers<never>();
      using _cancel = abort && addAbortListener(abort, () => { if (!call.started) waiting.reject(new McpAbortError()); });
      return (await Promise.race([run(server, chat, call, abort), waiting.promise]))!;
    },
    archive: (chat: string) => { for (const c of connections) if (c.chat === chat) void retire(c); },
    reset(server: McpServer) { for (const c of connections) if (c.server === server) void retire(c); },
    remove(server: McpServer) { removed.add(server); this.reset(server); },
    async close() {
      closed = true;
      await Promise.all(Array.from(connections, retire));
    }
  };
}
