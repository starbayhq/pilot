import { hash } from 'node:crypto';
import { mkdtempDisposable, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../packages/server/src/app.ts';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllEnvs();
});

const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0];
const remote = 'https://tools.example';
const path = '/mcp/servers/docs';
const publicOrigin = 'https://pilot.example';

async function pilot(dir: string, origin = publicOrigin) {
  const mcp = await loadMcpExtensions(dir, []);
  cleanup.push(mcp.close);
  await mcp.start();
  const basePath = '/ai';
  const root = origin + basePath + '/api/v1';
  const token = 'test-only';
  const app = createApp({ origin, basePath, dataDir: dir, runtime: {} as never, token, mcp });
  async function post(path: string, data?: unknown, session = '') {
    return app.request(root + path, { method: 'POST', headers: {
      Origin: origin, Cookie: session, ...(data !== undefined && { 'Content-Type': 'application/json' })
    }, body: JSON.stringify(data) });
  }
  const login = async () => cookie(await post('/session', { token }));
  const session = await login();
  return { mcp, root, login, post: (path: string, data?: unknown, id = session) => post(path, data, id),
    callback: (state: string, cookie: string, query = 'code=the-code') =>
      app.request(root + '/mcp/callback?state=' + state + '&' + query, { headers: { Cookie: cookie } }) };
}

function issuer(register = true) {
  const metadata = {
    issuer: remote, authorization_endpoint: remote + '/authorize', token_endpoint: remote + '/token',
    response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
    ...(register && { registration_endpoint: remote + '/register' })
  };
  const grants: URLSearchParams[] = [];
  const requests: string[] = [];
  const server = { metadata, grants, requests, valid: '', refused: false, challenge: remote + '/resource', echoed: '' };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push(url);
    const headers = new Headers(init?.headers);
    if (url === remote + '/resource') return Response.json({ resource: remote + '/mcp', authorization_servers: [remote] });
    if (url === remote + '/.well-known/oauth-authorization-server') return Response.json(metadata);
    if (url === remote + '/register') return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'registered', client_secret: 'private-client' });
    if (url === remote + '/token') {
      const params = new URLSearchParams(String(init?.body));
      grants.push(params);
      if (server.refused) return Response.json({ error: 'invalid_grant', error_description: 'private-refresh' }, { status: 400 });
      server.valid = 'private-access-' + grants.length;
      return Response.json({ access_token: server.valid, refresh_token: 'private-refresh-' + grants.length, token_type: 'Bearer', expires_in: 3600 });
    }
    if (url !== remote + '/mcp') throw new Error('Unexpected destination');
    if (!server.valid || headers.get('Authorization') !== 'Bearer ' + server.valid) return new Response(null, { status: 401,
      headers: { 'WWW-Authenticate': 'Bearer resource_metadata="' + server.challenge + '", scope="read"' } });
    const { id, method } = JSON.parse(String(init?.body));
    if (!id && id !== 0) return new Response(null, { status: 202 });
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: server.echoed || 'ok' }] };
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  cleanup.push(async () => { fetch.mockRestore(); });
  return server;
}

async function add(host: Awaited<ReturnType<typeof pilot>>) {
  expect((await host.post('/mcp/servers', { name: 'docs', entry: { url: remote + '/mcp' } })).status).toBe(201);
  await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('signin'));
}

it('binds the callback to its browser across restart, rotates once across chats and explains a refused renewal', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-oauth-'));
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const server = issuer();
  const first = await pilot(dir.path);
  await add(first);
  const start = await first.post(path + '/sign-in');
  const other = await first.post(path + '/sign-in', {}, await first.login());
  expect(start.headers.get('set-cookie')).toMatch(/HttpOnly.*Secure.*SameSite=Lax/i);
  const link = new URL((await start.json()).url);
  const state = link.searchParams.get('state')!;
  expect(link.searchParams.get('redirect_uri')).toBe(first.root + '/mcp/callback');
  expect(link.searchParams.get('scope')).toBe('read');
  expect(link.searchParams.get('client_id')).toBe('registered');
  expect(link.href).not.toContain('private');
  await first.mcp.close();
  const next = await pilot(dir.path);
  expect((await next.callback(state, cookie(other))).status).toBe(400);
  expect((await next.callback('0'.repeat(64), cookie(start))).status).toBe(400);
  expect(server.grants).toHaveLength(0);
  const result = await next.callback(state, cookie(start));
  expect(result.headers.get('Location')).toBe(publicOrigin + '/ai/?settings=mcp');
  expect((await next.callback(state, cookie(start))).status).toBe(400);
  expect(hash('sha256', server.grants[0].get('code_verifier')!, 'base64url')).toBe(link.searchParams.get('code_challenge'));
  await vi.waitFor(() => expect(next.mcp.list()[0].state).toBe('ready'));
  const file = join(dir.path, 'mcp-oauth.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readFile(file, 'utf8')).not.toContain('codeVerifier');
  await next.mcp.close();
  const { mcp } = await pilot(dir.path);
  const call = (conversationId: number) => mcp.extensions()[0].tools![0].execute({}, { conversationId } as never, {} as never);
  server.valid = '';
  await Promise.all([call(1), call(2)]);
  expect(server.grants.map(g => g.get('refresh_token'))).toEqual([null, 'private-refresh-1']);
  server.valid = '';
  server.refused = true;
  await expect(call(1)).rejects.toThrow(/sign in to this server in Settings/);
  expect(mcp.list()[0].state).toBe('signin');
  expect(JSON.stringify([mcp.list(), warn.mock.calls])).not.toContain('private-');
  await mcp.change('docs');
  expect(await readFile(file, 'utf8')).toBe('{}');
});

it('supports pre-registered clients on localhost and never follows a challenge to another host', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-oauth-'));
  const server = issuer(false);
  const host = await pilot(dir.path, 'http://localhost:1969');
  await add(host);
  const start = (data?: unknown) => host.post(path + '/sign-in', data);
  expect(await (await start()).json()).toEqual({ clientRequired: true, redirectUrl: host.root + '/mcp/callback' });
  const client = { clientId: 'mine', clientSecret: 'private-client' };
  const response = await start(client);
  const url = new URL((await response.json()).url);
  expect(url.searchParams.get('client_id')).toBe('mine');
  expect(url.href).not.toContain(client.clientSecret);
  expect((await host.callback(url.searchParams.get('state')!, cookie(response))).status).toBe(303);
  await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('ready'));
  await host.mcp.change('docs');
  server.challenge = 'http://127.0.0.1:4444/metadata';
  await add(host);
  expect((await start(client)).status).toBe(400);
  expect(server.requests.every(url => url.startsWith(remote + '/'))).toBe(true);
});
