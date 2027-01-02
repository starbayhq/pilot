import { constants, hash, publicEncrypt } from 'node:crypto';
import { cp, mkdir, mkdtempDisposable, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../packages/server/src/app.ts';
import { discourseProgram } from '../packages/server/src/mcp-discourse.ts';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';
import { folders } from './mcp-fixture.ts';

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
      if (mode !== 'accepted') expect(await result.text()).toContain('did not confirm revocation');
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
    legacy: false, approved: false, busy: 0, redirect: false, moved: false, blocked: false, badNonce: false, requests, revoked, lifetime: 600,
    params: {} as Record<string, string>, verification_uri: site + '/user-api-key/activate'
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (state.moved) return Response.redirect('https://other.example/', 301);
    if (url === site + '/.well-known/oauth-protected-resource/mcp') return Response.json({ error_type: 'not_found' }, { status: 404 });
    if (init?.redirect !== 'manual' || !url.startsWith(site + '/user-api-key/')) throw new Error();
    if (url.endsWith('/new')) return new Response(null, { headers: state.legacy ? {} : { 'auth-api-device-code': 'true' } });
    if (url.endsWith('/device.json')) {
      state.params = JSON.parse(String(init?.body));
      return Response.json({ device_code: device, user_code: 'ABCD-2345', verification_uri: state.verification_uri, expires_in: state.lifetime, interval: 1 });
    }
    if (url.endsWith('/device/poll.json')) {
      if (JSON.parse(String(init?.body)).device_code !== device) throw new Error();
      if (state.blocked) return new Response('<title>Just a moment…</title>', { status: 403, headers: { 'Content-Type': 'text/html' } });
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
  const dir = await fixtureDir('forum');
  // Keep setpriv on PATH. The confined program gets its own profile and the same fetch guard as the installed program.
  const { data, work, cache } = await folders(dir.path);
  vi.stubEnv('CACHE_DIRECTORY', cache);
  vi.stubEnv('PATH', work + delimiter + process.env.PATH);
  await writeFile(join(work, 'npx'), `#!${process.execPath}
    import { readFileSync } from 'node:fs';
    const profile = process.argv[process.argv.indexOf('--profile') + 1];
    if (JSON.parse(readFileSync(profile, 'utf8')).auth_pairs[0].site !== ${JSON.stringify(site)}) process.exit(1);
    try { await fetch('data:text/plain,unexpected'); process.exit(2); }
    catch (error) { if (error.message !== 'Unexpected forum address') throw error; }
    await import('./program.mjs');
  `, { mode: 0o700 });
  const server = forum();
  const host = await pilot(data);
  const begin = (write: boolean, address = site) => host.post('/mcp/discourse', { site: address, write }).then(r => r.json());
  server.busy = 1;
  controlTime();
  const start = await begin(false, 'forum.example/community/t/a-topic/12?u=sam');
  expect(start).toEqual({ name: 'discourse', code: 'ABCD-2345', url: server.verification_uri, hint: expect.stringContaining(site + '/admin/config/mcp/settings') });
  expect(server.params).toMatchObject({ scopes: 'read', padding: 'oaep' });
  expect(host.mcp.list()[0]).toMatchObject({ state: 'signin', discourse: 'read' });
  expect((await host.post('/mcp/servers', { name: 'discourse', entry: { command: 'unused', enabled: false } })).status).toBe(409);
  server.approved = true;
  await vi.advanceTimersByTimeAsync(5000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(host.mcp.list()[0]).toMatchObject({ state: 'ready', connectedForum: site }), 5000);
  // Start again can reach Pilot after approval, before the browser knows about it.
  expect((await host.remove(start.name + '?pending=1')).status).toBe(409);
  expect(host.mcp.list()[0].state).toBe('ready');
  server.legacy = true;
  const lost = await begin(false);
  const other = await begin(true);
  expect(other.name).toBe(lost.name);
  expect(host.mcp.list()).toHaveLength(2);
  expect(other).toMatchObject({ name: 'discourse-2', paste: true });
  const params = Object.fromEntries(new URL(other.url).searchParams);
  expect(params.scopes).toBe('read,write');
  expect(params.client_id).not.toBe(server.params.client_id);
  const finish = () => host.post('/mcp/discourse/' + other.name, { payload: payload(params, true) });
  expect((await finish()).status).toBe(200);
  expect((await finish()).status).toBe(400);
  await vi.waitFor(() => expect(host.mcp.list()[1].state).toBe('ready'), 5000);
  const config = await readFile(join(data, 'mcp.json'), 'utf8');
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
  const backup = await fixtureDir('forum');
  await cp(data, backup.path, { recursive: true });
  await rm(args[5]);
  const restored = await pilot(backup.path);
  await vi.waitFor(() => expect(restored.mcp.list().map(m => m.state)).toEqual(['ready', 'ready']), 5000);
  expect(restored.mcp.list().map(m => m.discourse)).toEqual(['read', 'write']);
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
  // Pilot stopped after mcp.json was saved and before the key was revoked.
  server.redirect = false;
  const { command, args: moved } = entries[other.name];
  for (const kept of [{ command, args: moved.toReversed() }, { command, args: moved, env: { KEY: '${PILOT_TEST_MISSING}' } }]) {
    await writeFile(join(data, 'mcp.json'), JSON.stringify({ mcpServers: { [other.name]: { ...kept, enabled: false } } }));
    await (await pilot(data)).mcp.close();
    expect(await readdir(data)).toContain(basename(moved[5]));
  }
  // Settings hides a long name in an address like a key. Change access could not fill in such a forum again.
  await writeFile(join(data, 'mcp.json'), JSON.stringify({ mcpServers: { [other.name]: { command, enabled: false,
    args: moved.with(3, 'https://the-forum-of-all-our-customers.example') } } }));
  const long = await pilot(data);
  expect(long.mcp.list()[0]).not.toHaveProperty('connectedForum');
  await long.mcp.close();
  await writeFile(join(data, 'mcp.json'), '{"mcpServers":{}}');
  await mkdir(join(cache, 'mcp-home', 'discourse-2-0123456789ab'));
  await (await pilot(data)).mcp.close();
  expect(server.revoked).toHaveLength(3);
  expect((await readdir(data)).filter(file => file.startsWith('mcp-discourse'))).toEqual([]);
  expect(await readdir(join(cache, 'mcp-home'))).not.toContain('discourse-2-0123456789ab');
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
  const dir = await fixtureDir('forum');
  vi.stubEnv('PATH', dir.path);
  const server = forum();
  const host = await pilot(dir.path);
  const begin = (site: string) => host.post('/mcp/discourse', { site, write: false });
  for (const address of ['http://example.com', 'https://a:b@example.com', 'a:b@example.com']) {
    expect((await begin(address)).status).toBe(400);
  }
  expect(server.requests).toHaveLength(0);
  server.moved = true;
  expect((await (await begin(site)).json()).error).toMatch(/redirects Pilot to another host/);
  server.moved = false;
  server.verification_uri = 'https://other.example/activate';
  expect((await begin(site)).status).toBe(400);
  server.verification_uri = site + '/user-api-key/activate';
  // Waiting for an approval that cannot arrive would end ten minutes later without the reason.
  server.blocked = true;
  expect((await begin(site)).status).toBe(200);
  await vi.waitFor(() => expect(host.mcp.list()[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('browser check') }));
  server.blocked = false;
  server.approved = server.badNonce = true;
  expect((await begin(site)).status).toBe(200);
  await vi.waitFor(() => expect(host.mcp.list()[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('valid answer') }));
  expect(JSON.stringify(host.mcp.list())).not.toContain(key);
  await expect(stat(join(dir.path, 'mcp.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('shows an expired forum sign-in until dismissed and stops waiting on removal', async () => {
  const dir = await fixtureDir('forum');
  const server = forum();
  const host = await pilot(dir.path);
  server.lifetime = 2;
  controlTime();
  const begin = () => host.post('/mcp/discourse', { site, write: false });
  expect((await begin()).status).toBe(200);
  await vi.advanceTimersByTimeAsync(1999);
  expect(host.mcp.list()[0].state).not.toBe('failed');
  await vi.advanceTimersByTimeAsync(1);
  expect(host.mcp.list()[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('expired') });
  expect((await host.remove('discourse?pending=1')).status).toBe(200);
  expect((await begin()).status).toBe(200);
  expect((await host.remove('discourse')).status).toBe(200);
  expect(host.mcp.list()).toEqual([]);
}, 10_000);

// The forum is mounted below /community. Both well-known documents live there, too.
const privateReads = ['mcp:drafts:read', 'mcp:private-messages:read', 'chat:read'];
const privateWrites = ['mcp:drafts:write', 'mcp:private-messages:write', 'chat:write'];
const reads = ['mcp:profile:read', 'mcp:content:read', 'mcp:groups:read', 'discourse-calendar:read', 'discourse-doc-categories:read_index'];
const writes = ['mcp:content:write',
  'discourse-reactions:write', 'discourse-solved:write', 'discourse-topic-voting:write'];
const admin = ['mcp:profile:write', 'mcp:groups:write', 'mcp:reports:read', 'mcp:repository:read', 'discourse-doc-categories:write_index',
  ...['categories', 'data-explorer', 'moderation', 'site-settings', 'tag-groups', 'themes', 'users', 'webhooks']
    .flatMap(key => ['mcp:' + key + ':read', 'mcp:' + key + ':write'])];

const longPost = JSON.stringify({ id: 42, raw: 'x'.repeat(50_000) });
function nativeForum(address = site) {
  const site = address;
  const resource = site + '/mcp', oauth = site + '/oauth2/mcp/';
  const metadata = site + '/.well-known/oauth-protected-resource/mcp';
  const scopes = [...reads, ...writes, ...privateReads, ...privateWrites, ...admin, 'mcp:future:read', 'mcp:future:write'].sort();
  const server = {
    scopes, resource, issuer: site, register: true, busy: false, blocked: '', grants: [] as URLSearchParams[], registrations: [] as Record<string, string>[],
    revoked: [] as string[], granted: '', holdGrant: undefined as Promise<void> | undefined,
    challenge: '', valid: '', requests: [] as string[], methods: [] as string[],
    tools: ['discourse_read_topic'], rate: [] as (number | string)[], ttl: 300000, off: false, toolError: false, denied: false, parts: 1
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    server.requests.push(url);
    if (server.blocked && url.endsWith(server.blocked)) return new Response('<title>Just a moment…</title>', {
      status: server.blocked === 'register' ? 403 : 503, headers: { 'Content-Type': 'text/html; charset=UTF-8' }
    });
    if (url === metadata) return Response.json({ resource: server.resource, authorization_servers: [server.issuer],
      scopes_supported: server.scopes, bearer_methods_supported: ['header'] });
    if (url.startsWith(new URL(site).origin + '/.well-known/')) return new Response(null, { status: 404 });
    if (url === site + '/.well-known/oauth-authorization-server' || url === site + '/.well-known/openid-configuration') return Response.json({
      issuer: server.issuer, authorization_endpoint: oauth + 'authorize', token_endpoint: oauth + 'token', revocation_endpoint: oauth + 'revoke',
      ...server.register && { registration_endpoint: oauth + 'register' }, response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: server.scopes
    });
    const bad = (error: string) => Response.json({ error }, { status: 400 });
    if (url === oauth + 'register') {
      if (!server.register || init?.method !== 'POST' || headers.get('content-type') !== 'application/json') return bad('invalid_client_metadata');
      if (server.busy) return new Response(null, { status: 429 });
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

it('limits native forum permissions across registration, refusal, restart, renewal and a request for more access', async () => {
  const dir = await fixtureDir('forum');
  const server = nativeForum();
  const host = await pilot(dir.path);
  expect((await host.post('/mcp/discourse', { site, write: false, privateMessages: 'yes' })).status).toBe(400);
  const start = async (write: boolean, manage = false, privateMessages = false) => {
    const response = await host.post('/mcp/discourse', { site: 'forum.example/community/t/title/42', write, admin: manage, privateMessages });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toEqual({ name: expect.any(String), redirect: true, url: expect.stringContaining(site + '/oauth2/mcp/authorize?') });
    const params = new URL(data.url).searchParams;
    const allowed = [...reads, ...write ? writes : [], ...manage ? admin : [], ...privateMessages ? privateReads : [],
      ...write && privateMessages ? privateWrites : []].filter(s => server.scopes.includes(s));
    expect(host.mcp.list()[0].privateMessages).toBe(privateMessages);
    expect(params.get('scope')!.split(' ').sort()).toEqual(allowed.sort());
    expect(server.registrations.at(-1)!.scope).toBe(params.get('scope'));
    expect(Object.fromEntries(params)).toMatchObject({ redirect_uri: host.root + '/mcp/callback', resource: site + '/mcp',
      code_challenge_method: 'S256', client_id: 'mcp-dcr-client', response_type: 'code' });
    return { name: data.name, params, response };
  };
  const lost = await start(true, true);
  expect(host.mcp.list()[0]).toMatchObject({ name: 'discourse', state: 'signin', kind: 'web', target: site + '/mcp', discourse: 'admin' });
  const write = await start(true);
  expect(write.name).toBe(lost.name);
  const auth = '&iss=' + encodeURIComponent(site);
  expect((await host.callback(lost.params.get('state')!, cookie(lost.response), 'code=old' + auth)).status).toBe(400);
  await host.callback(write.params.get('state')!, cookie(write.response), 'error=access_denied' + auth);
  expect(host.mcp.list()[0]).toMatchObject({ state: 'signin', message: expect.stringContaining('declined') });
  server.scopes = server.scopes.filter(s => s !== 'chat:write');
  const full = await start(true, true, true);
  expect(full.name).toBe('discourse');
  await host.callback(full.params.get('state')!, cookie(full.response), 'code=abc&iss=https://other.example');
  expect(host.mcp.list()[0]).toMatchObject({ state: 'signin', message: expect.stringContaining('failed') });
  const personal = await start(false, false, true);
  const read = await start(false);
  expect((await host.callback(personal.params.get('state')!, cookie(personal.response), 'code=old' + auth)).status).toBe(400);
  expect(host.mcp.list()).toHaveLength(1);
  expect(server.grants).toHaveLength(0);
  await host.mcp.close();
  const next = await pilot(dir.path);
  const signIn = (name: string) => next.post('/mcp/servers/' + name + '/sign-in');
  server.granted = 'mcp:profile:read mcp:content:read';
  const result = await next.callback(read.params.get('state')!, cookie(read.response), 'code=abc' + auth);
  expect(result.headers.get('location')).toBe(publicOrigin + '/ai/?settings=mcp');
  expect(hash('sha256', server.grants[0].get('code_verifier')!, 'base64url')).toBe(read.params.get('code_challenge'));
  await vi.waitFor(() => expect(next.mcp.list()[0].state).toBe('ready'));
  expect(next.mcp.list()[0].message).toContain('2 of 5 requested permissions');
  // The forum has replaced the older tokens on approval. A renewal that Pilot refuses must not stay behind there.
  const renewal = await signIn(read.name);
  server.granted = 'mcp:profile:read mcp:users:write';
  await next.callback(new URL((await renewal.json()).url).searchParams.get('state')!, cookie(renewal), 'code=abc' + auth);
  expect(next.mcp.list()[0].message).toContain('different permissions');
  expect(server.revoked.splice(0).sort()).toEqual(['private-access-2', 'private-refresh-2']);
  server.grants.pop();
  server.granted = 'mcp:profile:read mcp:content:read';
  // Once the first connection is signed in, Connect deliberately makes another.
  const second = await (await next.post('/mcp/discourse', { site, write: true, privateMessages: true })).json();
  expect(second.name).toBe('discourse-2');
  expect(next.mcp.list().map(m => m.discourse)).toEqual(['read', 'write']);
  expect(next.mcp.list().map(m => m.connectedForum)).toEqual([site, undefined]);
  const restarted = new URL(second.url).searchParams;
  expect(restarted.get('scope')).toContain('mcp:content:write');
  expect(restarted.get('scope')).toContain('mcp:private-messages:write');
  expect(new URL((await (await signIn(second.name)).json()).url).searchParams.get('scope')).toBe(restarted.get('scope'));
  expect(restarted.get('scope')).not.toContain('chat:write');
  const call = (conversationId: number) => next.mcp.extensions()[0].tools![0].execute({}, { conversationId } as never, {} as never);
  server.valid = '';
  server.busy = true;
  await expect(call(1)).rejects.toThrow(/40 seconds/);
  server.busy = false;
  using _now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 40_000);
  await Promise.all([call(1), call(2)]);
  expect(server.grants.map(p => p.get('refresh_token'))).toEqual([null, 'private-refresh-1']);
  expect(server.grants[1].get('scope')).toBeNull();
  _now.mockReturnValue(Date.now() + 3_600_000);
  // An owner who stayed on the forum too long comes back without the ten-minute cookie.
  const expired = await next.callback(restarted.get('state')!, '', 'code=late' + auth, true);
  expect(expired.headers.get('location')).toBe(publicOrigin + '/ai/?settings=mcp');
  expect(next.mcp.list()[1]).toMatchObject({ state: 'signin', message: expect.stringContaining('expired') });
  server.valid = '';
  server.busy = true;
  const before = server.requests.length;
  await expect(call(1)).rejects.toThrow(/40 seconds/);
  server.busy = false;
  _now.mockReturnValue(Date.now() + 37_000);
  await expect(call(2)).rejects.toThrow(/3 seconds/);
  expect(server.requests.slice(before).filter(url => url.endsWith('/token'))).toHaveLength(1);
  // The service can ask for days. The owner's own Read again tries at once.
  await next.mcp.refresh(read.name).done;
  expect(next.mcp.list()[0].state).toBe('ready');
  await Promise.all([call(1), call(2)]);
  expect(server.grants.map(p => p.get('refresh_token'))).toEqual([null, 'private-refresh-1', 'private-refresh-2']);
  server.denied = true;
  await expect(call(1)).rejects.toThrow(/permission/i);
  server.denied = false;
  server.challenge = 'mcp:moderation:write mcp:private-messages:read';
  await expect(call(1)).rejects.toThrow(/permission.*Change access/);
  expect(new URL((await (await signIn(read.name)).json()).url).searchParams.get('scope')).toBe(read.params.get('scope'));
  expect(server.registrations).toHaveLength(7);
  expect((await next.remove(read.name)).status).toBe(200);
  expect(server.revoked.sort()).toEqual(['private-access-3', 'private-refresh-3']);
  expect(server.requests.every(url => url.startsWith(site + '/'))).toBe(true);
});

it('keeps native discovery on the exact forum and offers manual client registration there', async () => {
  const dir = await fixtureDir('forum');
  // The browser already removed the post route. Its forum can itself live under /p/42.
  const site = 'https://forum.example/community/p/42';
  const server = nativeForum(site);
  const host = await pilot(dir.path);
  const begin = () => host.post('/mcp/discourse', { site, write: false });
  server.resource = site;
  expect((await begin()).status).toBe(400);
  server.resource = site + '/mcp';
  server.issuer = 'https://other.example';
  const mismatch = await begin();
  expect(mismatch.status).toBe(400);
  expect((await mismatch.json()).error).toContain('address bar');
  server.issuer = site;
  server.scopes = ['mcp:content:read'];
  expect((await begin()).status).toBe(400);
  server.scopes = ['mcp:profile:read'];
  for (const path of ['oauth-protected-resource/mcp', 'oauth-authorization-server', 'register']) {
    server.blocked = path;
    // A forum that is being updated answers like this, too.
    expect((await (await begin()).json()).error).toMatch(/Try again later.*browser check/);
  }
  server.blocked = '';
  const blocked = await begin();
  const state = new URL((await blocked.json()).url).searchParams.get('state')!;
  server.blocked = 'token';
  await host.callback(state, cookie(blocked), 'code=abc&iss=' + site);
  expect(host.mcp.list()[0].message).toMatch(/browser check/);
  await host.remove('discourse');
  server.blocked = '';
  server.busy = true;
  expect((await begin()).status).toBe(429);
  expect(host.mcp.list()).toEqual([]);
  server.register = false;
  const result = await (await begin()).json();
  expect(result).toMatchObject({ name: 'discourse', clientRequired: true, redirectUrl: host.root + '/mcp/callback',
    hint: expect.stringContaining(site + '/admin/config/mcp/clients/new') });
  expect(host.mcp.list()[0]).toMatchObject({ state: 'signin', message: expect.stringContaining('Sign in') });
  const start = await host.post('/mcp/servers/discourse/sign-in', { clientId: 'mine' });
  const params = new URL((await start.json()).url).searchParams;
  expect(params.get('client_id')).toBe('mine');
  expect(params.get('scope')).toBe('mcp:profile:read');
  server.granted = 'mcp:profile:read mcp:users:write';
  await host.callback(params.get('state')!, cookie(start), 'code=abc&iss=' + site);
  expect(host.mcp.list()[0]).toMatchObject({ state: 'signin', message: expect.stringContaining('different permissions') });
  expect(server.revoked).toHaveLength(2);
  // A callback already exchanging its code when Connect replaces the attempt must revoke the late grant.
  const late = await host.post('/mcp/servers/discourse/sign-in', { clientId: 'mine' });
  const release = Promise.withResolvers<void>();
  server.holdGrant = release.promise;
  server.granted = 'mcp:profile:read';
  const callback = host.callback(new URL((await late.json()).url).searchParams.get('state')!, cookie(late), 'code=late&iss=' + site);
  await vi.waitFor(() => expect(server.grants).toHaveLength(2));
  const retry = await host.post('/mcp/discourse', { site, write: true });
  release.resolve();
  expect((await retry.json()).name).toBe('discourse');
  expect((await callback).status).toBe(400);
  expect(server.revoked.slice(2).sort()).toEqual(['private-access-2', 'private-refresh-2']);
  expect(server.methods).toEqual([]);
  expect(await readFile(join(dir.path, 'mcp-oauth.json'), 'utf8')).not.toContain('private-access-');
  expect(server.requests.every(url => url.startsWith(site + '/'))).toBe(true);
});

it('uses read access and negotiates the older protocol when a forum is added as a generic web server', async () => {
  const dir = await fixtureDir('forum');
  const server = nativeForum();
  const host = await pilot(dir.path);
  await host.post('/mcp/servers', { name: 'legacy', entry: { url: site + '/mcp' } });
  await vi.waitFor(() => expect(host.mcp.list()[0]?.state).toBe('signin'));
  const start = await host.post('/mcp/servers/legacy/sign-in');
  const params = new URL((await start.json()).url).searchParams;
  expect(params.get('scope')!.split(' ').sort()).toEqual([...reads].sort());
  server.granted = params.get('scope')!;
  await host.callback(params.get('state')!, cookie(start), 'code=abc&iss=' + site);
  await vi.waitFor(() => expect(host.mcp.list()[0]?.state).toBe('ready'));
  expect(host.mcp.list()[0].discourse).toBe('read');
  expect(server.methods.slice(-3)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
});

it('pages the forum catalog, reads its templates, honors its lifetime and retries only short rate limits on reads', async () => {
  const dir = await fixtureDir('forum');
  const server = nativeForum();
  const basics = ['discourse_search', 'discourse_read_topic', 'discourse_topic_list', 'discourse_create_post', 'discourse_create_topic'];
  server.tools = [...Array.from({ length: 60 }, (_, i) => 'other_' + i), 'other-0', 'other.0', 'resources', ...basics];
  const host = await pilot(dir.path);
  const start = await host.post('/mcp/discourse', { site, write: true });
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
    callers: ['model'], replay: 'unsafe', approval: { discourse: true, serverUrl: site + '/mcp', onlyOnChange: false }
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
  await expect(call('discourse_create_post')).rejects.toThrow(/no longer available/);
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
  await expect(call()).rejects.toThrow(/404.*turned off/);
  expect(host.mcp.list()[0].state).toBe('failed');
  expect(server.requests.every(url => url.startsWith(site + '/'))).toBe(true);
}, 10_000);
