import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { createRuntime, type PilotRuntime } from '@starbayhq/pilot-core';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { approvalOrIdle, settled, waitForChat } from '../../../tests/faux.ts';
import { checkAddon, packAddon, readAddons } from '../src/addon-files.ts';
import { createAddonTools } from '../src/addon-tools.ts';
import { openAddons, type Addons } from '../src/addons.ts';
import { createApp } from '../src/app.ts';
import { loadMcpExtensions, type McpServers } from '../src/mcp.ts';
import { loadConfig } from '../src/config.ts';
import { openPasskeyStore, type PasskeyStore } from '../src/passkey-store.ts';
import { createTelegram, type Telegram } from '../src/telegram-connection.ts';
import { workspaceTools } from './fixtures/workspace.ts';

vi.mock('@simplewebauthn/server', async importOriginal => ({
  ...await importOriginal<typeof import('@simplewebauthn/server')>(),
  verifyAuthenticationResponse: vi.fn(),
  verifyRegistrationResponse: vi.fn()
}));

const origin = 'https://pilot.example';
const enrollment = '/session/passkey/enroll/';
let dir: string;
let runtime: PilotRuntime | undefined;
let store: PasskeyStore | undefined;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pilot-passkeys-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(verifyRegistrationResponse).mockReset();
  store?.close();
  await runtime?.close();
  store = undefined;
  runtime = undefined;
  await rm(dir, { recursive: true, force: true });
});

type Services = { telegram?: Telegram; mcp?: McpServers; workspace?: PilotRuntime; addons?: Addons };
async function setup({ telegram, mcp, workspace, addons }: Services = {}) {
  runtime = workspace ?? await createRuntime({ dataDir: dir });
  store = await openPasskeyStore(dir, origin);
  const app = createApp({ runtime, origin, dataDir: dir, passkeys: store, telegram, mcp, addons, enabledExtensions: ['pilot.add-ons'] });
  const code = (await readFile(join(dir, 'passkeys/setup-code'), 'utf8')).trim();
  const post = (path: string, data: unknown, cookie = '', from = origin, method = 'POST') => app.request(origin + '/api/v1' + path, {
    method, body: data instanceof Buffer ? new Uint8Array(data) : JSON.stringify(data),
    headers: { Cookie: cookie, Origin: from, 'Content-Type': 'application/json' }
  });
  return { code, post };
}

function registration(id: string) {
  return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: 'YQ', attestationObject: 'YQ' } };
}

it('requires a valid passkey origin when opting in', async () => {
  const path = join(dir, 'config.toml');
  for (const value of ['', 'origin="https://127.0.0.1"', 'origin="https://[::1]"']) {
    await writeFile(path, '[server]\nauth="passkey"\n' + value);
    await expect(loadConfig(path)).rejects.toThrow('Passkeys require server.origin');
  }
  await writeFile(path, '[server]\nauth="passkey"\norigin="http://localhost:1969"');
  await expect(loadConfig(path)).resolves.toMatchObject({ authMode: 'passkey', origin: 'http://localhost:1969' });
});

it('scopes setup to the configured origin and browser cookie, and expires outstanding challenges and codes', async () => {
  const { code, post } = await setup();
  const payload = { code, name: 'Primary' };
  expect((await post(enrollment + 'options', payload, '', 'https://other.example')).status).toBe(403);
  expect((await post(enrollment + 'options', { ...payload, code: 'z'.repeat(43) })).status).toBe(403);
  const options = await post(enrollment + 'options', payload);
  expect(options.status).toBe(200);
  expect(await options.json()).toMatchObject({ rp: { name: 'Starbay Pilot' }, user: { name: 'Pilot workspace' } });
  const header = options.headers.get('Set-Cookie')!;
  expect(header).toMatch(/HttpOnly/i);
  expect(header).toMatch(/Secure/i);
  expect(header).toMatch(/SameSite=Strict/i);
  const cookie = header.split(';')[0];
  const response = registration('YQ');
  expect((await post(enrollment + 'verify', response)).status).toBe(403);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 121_000);
  expect((await post(enrollment + 'verify', response, cookie)).status).toBe(403);
  expect(verifyRegistrationResponse).not.toHaveBeenCalled();
  clock.mockReturnValue(now + 601_000);
  expect((await post(enrollment + 'options', payload)).status).toBe(403);
});

it('lets only one concurrent verification claim a setup code', async () => {
  const { code, post } = await setup();
  const bothStarted = Promise.withResolvers<void>();
  let attempts = 0;
  vi.mocked(verifyRegistrationResponse).mockImplementation(async options => {
    if (++attempts === 2) bothStarted.resolve();
    await bothStarted.promise;
    return {
      verified: true,
      registrationInfo: {
        fmt: 'none', aaguid: '', credential: { id: options.response.id, publicKey: new Uint8Array([1]), counter: 0 },
        credentialType: 'public-key', attestationObject: new Uint8Array(), userVerified: true,
        credentialDeviceType: 'singleDevice', credentialBackedUp: false, origin
      }
    };
  });
  const enroll = async (id: string) => {
    const options = await post(enrollment + 'options', { code, name: id });
    expect(options.status).toBe(200);
    return post(enrollment + 'verify', registration(id), options.headers.get('Set-Cookie')!.split(';')[0]);
  };
  const results = await Promise.all([enroll('YQ'), enroll('Yg')]);
  expect(results.map(result => result.status).sort()).toEqual([200, 403]);
  expect(store!.count()).toBe(1);
  expect((await post(enrollment + 'options', { code, name: 'Another' })).status).toBe(403);
});

it('checks base64url and forwards only declared registration fields', async () => {
  const { code, post } = await setup();
  expect((await post(enrollment + 'options', { code, name: '  ' })).status).toBe(400);
  const options = await post(enrollment + 'options', { code, name: `  ${'x'.repeat(80)}  ` });
  expect(options.status).toBe(200);
  const cookie = options.headers.get('Set-Cookie')!.split(';')[0];
  expect((await post(enrollment + 'verify', registration('Y'), cookie)).status).toBe(400);
  const input = registration('YQ');
  vi.mocked(verifyRegistrationResponse).mockResolvedValue({ verified: false });
  expect((await post(enrollment + 'verify', {
    ...input, extra: true, clientExtensionResults: { credProps: { rk: true } },
    response: { ...input.response, transports: ['internal'] }
  }, cookie)).status).toBe(403);
  expect(verifyRegistrationResponse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ response: input }));
});

function mockAssertion() {
  const id = 'YQ';
  store!.add({ name: 'Primary', id, publicKey: new Uint8Array([1]), counter: 0 });
  const response = { ...registration(id), response: { clientDataJSON: 'YQ', authenticatorData: 'YQ', signature: 'YQ',
    userHandle: Buffer.from(store!.userID).toString('base64url') } };
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
    verified: true, authenticationInfo: { credentialID: id, newCounter: 0, credentialDeviceType: 'singleDevice',
      credentialBackedUp: false, userVerified: true, origin, rpID: store!.rpID }
  });
  return response;
}

it('binds sign-in to a signed, expiring cookie and consumes successful challenges once, even with a zero counter', async () => {
  const { post } = await setup();
  const response = mockAssertion();
  const begin = async () => {
    const options = await post('/session/passkey/options', {});
    return { cookie: options.headers.get('set-cookie')!.split(';')[0], challenge: (await options.json()).challenge };
  };
  const first = await begin();
  const second = await begin();
  const verify = (cookie: string) => post('/session/passkey/verify', response, cookie);
  expect((await verify(first.cookie + 'x')).status).toBe(403);
  const results = await Promise.all([verify(first.cookie), verify(first.cookie)]);
  expect(results.map(res => res.status).sort()).toEqual([200, 403]);
  expect(verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({ expectedChallenge: first.challenge }));
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
  expect((await verify(second.cookie)).status).toBe(403);
});

async function signedIn(services: Services) {
  const { post } = await setup(services);
  const assertion = mockAssertion();
  const cookie = (res: Response) => res.headers.get('Set-Cookie')!.split(';')[0];
  const login = await post('/session/passkey/options', {});
  const session = cookie(await post('/session/passkey/verify', assertion, cookie(login)));
  const confirm = async (purpose: string) => {
    const options = await post('/passkeys/change/options', { [purpose]: true }, session);
    const verified = await post('/passkeys/change/verify', assertion, session + '; ' + cookie(options));
    return session + '; ' + cookie(verified);
  };
  return { post, session, confirm };
}

it('binds API key changes and resets to one provider settings confirmation', async () => {
  const { post, session, confirm } = await signedIn({});
  const path = '/providers/models/openrouter';
  const disable = (cookie: string) => post(path, { models: [], useHost: true }, cookie);
  expect((await disable(session)).status).toBe(403);
  expect((await disable(await confirm('mcp'))).status).toBe(403);
  const once = await confirm('providers');
  expect((await disable(once)).status).toBe(200);
  expect((await post(path, undefined, once, origin, 'DELETE')).status).toBe(403);
  expect((await post(path, undefined, await confirm('providers'), origin, 'DELETE')).status).toBe(200);
});

it('requires a fresh passkey confirmation for each Telegram connection', async () => {
  const telegram = createTelegram(undefined, () => origin, new AbortController().signal);
  const start = vi.spyOn(telegram, 'start').mockResolvedValue({ connected: false });
  const { post, session, confirm } = await signedIn({ telegram });
  const connect = (cookies: string) => post('/telegram/connection', { token: 'bot' }, cookies);
  expect((await connect(session)).status).toBe(403);
  const confirmed = await confirm('telegram');
  expect((await connect(confirmed)).status).toBe(202);
  expect((await connect(confirmed)).status).toBe(403);
  expect(start).toHaveBeenCalledOnce();
});

it.skipIf(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.())('requires a fresh passkey only when enabling This machine', async () => {
  const workspace = await workspaceTools().open(dir);
  const { post, session, confirm } = await signedIn({ workspace });
  const save = async (local: boolean, cookies = session, revision = workspace.workspaceSettings!.revision) =>
    (await post('/settings/workspace', { revision, enabled: local ? ['local'] : [], defaultLocation: local ? 'local' : null }, cookies, origin, 'PUT')).status;
  expect(await save(true)).toBe(403);
  expect(await save(true, await confirm('mcp'))).toBe(403);
  expect(workspace.workspaceSettings!.enabled).toEqual([]);
  const confirmed = await confirm('workspace');
  expect(await save(true, confirmed)).toBe(200);
  expect(await save(true)).toBe(200);
  // A save queued behind a disable must not be able to turn local access back on by guessing the next revision.
  const next = workspace.workspaceSettings!.revision + 1;
  const [off, on] = await Promise.all([save(false), save(true, session, next)]);
  expect(off).toBe(200);
  expect([403, 409]).toContain(on);
  expect(workspace.workspaceSettings!.enabled).toEqual([]);
  expect(await save(true, confirmed)).toBe(403);
});

it.skipIf(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.())('requires a fresh passkey for each folder it opens', async () => {
  const workspace = await workspaceTools().open(join(dir, 'data'));
  await workspace.setWorkspaceSettings({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
  const { post, session, confirm } = await signedIn({ workspace });
  const path = join(dir, 'app');
  await mkdir(path);
  const add = async (cookies: string) => (await post('/settings/workspace/folders', { path }, cookies)).status;
  expect(await add(session)).toBe(403);
  expect(await add(await confirm('mcp'))).toBe(403);
  expect(workspace.workspaceSettings!.folders).toEqual([]);
  const confirmed = await confirm('workspace');
  expect(await add(confirmed)).toBe(201);
  expect(await add(confirmed)).toBe(403);
});

it('adds code from a chat only with a fresh passkey, but takes a no without one', async () => {
  const save = (path: string) => fauxToolCall('save_addon', { id: 'greeter', name: 'Greeter', description: 'Says hello.', files: [{ path, text: 'Hello' }] });
  const script = [fauxToolCall('read_addon', {}), save('skills/a/SKILL.md'), save('skills/b/SKILL.md')].map(call => fauxAssistantMessage(call, { stopReason: 'toolUse' }));
  const workspace = await createRuntime({ dataDir: dir, mockResponse: async () => script.shift() ?? fauxAssistantMessage('Done.') },
    async () => ({ agent: { model: 'faux/faux-1', instructions: 'Help.' }, extensions: [createAddonTools(dir, { list: async () => [] })] }));
  const { post, session, confirm } = await signedIn({ workspace });
  const { id } = await workspace.create({});
  await workspace.submit(id, 'Make one.', 'one');
  const first = (await approvalOrIdle(workspace, id))!;
  const decide = async (allow: boolean, cookies: string, { taskId, park } = first) => (await post(`/conversations/${id}/workspace-approvals/${taskId}`, { allow, park }, cookies)).status;
  expect(await decide(true, session)).toBe(403);
  expect(await decide(true, await confirm('mcp'))).toBe(403);
  expect(await decide(false, session)).toBe(200);
  const second = (await waitForChat(workspace, id, state => state.liveTools.some(tool => tool.approval && tool.approval.taskId !== first.taskId))).liveTools.find(tool => tool.approval)!.approval!;
  expect(await readAddons(dir)).toEqual({});
  const confirmed = await confirm('addons');
  expect(await decide(true, confirmed, second)).toBe(200);
  await settled(workspace, id);
  expect(Object.keys(await readAddons(dir))).toEqual(['greeter']);
});

it('runs the code of an add-on only after a fresh passkey, but turns one off without it', async () => {
  const addons = await openAddons(dir, new Map());
  try {
    const { post, session, confirm } = await signedIn({ addons });
    const files = new Map(Object.entries({ 'addon.json': JSON.stringify({ id: 'mine', name: 'Mine', description: 'For a test.' }), 'web.js': 'export default {};' })
      .map(([path, text]) => [path, Buffer.from(text)]));
    const { version } = await (await post('/addons/file', await packAddon(checkAddon(files)), session)).json();
    const add = async (cookies: string) => (await post('/addons', { id: 'mine', version }, cookies)).status;
    const turn = async (on: boolean, cookies = session, id = 'mine') => (await post('/addons/' + id, { on }, cookies, origin, 'PATCH')).status;
    expect(await add(session)).toBe(403);
    expect(await add(await confirm('mcp'))).toBe(403);
    expect(await readAddons(dir)).toEqual({});
    const confirmed = await confirm('addons');
    expect(await add(confirmed)).toBe(201);
    expect(await turn(false)).toBe(200);
    expect(await turn(true, confirmed)).toBe(403);
    expect(await turn(true, await confirm('addons'))).toBe(200);
    // It comes with Pilot.
    expect(await turn(true, session, 'goal')).toBe(200);
  } finally { addons.close(); }
});

it('accepts one MCP change per passkey confirmation, separate from Telegram', async () => {
  const mcp = await loadMcpExtensions(dir, [{ name: 'logbook', url: 'https://notes.example/mcp' }]);
  try {
    const { post, session, confirm } = await signedIn({ mcp });
    expect((await post('/mcp/servers/docs/sign-in', {}, session)).status).toBe(403);
    expect((await post('/mcp/discourse', { site: 'https://forum.example', write: false }, session)).status).toBe(403);
    expect((await post('/mcp/discourse', { site: 'https://forum.example', write: false, privateMessages: true }, session)).status).toBe(403);
    expect((await post('/mcp/discourse/discourse', { payload: 'answer' }, session)).status).toBe(403);
    const add = (cookies: string) => post('/mcp/servers', { name: 'docs', entry: { command: 'unused', enabled: false } }, cookies);
    expect((await add(session)).status).toBe(403);
    for (const purpose of ['telegram', 'workspace', 'mcp']) {
      const confirmed = await confirm(purpose);
      expect((await add(confirmed)).status).toBe(purpose === 'mcp' ? 201 : 403);
      expect((await add(confirmed)).status).toBe(403);
    }
    const patch = async (change: object) => (await post('/mcp/servers/docs', change, session, origin, 'PATCH')).status;
    for (const more of [{ entry: { command: 'other' } }, { approval: 'never' }, { offline: true }, { enabled: true }]) expect(await patch(more)).toBe(403);
    expect(await patch({ enabled: false, approval: null, offline: false })).toBe(200);
    const logbookFolder = { id: mcp.list()[0].newNotes!.id, folder: 'Pilot/Daily News' };
    const folder = (cookies: string, remove = false) =>
      post('/mcp/servers/logbook', { logbookFolder: { ...logbookFolder, remove } }, cookies, origin, 'PATCH');
    expect((await folder(session)).status).toBe(403);
    expect((await folder(await confirm('mcp'))).status).toBe(200);
    expect(mcp.list()[0].newNotes?.folders).toEqual([logbookFolder.folder]);
    expect((await folder(session, true)).status).toBe(200);
    expect(mcp.list()[0].newNotes?.folders).toEqual([]);
  } finally { await mcp.close(); }
});

it('reads the MCP servers of term-llm after a passkey confirmation, and asks for what only term-llm can look up', async () => {
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  const mcp = await loadMcpExtensions(dir, [{ name: 'logbook', url: 'https://notes.example/mcp' }]);
  try {
    const { post, session, confirm } = await signedIn({ mcp });
    const read = async (cookies: string) => {
      const response = await post('/mcp/term-llm', undefined, cookies);
      return { status: response.status, data: await response.json() };
    };
    expect((await read(await confirm('mcp'))).status).toBe(409);
    await mkdir(join(dir, 'term-llm'));
    await writeFile(join(dir, 'term-llm', 'mcp.json'), JSON.stringify({ servers: {
      logbook: { type: 'http', url: 'https://other.example/mcp' },
      forum: { type: 'http', url: 'https://${HOST:-forum.example}/mcp', headers: { Authorization: '$(pass show <forum>)', 'X-Team': 'docs' } },
      files: { command: 'files-mcp', args: ['${ROOT}', 'file:///srv'], env: { KEY: 'op://Work/Files/key', TOKEN: 'srv://files/token', CERT: 'file:///etc/cert', MODE: 'read' } }
    } }));
    expect((await read(session)).status).toBe(403);
    expect((await read(await confirm('telegram'))).status).toBe(403);
    const confirmed = await confirm('mcp');
    const { status, data } = await read(confirmed);
    expect(status).toBe(200);
    expect(JSON.parse(data.text)).toEqual({ servers: {
      forum: { type: 'http', url: 'https://forum.example/mcp', headers: { Authorization: '<$(pass show forum)>', 'X-Team': 'docs' } },
      files: { command: 'files-mcp', args: ['${ROOT}', 'file:///srv'],
        env: { KEY: '<op://Work/Files/key>', TOKEN: '<srv://files/token>', CERT: '<file:///etc/cert>', MODE: 'read' } }
    } });
    expect((await read(confirmed)).status).toBe(403);
  } finally { await mcp.close(); }
});
