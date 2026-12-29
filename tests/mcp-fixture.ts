import { once } from 'node:events';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const remoteTool = 'lookup-page';
export const modelTool = 'mcp__docs__lookup-page';
export const instructions = 'Link to a page as https://docs.example.com/ and its topic.';

// The program sits outside the checkout and Pilot's data, which are closed to it.
export async function folders(root: string) {
  const [data, cache, work] = ['data', 'cache', 'work'].map(name => join(root, name));
  for (const dir of [data, cache, work]) await mkdir(dir, { mode: 0o700 });
  await copyFile(new URL('./mcp-program.mjs', import.meta.url), join(work, 'program.mjs'));
  return { data, cache, work };
}

export async function writeMcpConfig(root: string, mcpServers: Record<string, unknown>, enabled = ['mcp.docs']) {
  const agents = join(root, 'agents');
  const config = join(root, 'pilot.toml');
  await mkdir(agents);
  await Promise.all([
    writeFile(config, `[mcp]
config = "mcp.json"

[extensions]
enabled = ${JSON.stringify(enabled)}

[agent]
instructions = "agents/chat.md"
`),
    writeFile(join(root, 'mcp.json'), JSON.stringify({ mcpServers })),
    writeFile(join(agents, 'chat.md'), 'Run the MCP test.\n')
  ]);
  return config;
}

interface ToolCall {
  name: string;
  arguments: { topic: string };
}
interface Request {
  jsonrpc: string;
  id?: number | string;
  method: string;
  params?: Partial<ToolCall> & {
    _meta?: Record<string, unknown>;
    cursor?: string;
    uri?: string;
    requestId?: number | string;
  };
}

export async function serveMcp({ authorization, holdFirstCall = false, stateless, responseDelay, description = 'Look up a documentation page.',
  content, structuredContent, resources, callError, annotations = { readOnlyHint: true }, schema = { type: 'string' }, choices }: {
  authorization?: string;
  holdFirstCall?: boolean;
  stateless?: 'fallback' | 'explicit-only';
  responseDelay?: (method: string) => number;
  description?: string;
  content?: object[];
  structuredContent?: unknown;
  resources?: object[];
  callError?: number | 'input_required';
  annotations?: object;
  schema?: object;
  choices?: object;
} = {}) {
  const requests: { id?: Request['id']; path?: string; method: string; authorization?: string; language?: string | string[] }[] = [];
  const calls: ToolCall[] = [];
  const cancelledRequestIds: Request['id'][] = [];
  const closedCallIds: Request['id'][] = [];
  const deletedSessions: string[] = [];
  let nextSession = 1;
  const server = createServer(async (req, res) => {
    const session = req.headers['mcp-session-id'];
    if (req.method === 'GET' && req.url === '/resume' && req.headers['last-event-id'] === 'accepted') {
      const id = requests.at(-1)?.id;
      const result = { content: [{ type: 'text', text: 'Saved.' }] };
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`);
    }
    if (req.method === 'DELETE' && !stateless && typeof session === 'string') {
      deletedSessions.push(session);
      return res.writeHead(204).end();
    }
    if (req.method !== 'POST') return res.writeHead(405).end();
    let body: Request;
    try {
      req.setEncoding('utf8');
      let text = '';
      for await (const chunk of req) text += chunk;
      body = JSON.parse(text);
      if (body.jsonrpc !== '2.0') throw new Error('Expected JSON-RPC 2.0');
    } catch {
      return res.writeHead(400).end();
    }
    requests.push({
      id: body.id, path: req.url, method: body.method,
      authorization: req.headers.authorization, language: req.headers['x-language']
    });
    if (req.url === '/offline') return res.writeHead(503).end();
    if (req.url === '/sse') return res.writeHead(405).end();
    if (session && req.url === '/expire/' + body.method) return res.writeHead(404).end();
    if (session === 'fixture-1' && req.url === '/expire-reads' && body.method === 'tools/call' &&
        body.params?.arguments?.topic !== 'slow') return res.writeHead(404).end();
    if (authorization && req.headers.authorization !== authorization) return res.writeHead(401).end();
    const reply = (payload: object, { sse = false, status = 200, sessionId }: {
      sse?: boolean; status?: number; sessionId?: string;
    } = {}) => {
      const json = JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload });
      res.writeHead(status, {
        'content-type': sse ? 'text/event-stream' : 'application/json',
        ...(sessionId && { 'mcp-session-id': sessionId })
      });
      res.end(sse ? `event: message\ndata: ${json}\n\n` : json);
    };
    const latency = responseDelay?.(body.method);
    if (latency) await delay(latency, undefined, { ref: false });
    const revision = '2026-07-28';
    const call = body.method === 'tools/call' ? body.params : undefined;
    if (stateless && body.method !== 'initialize') {
      const meta = body.params?._meta;
      const topic = call?.arguments?.topic;
      const param = topic && /[^ -~]/.test(topic) ? `=?base64?${Buffer.from(topic).toString('base64')}?=` : topic;
      if (req.headers['mcp-protocol-version'] !== revision || req.headers['mcp-method'] !== body.method
          || req.headers['mcp-name'] !== (call?.name ?? body.params?.uri) || req.headers['mcp-param-topic'] !== param || session !== undefined
          || meta?.['io.modelcontextprotocol/protocolVersion'] !== revision
          || (meta['io.modelcontextprotocol/clientInfo'] as { name?: string } | undefined)?.name !== 'starbay-pilot') {
        return reply({ error: { code: -32600, message: 'Incorrect stateless request headers or metadata' } }, { status: 400 });
      }
    }
    switch (body.method) {
      case 'initialize':
        if (stateless === 'explicit-only') return res.writeHead(403).end();
        if (stateless) return reply({ error: { code: -32022, message: 'Unsupported protocol version' } }, { status: 400 });
        return reply({ result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'test-docs', version: '1' },
          instructions
        } }, { sessionId: `fixture-${nextSession++}` });
      case 'server/discover':
        if (req.url === '/legacy') return reply({ result: { supportedVersions: ['2025-11-25'], capabilities: { tools: {} } } });
        return stateless ? reply({ result: { supportedVersions: [revision], capabilities: resources ? { resources: {} } : { tools: {} }, instructions } })
          : reply({ error: { code: -32601, message: 'Method not found' } });
      case 'notifications/initialized':
        return res.writeHead(202).end();
      case 'notifications/cancelled':
        cancelledRequestIds.push(body.params?.requestId);
        return res.writeHead(202).end();
      case 'resources/list': return reply({ result: { resources } });
      case 'resources/read': return reply({ result: { contents: content } });
      case 'tools/list': {
        const cursor = body.params?.cursor;
        if (cursor === undefined) return reply({ result: { tools: [], nextCursor: 'second-page' } });
        if (cursor !== 'second-page') return reply({ error: { code: -32602, message: 'Unknown cursor' } });
        return reply({ result: { tools: [{
          name: remoteTool,
          description,
          annotations,
          inputSchema: {
            type: 'object',
            properties: { topic: { ...schema, ...(stateless && { 'x-mcp-header': 'Topic' }) } },
            required: ['topic'],
            ...choices
          }
        }] } });
      }
      case 'tools/call': {
        if (typeof call?.name !== 'string' || typeof call.arguments?.topic !== 'string') return res.writeHead(400).end();
        calls.push({ name: call.name, arguments: call.arguments });
        if (req.url === '/resume') return res.writeHead(200, { 'content-type': 'text/event-stream' }).end('id: accepted\nretry: 5\ndata: \n\n');
        // Keep the accepted request in flight until the client stops or crashes.
        if (holdFirstCall && calls.length === 1) {
          if (call.arguments.topic === 'progress') {
            const progressToken = body.params?._meta?.progressToken;
            let progress = 0;
            const timer = setInterval(() => res.write('data: ' + JSON.stringify({
              jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++progress }
            }) + '\n\n'), 40);
            res.on('close', () => clearInterval(timer));
          }
          res.on('close', () => closedCallIds.push(body.id));
          res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
          return;
        }
        if (callError === 'input_required') return reply({ result: {
          resultType: 'input_required', inputRequests: { form: { method: 'elicitation/create', params: {} } }
        } });
        // A missing client feature is the one refusal with a status of its own.
        if (callError) return reply({ error: { code: callError, message: 'Refused' } }, callError === -32021 ? { status: 400 } : undefined);
        const isError = call.name !== remoteTool || call.arguments.topic === 'missing';
        const message = isError ? 'No matching documentation page.' : 'Documentation: ' + call.arguments.topic;
        return reply({ result: { isError, content: content ?? [{ type: 'text', text: message }], structuredContent } }, { sse: true });
      }
      default:
        return reply({ error: { code: -32601, message: 'Method not found' } });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests, calls, cancelledRequestIds, closedCallIds, deletedSessions,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })
  };
}
