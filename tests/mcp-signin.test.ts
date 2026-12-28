import { constants, hash, publicEncrypt } from 'node:crypto';
import { cp, mkdtempDisposable, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../packages/server/src/app.ts';
import { discourseProgram } from '../packages/server/src/mcp-discourse.ts';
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
  return { mcp, root, login,
    remove: (name: string) => app.request(root + '/mcp/servers/' + name, { method: 'DELETE', headers: { Origin: origin, Cookie: session } }),
    post: (path: string, data?: unknown, id = session) => post(path, data, id),
    callback: (state: string, cookie: string, query = 'code=the-code') =>
      app.request(root + '/mcp/callback?state=' + state + '&' + query, { headers: { Cookie: cookie } }) };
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
  const server = { metadata, grants, requests, revocations, valid: '', refused: false, down: false, tokenType: 'Bearer', challenge: remote + '/resource', echoed: '' };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push(url);
    const headers = new Headers(init?.headers);
    if (url === remote + '/resource' || url.startsWith(remote + '/.well-known/oauth-protected-resource')) return server.challenge
      ? Response.json({ resource: remote + '/mcp', authorization_servers: [metadata.issuer], scopes_supported: ['read', 'write'] })
      : new Response(null, { status: 404 });
    const issuer = new URL(metadata.issuer);
    if (url === issuer.origin + '/.well-known/oauth-authorization-server' + issuer.pathname.replace(/\/$/, '')) return Response.json(metadata);
    if (url === remote + '/register') return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'registered', client_secret: 'private-client' });
    if (url === remote + '/revoke') {
      revocations.push({ headers, body: new URLSearchParams(String(init?.body)) });
      return server.down ? Response.redirect('https://other.example/revoke', 307) : new Response(null);
    }
    if (url === remote + '/token') {
      if (server.down) return new Response(null, { status: 503 });
      const params = new URLSearchParams(String(init?.body));
      grants.push(params);
      if (server.refused) return Response.json({ error: 'invalid_grant', error_description: 'private-refresh' }, { status: 400 });
      server.valid = 'private-access-' + grants.length;
      return Response.json({ access_token: server.valid, refresh_token: 'private-refresh-' + grants.length, token_type: server.tokenType, expires_in: 3600 });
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
  expect(JSON.stringify([mcp.list(), warn.mock.calls])).not.toContain('private-');
  await mcp.change('docs');
  expect(await readFile(file, 'utf8')).toBe('{}');
});

it('revokes both credentials only at the sign-in host and reports unconfirmed removal', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-oauth-'));
  const server = issuer(true, remote + '/revoke');
  const host = await pilot(dir.path);
  for (const mode of ['accepted', 'redirect', 'foreign']) {
    if (mode === 'foreign') server.metadata.revocation_endpoint = 'https://other.example/revoke';
    await add(host);
    const start = await host.post(path + '/sign-in');
    const state = new URL((await start.json()).url).searchParams.get('state')!;
    await host.callback(state, cookie(start));
    await vi.waitFor(() => expect(host.mcp.list()[0].state).toBe('ready'));
    server.down = mode === 'redirect';
    const result = await host.remove('docs');
    expect(result.status).toBe(mode === 'accepted' ? 200 : 502);
    if (mode !== 'accepted') expect(await result.text()).toContain('did not confirm revocation');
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

it('supports pre-registered clients on localhost and never follows a challenge to another host', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-oauth-'));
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

const key = '0123456789abcdef'.repeat(2);
const site = 'https://forum.example/community';
const device = 'a'.repeat(64);
const payload = (params: Record<string, string>, legacy = false) => publicEncrypt({
  key: params.public_key, padding: legacy ? constants.RSA_PKCS1_PADDING : constants.RSA_PKCS1_OAEP_PADDING
}, Buffer.from(JSON.stringify({ nonce: params.nonce, key }))).toString('base64');

function forum() {
  const requests: string[] = [];
  const revoked: Headers[] = [];
  const state = {
    legacy: false, approved: false, busy: 0, redirect: false, badNonce: false, requests, revoked, lifetime: 600,
    params: {} as Record<string, string>, verification_uri: site + '/user-api-key/activate'
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (init?.redirect !== 'manual' || !url.startsWith(site + '/user-api-key/')) throw new Error();
    if (url.endsWith('/new')) return new Response(null, { headers: state.legacy ? {} : { 'auth-api-device-code': 'true' } });
    if (url.endsWith('/device.json')) {
      state.params = JSON.parse(String(init?.body));
      return Response.json({ device_code: device, user_code: 'ABCD-2345', verification_uri: state.verification_uri, expires_in: state.lifetime, interval: 1 });
    }
    if (url.endsWith('/device/poll.json')) {
      if (JSON.parse(String(init?.body)).device_code !== device) throw new Error();
      if (state.busy-- > 0) return new Response(null, { status: 429 });
      if (!state.approved) return Response.json({ status: 'authorization_pending' });
      return Response.json({ status: 'authorized', payload: payload(state.badNonce ? { ...state.params, nonce: 'wrong' } : state.params) });
    }
    if (url.endsWith('/revoke')) {
      revoked.push(new Headers(init?.headers));
      return state.redirect ? Response.redirect('https://other.example/revoke', 307) : Response.json({ success: 'OK' });
    }
    throw new Error();
  });
  cleanup.push(async () => { fetch.mockRestore(); });
  return state;
}

it('connects two forums by code and pasted answer, limits scopes, and revokes only the removed profile', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-forum-'));
  // Only this stand-in can be found. Its Node process receives the same fetch guard as the installed program.
  vi.stubEnv('PATH', dir.path);
  await writeFile(join(dir.path, 'npx'), `#!${process.execPath}
    process.chdir(${JSON.stringify(dir.path)});
    try { await fetch('data:text/plain,unexpected'); process.exit(2); }
    catch (error) { if (error.message !== 'Unexpected forum address') throw error; }
    await import(${JSON.stringify(new URL('./mcp-program.mjs', import.meta.url).href)});
  `, { mode: 0o700 });
  const server = forum();
  const host = await pilot(dir.path);
  const begin = (write: boolean, address = site) => host.post('/mcp/discourse', { site: address, write }).then(r => r.json());
  server.busy = 1;
  const start = await begin(false, 'forum.example/community/t/a-topic/12?u=sam');
  expect(start).toEqual({ name: 'discourse', code: 'ABCD-2345', url: server.verification_uri });
  expect(server.params).toMatchObject({ scopes: 'read', padding: 'oaep' });
  expect(host.mcp.list()[0].state).toBe('signin');
  expect((await host.post('/mcp/servers', { name: 'discourse', entry: { command: 'unused', enabled: false } })).status).toBe(409);
  server.approved = true;
  await vi.waitFor(() => expect(host.mcp.list()[0]).toMatchObject({ state: 'ready' }), 5000);
  server.legacy = true;
  const other = await begin(true);
  expect(other).toMatchObject({ name: 'discourse-2', paste: true });
  const params = Object.fromEntries(new URL(other.url).searchParams);
  expect(params.scopes).toBe('read,write');
  expect(params.client_id).not.toBe(server.params.client_id);
  const finish = () => host.post('/mcp/discourse/' + other.name, { payload: payload(params, true) });
  expect((await finish()).status).toBe(200);
  expect((await finish()).status).toBe(400);
  await vi.waitFor(() => expect(host.mcp.list()[1].state).toBe('ready'), 5000);
  const config = await readFile(join(dir.path, 'mcp.json'), 'utf8');
  expect(config + JSON.stringify(host.mcp.list())).not.toContain(key);
  const entries = JSON.parse(config).mcpServers;
  const args = entries.discourse.args;
  expect(args.slice(0, 5)).toEqual(['-y', '@discourse/mcp@0.4.1', '--site', site, '--profile']);
  expect(args).not.toContain('--allow_writes');
  expect(entries[other.name].args).toContain('--allow_writes');
  expect((await stat(args[5])).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(args[5], 'utf8'))).toEqual({
    auth_pairs: [{ site, user_api_key: key, user_api_client_id: server.params.client_id }]
  });
  await host.mcp.close();
  // A backup is restored to another folder. The keys there keep their guard and are revoked on removal.
  await using backup = await mkdtempDisposable(join(tmpdir(), 'pilot-forum-'));
  await cp(dir.path, backup.path, { recursive: true });
  await rm(args[5]);
  const restored = await pilot(backup.path);
  await vi.waitFor(() => expect(restored.mcp.list().map(m => m.state)).toEqual(['ready', 'ready']), 5000);
  const profile = (entry: { args: string[] }) => join(backup.path, basename(entry.args[5]));
  expect((await restored.remove(start.name)).status).toBe(200);
  await expect(stat(profile(entries.discourse))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(server.revoked[0].get('User-Api-Key')).toBe(key);
  expect(server.revoked[0].get('User-Api-Client-Id')).toBe(server.params.client_id);
  server.redirect = true;
  const failed = await restored.remove(other.name);
  expect(failed.status).toBe(502);
  expect(await failed.text()).toContain('Revoke Pilot');
  await expect(stat(profile(entries[other.name]))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(server.requests.every(url => url.startsWith(site + '/'))).toBe(true);
  expect(restored.mcp.list()).toEqual([]);
}, 15_000);

it('lets the forum program read an upload from an object store without the key, and nothing else from other hosts', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-forum-'));
  const file = 'mcp-discourse-' + crypto.randomUUID() + '.json';
  await writeFile(join(dir.path, file), JSON.stringify({ auth_pairs: [{ site, user_api_key: key }] }), { mode: 0o600 });
  const program = await discourseProgram(dir.path, { name: 'discourse', command: 'npx', args: ['-y', 'package', '--site', site, '--profile', file] });
  const store = 'https://store.example/image.png?signature=1';
  let location = store;
  using send = vi.spyOn(globalThis, 'fetch').mockImplementation(async input =>
    String(input).startsWith(site) ? new Response(null, { status: 302, headers: { location } }) : new Response('image'));
  const original = globalThis.fetch;
  try {
    await import(program!.env.NODE_OPTIONS.replace('--import=', ''));
    const get = (url: string, redirect?: RequestRedirect) => fetch(url, { headers: { 'User-Api-Key': key }, redirect });
    await expect(get(store, 'manual')).rejects.toThrow('Unexpected forum address');
    await get(site + '/uploads/short-url/a.png', 'manual');
    expect(await (await get(store, 'manual')).text()).toBe('image');
    expect(send.mock.lastCall![1]).toEqual({ signal: undefined, redirect: 'manual' });
    await expect(get(store, 'manual')).rejects.toThrow('Unexpected forum address');
    location = 'http://127.0.0.1:8091/';
    await get(site + '/uploads/short-url/b.png', 'manual');
    await expect(get(location, 'manual')).rejects.toThrow('Unexpected forum address');
    await get(site + '/posts.json');
    expect(send.mock.lastCall![1]).toMatchObject({ headers: { 'User-Api-Key': key }, redirect: 'error' });
  } finally { globalThis.fetch = original; }
});

it('refuses unsafe forum addresses, foreign approval links and a key with the wrong nonce', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-forum-'));
  vi.stubEnv('PATH', dir.path);
  const server = forum();
  const host = await pilot(dir.path);
  const begin = (site: string) => host.post('/mcp/discourse', { site, write: false });
  for (const address of ['http://example.com', 'https://a:b@example.com', 'a:b@example.com']) {
    expect((await begin(address)).status).toBe(400);
  }
  expect(server.requests).toHaveLength(0);
  server.verification_uri = 'https://other.example/activate';
  expect((await begin(site)).status).toBe(400);
  server.verification_uri = site + '/user-api-key/activate';
  server.approved = server.badNonce = true;
  expect((await begin(site)).status).toBe(200);
  await vi.waitFor(() => expect(host.mcp.list()[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('valid answer') }));
  expect(JSON.stringify(host.mcp.list())).not.toContain(key);
  await expect(stat(join(dir.path, 'mcp.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('shows an expired forum sign-in until dismissed and stops waiting on removal', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-forum-'));
  const server = forum();
  const host = await pilot(dir.path);
  server.lifetime = 2;
  const begin = () => host.post('/mcp/discourse', { site, write: false });
  expect((await begin()).status).toBe(200);
  await vi.waitFor(() => expect(host.mcp.list()[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('expired') }), 4000);
  expect((await host.remove('discourse')).status).toBe(200);
  expect((await begin()).status).toBe(200);
  expect((await host.remove('discourse')).status).toBe(200);
  expect(host.mcp.list()).toEqual([]);
}, 10_000);
