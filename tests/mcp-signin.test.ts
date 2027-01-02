import { hash } from 'node:crypto';
import { mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../packages/server/src/app.ts';
import { loadMcpExtensions, type McpAddonFor } from '../packages/server/src/mcp.ts';

const cleanup: (() => Promise<void>)[] = [];
function controlTime() {
  vi.useFakeTimers({ fakeNodeBuiltins: true, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  cleanup.push(async () => { vi.useRealTimers(); });
}

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllEnvs();
});

const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0];
const remote = 'https://tools.example';
const path = '/mcp/servers/docs';
const publicOrigin = 'https://pilot.example';

async function fixtureDir(kind: 'oauth' | 'forum') {
  const dir = await mkdtempDisposable(join(tmpdir(), `pilot-${kind}-`));
  cleanup.push(dir.remove); // Close the managers and finish queued tool-list writes first.
  return dir;
}

async function pilot(dir: string, origin = publicOrigin, addonFor?: McpAddonFor) {
  const mcp = await loadMcpExtensions(dir, [], [], undefined, true, undefined, addonFor);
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
  return { mcp, root, login,
    remove: (name: string) => app.request(root + '/mcp/servers/' + name, { method: 'DELETE', headers: { Origin: origin, Cookie: session } }),
    post: (path: string, data?: unknown, id = session) => post(path, data, id),
    callback: (state: string, cookie: string, query = 'code=the-code', navigate = false) =>
      app.request(root + '/mcp/callback?state=' + state + '&' + query, { headers: { Cookie: cookie, ...navigate && { 'Sec-Fetch-Mode': 'navigate' } } }) };
}

function issuer(register = true, revocation_endpoint?: string) {
  const metadata = {
    issuer: remote, authorization_endpoint: remote + '/authorize', token_endpoint: remote + '/token', revocation_endpoint,
    response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
    ...(register && { registration_endpoint: remote + '/register' })
  };
  const grants: URLSearchParams[] = [];
  const revocations: { headers: Headers; body: URLSearchParams }[] = [];
  const requests: string[] = [];
  const server = { metadata, grants, requests, revocations, valid: '', refused: false, down: false, tokenType: 'Bearer', challenge: remote + '/resource', echoed: '',
    refreshToken: '', blocked: undefined as RegExp | undefined, onRevoke: undefined as (() => Promise<Response>) | undefined };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push(url);
    const headers = new Headers(init?.headers);
    if (server.blocked?.test(url)) return new Response('<title>Forbidden</title>', { status: 403, headers: { 'Content-Type': 'text/html' } });
    if (url === remote + '/resource' || url.startsWith(remote + '/.well-known/oauth-protected-resource')) return server.challenge
      ? Response.json({ resource: remote + '/mcp', authorization_servers: [metadata.issuer], scopes_supported: ['read', 'write'] })
      : new Response(null, { status: 404 });
    const issuer = new URL(metadata.issuer);
    if (['oauth-authorization-server', 'openid-configuration'].some(name =>
      url === issuer.origin + '/.well-known/' + name + issuer.pathname.replace(/\/$/, ''))) return Response.json(metadata);
    if (url === remote + '/register') return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'registered', client_secret: 'private-client' });
    if (url === remote + '/revoke') {
      revocations.push({ headers, body: new URLSearchParams(String(init?.body)) });
      if (server.onRevoke) return server.onRevoke();
      return server.down ? Response.redirect('https://other.example/revoke', 307) : new Response(null);
    }
    if (url === remote + '/token') {
      if (server.down) return new Response(null, { status: 503 });
      const params = new URLSearchParams(String(init?.body));
      grants.push(params);
      if (server.refused) return Response.json({ error: 'invalid_grant', error_description: 'private-refresh' }, { status: 400 });
      server.valid = 'private-access-' + grants.length;
      return Response.json({ access_token: server.valid, refresh_token: server.refreshToken || 'private-refresh-' + grants.length, token_type: server.tokenType, expires_in: 3600 });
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
  expect((await host.post('/mcp/servers', { name: 'docs', entry: { url: remote + '/mcp', headers: { 'X-Version': '1' } } })).status).toBe(201);
  await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('signin'));
}

it('binds the callback to its browser across restart, rotates once across chats and explains a refused renewal', async () => {
  const dir = await fixtureDir('oauth');
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const server = issuer();
  const first = await pilot(dir.path);
  await add(first);
  expect(first.mcp.issues()).toEqual([]);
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
  vi.stubEnv('PILOT_MCP_VERSION', '1');
  await next.mcp.change('docs', { entry: { url: remote + '/mcp', headers: { 'X-Version': '${PILOT_MCP_VERSION}' } } });
  await next.mcp.close();
  const disabled = await loadMcpExtensions(dir.path, [], [], undefined, false);
  await disabled.close();
  vi.stubEnv('PILOT_MCP_VERSION', undefined);
  const incomplete = await loadMcpExtensions(dir.path, []);
  await incomplete.start();
  expect(incomplete.list()[0].state).toBe('failed');
  await incomplete.close();
  expect(await readFile(file, 'utf8')).toContain(server.valid);
  vi.stubEnv('PILOT_MCP_VERSION', '1');
  const last = await pilot(dir.path);
  const { mcp } = last;
  // Nobody asked for more access since, so a new sign-in does not ask the owner for it either.
  expect(new URL((await (await last.post(path + '/sign-in')).json()).url).searchParams.get('scope')).toBe('read');
  const call = (conversationId: number) => mcp.extensions()[0].tools![0].execute({}, { conversationId } as never, {} as never);
  server.valid = '';
  await Promise.all([call(1), call(2)]);
  expect(server.grants.map(g => g.get('refresh_token'))).toEqual([null, 'private-refresh-1']);
  server.valid = '';
  server.down = true;
  await expect(call(1)).rejects.toThrow(/server unavailable/);
  expect(mcp.list()[0].state).toBe('down');
  server.down = false;
  await call(1);
  expect(mcp.list()[0].state).toBe('ready');
  server.echoed = server.valid;
  await expect(call(1)).rejects.toThrow(/returned a private credential/);
  server.valid = '';
  server.refused = true;
  await expect(call(1)).rejects.toThrow(/sign in to this server in Settings/);
  expect(mcp.list()[0].state).toBe('signin');
  expect(mcp.issues()).toEqual([{ name: 'docs', reason: 'failed', signIn: true }]);
  expect(JSON.stringify([mcp.list(), warn.mock.calls])).not.toContain('private-');
  await mcp.change('docs');
  expect(await readFile(file, 'utf8')).toBe('{}');
});

it('revokes both credentials only at the sign-in host and reports unconfirmed removal', async () => {
  const dir = await fixtureDir('oauth');
  const server = issuer(true, remote + '/revoke');
  let host = await pilot(dir.path);
  for (const mode of ['accepted', 'interrupted', 'redirect', 'foreign']) {
    if (mode === 'foreign') server.metadata.revocation_endpoint = 'https://other.example/revoke';
    await add(host);
    const start = await host.post(path + '/sign-in');
    const state = new URL((await start.json()).url).searchParams.get('state')!;
    await host.callback(state, cookie(start));
    await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('ready'));
    server.down = mode === 'redirect';
    if (mode === 'interrupted') {
      await host.mcp.close();
      await writeFile(join(dir.path, 'mcp.json'), '{"mcpServers":{}}');
      host = await pilot(dir.path);
      await vi.waitFor(() => expect(server.revocations).toHaveLength(2));
    } else {
      const result = await host.remove('docs');
      expect(result.status).toBe(mode === 'accepted' ? 200 : 502);
      if (mode !== 'accepted') expect(await result.text()).toContain('did not confirm that the earlier access has ended');
    }
    expect(host.mcp.list()).toEqual([]);
    expect(await readFile(join(dir.path, 'mcp-oauth.json'), 'utf8')).toBe('{}');
    const revoked = server.revocations.splice(0);
    expect(revoked.map(r => r.body.get('token')).sort()).toEqual(mode === 'foreign' ? [] :
      [server.valid, 'private-refresh-' + server.grants.length]);
    for (const { headers } of revoked) expect(headers.get('Authorization')).toBe('Basic ' + Buffer.from('registered:private-client').toString('base64'));
    expect(server.requests.every(url => url.startsWith(remote + '/'))).toBe(true);
    server.valid = '';
    server.down = false;
  }
});

it('revokes an independent grant in the background only after saving its replacement', async () => {
  const dir = await fixtureDir('oauth');
  const server = issuer(true, remote + '/revoke');
  const host = await pilot(dir.path);
  await add(host);
  const signIn = async (clientId?: string) => {
    const start = await host.post(path + '/sign-in', { clientId });
    const state = new URL((await start.json()).url).searchParams.get('state')!;
    expect((await host.callback(state, cookie(start))).status).toBe(303);
    await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('ready'));
  };
  await signIn();
  await signIn('registered'); // Different tokens may still belong to the same client grant.
  server.refreshToken = 'private-refresh-2';
  await signIn('second');
  expect(server.revocations).toEqual([]);
  server.refreshToken = '';
  const reply = Promise.withResolvers<Response>();
  const saved: Promise<string>[] = [];
  server.onRevoke = () => {
    saved.push(readFile(join(dir.path, 'mcp-oauth.json'), 'utf8'));
    return reply.promise;
  };
  try {
    await signIn('third');
    expect(server.revocations.map(r => r.body.get('token')).sort()).toEqual(['private-access-3', 'private-refresh-2']);
    for (const { body } of server.revocations) expect(body.get('client_id')).toBe('second');
    for (const file of await Promise.all(saved)) expect(file).toContain('private-refresh-4');
  } finally { reply.resolve(new Response(null, { status: 503 })); }
});

it('supports pre-registered clients on localhost and never follows a challenge to another host', async () => {
  const dir = await fixtureDir('oauth');
  const server = issuer(false);
  const host = await pilot(dir.path, 'http://localhost:1969');
  await add(host);
  const start = (data?: unknown) => host.post(path + '/sign-in', data);
  const approve = async (response: Response) =>
    (await host.callback(new URL((await response.json()).url).searchParams.get('state')!, cookie(response))).status;
  expect(await (await start()).json()).toEqual({ clientRequired: true, redirectUrl: host.root + '/mcp/callback' });
  const client = { clientId: 'mine', clientSecret: 'private-client' };
  server.refused = true;
  expect(await approve(await start(client))).toBe(303);
  expect(host.mcp.list()[0]).toMatchObject({ state: 'signin', message: expect.stringContaining('Sign-in failed') });
  server.refused = false;
  const response = await start(client);
  const url = new URL((await response.json()).url);
  expect(url.searchParams.get('client_id')).toBe('mine');
  expect(url.href).not.toContain(client.clientSecret);
  expect((await host.callback(url.searchParams.get('state')!, cookie(response))).status).toBe(303);
  await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('ready'));
  // A refresh must not silently change bearer authentication to another token scheme.
  server.tokenType = 'DPoP';
  server.valid = '';
  await expect(host.mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, {} as never)).rejects.toThrow(/sign in/);
  await host.mcp.change('docs');
  // An older server without a resource document is its own authorization server.
  server.challenge = '';
  await add(host);
  expect((await start(client)).status).toBe(200);
  // A firewall can answer an address it does not know with a page. The next address may still have the details.
  server.blocked = /oauth-authorization-server/;
  expect((await start(client)).status).toBe(200);
  server.blocked = /well-known/;
  expect((await (await start(client)).json()).error).toMatch(/browser check/);
  server.blocked = undefined;
  await host.mcp.change('docs');
  server.challenge = 'http://127.0.0.1:4444/metadata';
  await add(host);
  expect((await start(client)).status).toBe(400);
  await host.mcp.change('docs');
  server.challenge = remote + '/resource';
  server.metadata.token_endpoint = 'https://other.example/token';
  await add(host);
  expect((await start(client)).status).toBe(400);
  const authorizationServer = 'https://login.example';
  server.metadata.issuer = 'http://login.example';
  expect(await (await start()).json()).not.toHaveProperty('authorizationServer');
  server.metadata.issuer = authorizationServer + '/tenant';
  server.metadata.authorization_endpoint = authorizationServer + '/authorize';
  server.metadata.token_endpoint = authorizationServer + '/token';
  expect(await (await start(client)).json()).not.toHaveProperty('authorizationServer');
  const prompt = await start();
  expect(prompt.status).toBe(400);
  expect(await prompt.json()).toEqual({ authorizationServer, error: expect.stringContaining(authorizationServer) });
  expect(server.requests.every(url => url.startsWith(remote + '/'))).toBe(true);
  expect(await (await start({ authorizationServer })).json()).toEqual({ clientRequired: true, redirectUrl: host.root + '/mcp/callback' });
});

const site = 'https://forum.example/community';

// The forum is mounted below /community. Both well-known documents live there, too.
const reads = ['mcp:profile:read', 'mcp:content:read', 'mcp:groups:read', 'discourse-calendar:read', 'discourse-doc-categories:read_index'];
const writes = ['mcp:content:write', 'discourse-reactions:write', 'discourse-solved:write', 'discourse-topic-voting:write'];

const longPost = JSON.stringify({ id: 42, raw: 'x'.repeat(50_000) });
function nativeForum() {
  const resource = site + '/mcp', oauth = site + '/oauth2/mcp/';
  const metadata = site + '/.well-known/oauth-protected-resource/mcp';
  const scopes = [...reads, ...writes, 'mcp:private-messages:read', 'mcp:users:write'].sort();
  const server = {
    busy: false, grants: [] as URLSearchParams[], registrations: [] as Record<string, string>[],
    revoked: [] as string[], granted: '', holdGrant: undefined as Promise<void> | undefined,
    challenge: '', valid: '', requests: [] as string[], methods: [] as string[],
    tools: ['discourse_read_topic'], rate: [] as (number | string)[], ttl: 300000, off: false, toolError: false, denied: false, parts: 1
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    server.requests.push(url);
    if (url === metadata) return Response.json({ resource, authorization_servers: [site],
      scopes_supported: scopes, bearer_methods_supported: ['header'] });
    if (url.startsWith(new URL(site).origin + '/.well-known/')) return new Response(null, { status: 404 });
    if (url === site + '/.well-known/oauth-authorization-server' || url === site + '/.well-known/openid-configuration') return Response.json({
      issuer: site, authorization_endpoint: oauth + 'authorize', token_endpoint: oauth + 'token', revocation_endpoint: oauth + 'revoke',
      registration_endpoint: oauth + 'register', response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: scopes
    });
    const bad = (error: string) => Response.json({ error }, { status: 400 });
    if (url === oauth + 'register') {
      if (init?.method !== 'POST' || headers.get('content-type') !== 'application/json') return bad('invalid_client_metadata');
      const body = JSON.parse(String(init.body));
      server.registrations.push(body);
      if (body.client_secret || body.token_endpoint_auth_method !== 'none' || !body.grant_types.includes('authorization_code')) return bad('invalid_client_metadata');
      return Response.json({ client_id: 'mcp-dcr-client', token_endpoint_auth_method: 'none', redirect_uris: body.redirect_uris }, { status: 201 });
    }
    if (url.startsWith(oauth)) {
      if (init?.method !== 'POST' || headers.get('content-type') !== 'application/x-www-form-urlencoded') return bad('invalid_request');
      const params = new URLSearchParams(String(init.body));
      if (url === oauth + 'revoke') {
        server.revoked.push(params.get('token')!);
        return new Response(null);
      }
      if (url !== oauth + 'token' || params.get('resource') !== resource || !params.get('client_id')) return bad('invalid_grant');
      if (server.busy && params.has('refresh_token')) return new Response(null, { status: 429, headers: { 'Retry-After': '40' } });
      if (params.get('grant_type') === 'refresh_token' && params.get('refresh_token') !== 'private-refresh-' + server.grants.length) return bad('invalid_grant');
      server.grants.push(params);
      await server.holdGrant;
      server.valid = 'private-access-' + server.grants.length;
      return Response.json({ access_token: server.valid, refresh_token: 'private-refresh-' + server.grants.length,
        token_type: 'Bearer', expires_in: 3600, scope: server.granted });
    }
    if (url !== resource) throw new Error('Unexpected request');
    if (init?.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const { id, method, params } = JSON.parse(String(init.body));
    server.methods.push(method);
    const failure = (status: number, code: number, message: string, headers?: HeadersInit) =>
      Response.json({ jsonrpc: '2.0', id: status === 401 || status === 429 ? null : id, error: { code, message } }, { status, headers });
    if (headers.get('content-type') !== 'application/json' || !['application/json', 'text/event-stream'].every(t => headers.get('accept')?.includes(t))) {
      return failure(406, -32600, 'Accept must include application/json and text/event-stream');
    }
    if (server.off) return Response.json({ error_type: 'not_found' }, { status: 404 });
    const challenge = 'Bearer resource_metadata="' + metadata + '"';
    if (!server.valid || headers.get('authorization') !== 'Bearer ' + server.valid) {
      return failure(401, -32001, 'Authorization required', { 'www-authenticate': challenge + (headers.has('authorization') ? ', error="invalid_token"' : '') });
    }
    if (method === 'tools/call' && server.denied) return failure(403, -32001, 'Not authorized');
    if (method === 'tools/call' && server.challenge) return failure(403, -32001, 'Insufficient scope', {
      'www-authenticate': challenge + ', scope="' + server.challenge + '", error="insufficient_scope"'
    });
    const version = '2026-07-28', legacy = '2025-11-25';
    const capabilities = { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false } };
    const serverInfo = { name: 'discourse', version: '2026' };
    if (method === 'initialize') {
      if (!params.protocolVersion) return failure(400, -32602, 'Missing protocol version');
      return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: legacy, capabilities, serverInfo } });
    }
    const dated = headers.get('mcp-protocol-version') !== legacy;
    if (dated && (headers.get('mcp-protocol-version') !== version || headers.get('mcp-method') !== method ||
      params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== version || !params._meta['io.modelcontextprotocol/clientCapabilities'] ||
      method === 'tools/call' && headers.get('mcp-name') !== params.name ||
      method === 'resources/read' && headers.get('mcp-name') !== params.uri)) return failure(400, -32020, 'HTTP headers do not match request body');
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/call' && server.rate.length) {
      return failure(429, -32000, 'Rate limit exceeded', { 'Retry-After': String(server.rate.shift()) });
    }
    if (method === 'tools/call' && !server.tools.includes(params.name)) return failure(400, -32602, 'Unknown tool');
    const from = params?.cursor ? Number(Buffer.from(params.cursor, 'base64url').toString()) : 0;
    const result = method === 'server/discover' ? { supportedVersions: [version, legacy], capabilities }
      : method === 'resources/list' ? { resources: [] }
      : method === 'resources/templates/list' ? { resourceTemplates: ['topic', 'post'].map(kind => ({
        uriTemplate: `discourse://${kind}/{${kind}_id}`, name: 'discourse.' + kind, title: 'Discourse ' + kind,
        description: 'A ' + kind + ' visible to the authenticated user.'
      })) }
      : method === 'resources/read' ? { contents: [{ uri: params.uri, mimeType: 'application/json', text: longPost }] }
      : method === 'tools/list' ? {
        tools: server.tools.slice(from, from + 50).map(name => ({ name, inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: !name.startsWith('discourse_create_') } })),
        ...from + 50 < server.tools.length && { nextCursor: Buffer.from(String(from + 50)).toString('base64url') }
      } : server.toolError ? { content: [{ type: 'text', text: 'The operation parameters are invalid' }], isError: true }
      : { content: Array(server.parts).fill({ type: 'text', text: 'Topic' }) };
    return Response.json({ jsonrpc: '2.0', id, result: { ...result, resultType: 'complete',
      ...method !== 'tools/call' && { ttlMs: server.ttl, cacheScope: 'private' }, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } } });
  });
  cleanup.push(async () => { fetch.mockRestore(); });
  return server;
}

it('asks only for the rights in scope across registration, refusal, restart, renewal and a request for more', async () => {
  const dir = await fixtureDir('forum');
  const server = nativeForum();
  const host = await pilot(dir.path);
  const servers = '/mcp/servers', one = servers + '/forum', auth = '&iss=' + encodeURIComponent(site);
  const wanted = [...reads, ...writes, 'mcp:not-here:read'].join(' ');
  for (const entry of [{ scope: 'a"b' }, { scope: '' }, { scope: 'read', headers: { Authorization: 'Bearer key' } }]) {
    expect((await host.post(servers, { name: 'forum', entry: { url: site + '/mcp', ...entry } })).status).toBe(400);
  }
  expect((await host.post(servers, { name: 'forum', entry: { url: site + '/mcp', scope: wanted, approval: 'never', offline: true } })).status).toBe(201);
  const state = (current = host) => current.mcp.list()[0];
  await vi.waitFor(() => expect(state().state).toBe('signin'));
  async function signIn(scopes: string[], current = host) {
    const response = await current.post(one + '/sign-in'), params = new URL((await response.json()).url).searchParams;
    expect(params.get('scope')!.split(' ')).toEqual(scopes);
    return { params, cookie: cookie(response), finish: (query = 'code=abc') => current.callback(params.get('state')!, cookie(response), query + auth) };
  }
  const declined = await signIn([...reads, ...writes]);
  expect(server.registrations.at(-1)!.scope).toBe(declined.params.get('scope'));
  await declined.finish('error=access_denied');
  expect(state()).toMatchObject({ state: 'signin', message: expect.stringContaining('declined') });
  server.granted = 'mcp:profile:read mcp:users:write';
  await (await signIn([...reads, ...writes])).finish();
  expect(state()).toMatchObject({ state: 'signin', message: expect.stringContaining('other rights') });
  expect(server.revoked.splice(0).sort()).toEqual(['private-access-1', 'private-refresh-1']);

  // A sign-in that ends while the owner chooses other rights belongs to nobody. Pilot asks before changes again.
  const late = await signIn([...reads, ...writes]), release = Promise.withResolvers<void>();
  server.holdGrant = release.promise;
  server.granted = 'mcp:profile:read';
  const callback = late.finish();
  await vi.waitFor(() => expect(server.grants).toHaveLength(2));
  await host.mcp.change('forum', { connect: { url: site + '/mcp', scope: reads.join(' ') } });
  release.resolve();
  expect((await callback).status).toBe(400);
  expect(server.revoked.splice(0).sort()).toEqual(['private-access-2', 'private-refresh-2']);
  expect(state()).toMatchObject({ scope: reads.join(' '), offline: true });
  expect(state().approval).toBeUndefined();
  await vi.waitFor(() => expect(state().state).toBe('signin'));
  const read = await signIn(reads);
  await host.mcp.close();

  const next = await pilot(dir.path);
  server.granted = 'mcp:profile:read mcp:content:read';
  await next.callback(read.params.get('state')!, read.cookie, 'code=abc' + auth);
  await vi.waitFor(() => expect(state(next).state).toBe('ready'));
  expect(state(next).message).toContain('2 of the 5 rights');
  const call = (conversationId: number) => next.mcp.extensions()[0].tools![0].execute({}, { conversationId } as never, {} as never);
  const grants = server.grants.length;
  server.valid = '';
  server.busy = true;
  await expect(call(1)).rejects.toThrow(/40 seconds/);
  const before = server.requests.length;
  await expect(call(2)).rejects.toThrow(/(39|40) seconds/);
  expect(server.requests.slice(before).filter(url => url.endsWith('/token'))).toEqual([]);
  // The service can ask for days. The owner's own Read again tries at once.
  server.busy = false;
  await next.mcp.refresh('forum').done;
  await Promise.all([call(1), call(2)]);
  expect(server.grants.slice(grants).map(p => [p.get('refresh_token'), p.get('scope')])).toEqual([['private-refresh-' + grants, null]]);
  server.denied = true;
  await expect(call(1)).rejects.toThrow(/refused this/);
  server.denied = false;
  server.challenge = 'mcp:moderation:write mcp:private-messages:read';
  await expect(call(1)).rejects.toThrow(/not given the right/);
  expect(state(next).state).toBe('ready');
  await signIn(reads, next);
  expect((await next.remove('forum')).status).toBe(200);
  expect(server.revoked.sort()).toEqual([server.valid, 'private-refresh-' + server.grants.length]);
  expect(server.requests.every(url => url.startsWith(new URL(site).origin + '/'))).toBe(true);
});

it('pages the catalog of a forum with its add-on, reads its templates, honors its lifetime and retries only short rate limits on reads', async () => {
  const dir = await fixtureDir('forum');
  const server = nativeForum();
  const basics = ['discourse_search', 'discourse_read_topic', 'discourse_topic_list', 'discourse_create_post', 'discourse_create_topic'];
  server.tools = [...Array.from({ length: 60 }, (_, i) => 'other_' + i), 'other-0', 'other.0', 'resources', ...basics];
  const { default: discourse } = await import(new URL('../addons/discourse/server.mjs', import.meta.url).href);
  const host = await pilot(dir.path, publicOrigin, discourse.mcp);
  await host.post('/mcp/servers', { name: 'discourse', entry: { url: site + '/mcp', scope: [...reads, ...writes].join(' '), protocol: '2026-07-28' } });
  await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('signin'));
  server.methods = [];
  const start = await host.post('/mcp/servers/discourse/sign-in');
  const params = new URL((await start.json()).url).searchParams;
  server.granted = params.get('scope')!;
  await host.callback(params.get('state')!, cookie(start), 'code=abc&iss=' + site);
  await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('ready'));
  expect(server.methods).toEqual(['server/discover', 'tools/list', 'tools/list']);
  const { tools = [], sections = [] } = host.mcp.extensions()[0];
  const prompt = (await Promise.all(sections.map(s => s.render({} as never, {} as never)))).join(' ');
  expect(prompt).toContain(site + '/t/{topic_id}');
  expect(prompt).toContain(site + '/p/{post_id}');
  expect(tools.find(t => t.name.endsWith('__discourse_create_post'))).toMatchObject({
    callers: ['model'], replay: 'unsafe', approval: { serverUrl: site + '/mcp', onlyOnChange: false }
  });
  expect(tools.filter(t => !t.deferred).map(t => t.name)).toEqual(basics.map(n => 'mcp__discourse__' + n));
  const resources = tools.at(-1)!;
  expect(tools.slice(0, -1).map(t => t.name)).toContain('mcp__discourse__resources');
  expect(resources).toMatchObject({ callers: ['model'], approval: { onlyOnChange: true } });
  const names = host.mcp.list()[0].tools.map(tool => tool.name);
  expect(new Set(names).size).toBe(names.length);
  expect(tools.map(t => t.name).filter(n => /__other.0/.test(n))).toEqual(['mcp__discourse__other_0', 'mcp__discourse__other-0',
    expect.stringMatching(/^mcp__discourse__other_0_[a-f0-9]{8}$/)]);
  const read = (uri?: string) => resources.execute(uri ? { uri } : {}, { conversationId: 1 } as never, {} as never);
  const list = JSON.stringify((await read()).output);
  for (const kind of ['topic', 'post']) {
    expect(list).toContain(`discourse://${kind}/{${kind}_id}`);
    await expect(read('discourse://' + kind + '/42')).resolves.toMatchObject({ isError: false, output: [{ text: longPost }] });
  }
  const call = (name = 'discourse_read_topic') =>
    tools.find(t => t.name === 'mcp__discourse__' + name)!.execute({ topic_id: 42 }, { conversationId: 1 } as never, {} as never);
  const calls = () => server.methods.filter(m => m === 'tools/call').length;
  controlTime();
  const retryRead = async () => {
    const result = call();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ output: [{ text: 'Topic' }] });
  };
  server.rate = [1];
  await retryRead();
  expect(calls()).toBe(2);
  server.rate = [1];
  await expect(call('discourse_create_post')).rejects.toThrow(/too many requests/i);
  expect(calls()).toBe(3);
  await vi.advanceTimersByTimeAsync(1000);
  // The longer wait also applies to the short retry of a sibling.
  server.rate = [1, 40];
  const waiting = Promise.allSettled([call(), call()]);
  await vi.advanceTimersByTimeAsync(1000);
  const limits = await waiting;
  expect(limits.map(r => r.status)).toEqual(['rejected', 'rejected']);
  expect(limits[1]).toMatchObject({ reason: { message: expect.stringContaining('40 seconds') } });
  await expect(call()).rejects.toThrow(/too many requests/i);
  expect(calls()).toBe(5);
  // Reading the tools again shows that the service answers, so the owner need not wait.
  await host.mcp.refresh('discourse').done;
  expect(host.mcp.list()[0].state).toBe('ready');
  server.toolError = true;
  await expect(call()).resolves.toMatchObject({ isError: true, output: [{ text: 'The operation parameters are invalid' }] });
  expect(server.methods.filter(m => m === 'tools/list')).toHaveLength(6);
  server.toolError = false;
  server.tools.splice(server.tools.indexOf('discourse_search'), 1);
  vi.setSystemTime(Date.now() + server.ttl);
  await expect(call('discourse_search')).rejects.toThrow(/permissions changed/);
  expect(calls()).toBe(6);
  expect(host.mcp.list()[0].tools.some(t => t.name === 'discourse_search')).toBe(false);
  expect(host.mcp.list()[0].state).toBe('ready');
  server.tools.splice(server.tools.indexOf('discourse_create_post'), 1);
  await expect(call('discourse_create_post')).rejects.toThrow(/no longer on the server/);
  await vi.waitFor(() => expect(host.mcp.list()[0].tools.some(t => t.name === 'discourse_create_post')).toBe(false));
  server.rate = [new Date(Date.now() + 1000).toUTCString()];
  await retryRead();
  expect(calls()).toBe(9);
  // Three requests sent with the old token share a single renewal and retry separately.
  const grants = server.grants.length;
  server.valid = '';
  await Promise.all([call(), call(), call()]);
  expect(server.grants).toHaveLength(grants + 1);
  expect(calls()).toBe(15);
  server.parts = 5000; // Each would be a part of every later request.
  expect(await call()).toMatchObject({ output: [{ text: expect.stringContaining('truncated') }] });
  server.off = true;
  await expect(call()).rejects.toThrow(/HTTP 404/);
  expect(host.mcp.list()[0].state).toBe('failed');
  expect(server.requests.every(url => url.startsWith(new URL(site).origin + '/'))).toBe(true);
}, 10_000);
