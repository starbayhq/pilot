import { mkdtempDisposable, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/app.ts';
import { openPhoneAccess } from '../src/phone-access.ts';

const local = 'http://127.0.0.1:1969', phoneOrigin = 'https://laptop.tail1234.ts.net:1969';

/** Answers as Tailscale 1.104 does, and keeps what is served. */
function tailscale() {
  const state = {
    status: { BackendState: 'Running', Self: { DNSName: 'laptop.tail1234.ts.net.' } } as object,
    /** What each port does. */
    ports: new Map<string, { Handlers?: Record<string, { Proxy?: string }> }>(),
    funnel: {} as Record<string, boolean>,
    fail: {} as Record<string, object>,
    ignore: undefined as string | undefined,
    calls: [] as string[]
  };
  return { state, async run(...args: string[]) {
    const [command, ...rest] = args, kind = command === 'serve' && rest[0] === 'status' ? 'serve status' : rest.at(-1) === 'off' ? 'off' : command!;
    state.calls.push(args.join(' '));
    if (state.fail[kind]) throw Object.assign(new Error('Command failed'), state.fail[kind]);
    if (kind === 'status') return JSON.stringify(state.status);
    if (kind === 'serve status') {
      if (!state.ports.size) return '{}\n';
      return JSON.stringify({ AllowFunnel: state.funnel, TCP: Object.fromEntries(state.ports.keys().map(port => [port, { HTTPS: true }])),
        Web: Object.fromEntries(state.ports.entries().map(([port, web]) => ['laptop.tail1234.ts.net:' + port, web])) });
    }
    const port = rest.find(part => part.startsWith('--https='))!.slice(8);
    if (kind === 'off') state.ports.delete(port);
    else if (state.ignore) return state.ignore;
    else state.ports.set(port, { Handlers: { '/': { Proxy: rest.at(-1)! } } });
    return '';
  } };
}

async function setup() {
  const directory = await mkdtempDisposable(join(tmpdir(), 'pilot-phone-'));
  onTestFinished(directory.remove);
  const { state, run } = tailscale();
  return { dataDir: directory.path, state, run, phone: await openPhoneAccess(directory.path, local, run) };
}

it('turns on, stays on after a restart and turns off', async () => {
  const { dataDir, state, run, phone } = await setup();
  // Another app of the owner keeps its address.
  const other = { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } };
  state.ports.set('443', other);
  expect([phone.origin, state.calls]).toEqual([undefined, []]);

  await phone.turn(true);
  expect(phone.origin).toBe(phoneOrigin);
  expect(state.calls).toContain('serve --bg --https=1969 ' + local);
  expect(await readFile(join(dataDir, 'phone-address'), 'utf8')).toBe(phoneOrigin + '\n');
  expect((await stat(join(dataDir, 'phone-address'))).mode & 0o777).toBe(0o600);

  // A start asks Tailscale nothing. Turning it on twice is fine.
  state.calls = [];
  const next = await openPhoneAccess(dataDir, local, run);
  expect([next.origin, state.calls]).toEqual([phoneOrigin, []]);
  await next.turn(true);

  await next.turn(false);
  expect(next.origin).toBeUndefined();
  expect(Object.fromEntries(state.ports)).toEqual({ 443: other });
  expect(await readdir(dataDir)).toEqual([]);
  await next.turn(false);
});

it.each([
  ['it is not installed', { status: { code: 'ENOENT' } }, /not installed.*https:\/\/tailscale\.com\/download/],
  ['it does not run', { status: { code: 1, stderr: 'failed to connect to local tailscaled; it doesn\'t appear to be running' } }, /not connected/],
  ['it is signed out', { 'serve status': { code: 1, stdout: 'Logged out.\n' } }, /not connected/],
  ['the account may not change it', { serve: { code: 1, stderr: 'sending serve config: Access denied: serve config denied\n\nUse \'sudo tailscale serve\'' } }, /run `sudo tailscale set --operator=\S+` in a terminal/],
  ['the network does not allow HTTPS', { serve: { code: null, stdout: '\nServe is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=abc123\n\n' } }, /Open https:\/\/login\.tailscale\.com\/f\/serve\?node=abc123 and/],
  ['something else is wrong', { serve: { code: 1, stderr: 'the disk is full' } }, /It says: the disk is full/]
])('explains what to do when %s', async (_, fail, message) => {
  const { dataDir, state, phone } = await setup();
  state.fail = fail;
  await expect(phone.turn(true)).rejects.toThrow(message);
  expect(phone.origin).toBeUndefined();
  expect(await readdir(dataDir)).toEqual([]);
});

it('stays off when Tailscale is not ready or its port is not free', async () => {
  const { dataDir, state, phone } = await setup();
  const ready = state.status;
  state.status = { BackendState: 'NeedsLogin', Self: { DNSName: '' } };
  await expect(phone.turn(true)).rejects.toThrow('not connected');
  state.status = ready;

  const app = { Proxy: 'http://127.0.0.1:3000' };
  for (const served of [{ '/': app }, { '/': { Proxy: local }, '/other': app }] as Record<string, typeof app>[]) {
    state.ports.set('1969', { Handlers: served });
    await expect(phone.turn(true)).rejects.toThrow('Another app already uses port 1969');
    // Turning it off leaves the other app alone.
    await phone.turn(false);
    expect(state.ports.get('1969')).toEqual({ Handlers: served });
  }
  state.ports.clear();

  state.ignore = 'To enable, visit: https://login.tailscale.com/admin/dns';
  await expect(phone.turn(true)).rejects.toThrow('Open https://login.tailscale.com/admin/dns and');
  state.ignore = undefined;
  state.funnel = { 'laptop.tail1234.ts.net:1969': true };
  await expect(phone.turn(true)).rejects.toThrow('makes port 1969 public');
  expect([phone.origin, await readdir(dataDir)]).toEqual([undefined, []]);
});

it('stops answering other devices even if Tailscale keeps the address', async () => {
  const { dataDir, state, phone } = await setup();
  await phone.turn(true);
  state.fail = { off: { code: 1, stderr: 'Access denied' } };
  await expect(phone.turn(false)).rejects.toThrow(/no longer answers other devices, but .*--operator=/);
  expect([phone.origin, await readdir(dataDir)]).toEqual([undefined, []]);
});

it('follows a new name of the computer', async () => {
  const { state, phone } = await setup();
  await phone.turn(true);
  state.status = { BackendState: 'Running', Self: { DNSName: 'desk.tail1234.ts.net.' } };
  // Tailscale keeps the route of the old name and doesn't find it under the new one.
  state.fail = { off: { code: 1, stderr: 'error: failed to remove web serve: handler does not exist' } };
  await phone.turn(false);
  await phone.turn(true);
  expect(phone.origin).toBe('https://desk.tail1234.ts.net:1969');
});

it('answers at the phone’s address only while it is on', async () => {
  const { dataDir, run } = await setup(), token = 'test-only';
  const start = async () => createApp({ origin: local, token, runtime: { models: [] } as never, dataDir, phone: await openPhoneAccess(dataDir, local, run) });
  const app = await start();
  // Serve keeps the Host header and forwards over HTTP.
  const ask = (address: string, path: string, { method = 'GET', data, cookie = '', from = address }: { method?: string; data?: object; cookie?: string; from?: string } = {}) =>
    app.request(address.replace('https:', 'http:') + '/api/v1' + path, { method, body: data && JSON.stringify(data),
      headers: { Origin: from, Cookie: cookie, ...data && { 'Content-Type': 'application/json' } } });
  const signIn = async (address: string, data: object) => (await ask(address, '/session', { method: 'POST', data })).headers.get('set-cookie')!;
  const computer = await signIn(local, { token }), cookie = computer.split(';')[0]!;
  expect(computer).not.toContain('Secure');
  expect((await ask(phoneOrigin, '/access')).status).toBe(403);
  expect(await (await ask(local, '/session/link', { method: 'POST', cookie })).json()).toMatchObject({ phone: false, reachable: false, url: expect.stringContaining(local + '/#') });
  expect((await ask(local, '/phone-access', { method: 'PUT', data: { on: true } })).status).toBe(401);

  expect(await (await ask(local, '/phone-access', { method: 'PUT', data: { on: true }, cookie })).json()).toEqual({ on: true });
  const { url, ...link } = await (await ask(local, '/session/link', { method: 'POST', cookie })).json() as { url: string };
  expect([link, url]).toEqual([{ phone: true, reachable: true, others: 0 }, expect.stringContaining(phoneOrigin + '/#sign-in=')]);
  const mobile = await signIn(phoneOrigin, { code: url.split('=')[1] });
  expect(mobile).toMatch(/; HttpOnly; Secure; SameSite=Strict/);
  const session = mobile.split(';')[0]!;
  expect((await ask(phoneOrigin, '/models', { cookie: session })).status).toBe(200);
  // A page at one address can't write through the other. Another name or port for this computer gets nothing.
  expect((await ask(phoneOrigin, '/session', { method: 'DELETE', cookie: session, from: local })).status).toBe(403);
  expect((await ask(local, '/session', { method: 'DELETE', cookie, from: phoneOrigin })).status).toBe(403);
  for (const address of ['https://laptop.tail1234.ts.net', 'https://laptop.tail1234.ts.net:3000', 'https://other.tail1234.ts.net:1969']) {
    expect((await ask(address, '/access')).status).toBe(403);
  }

  expect((await ask(local, '/phone-access', { method: 'PUT', data: { on: false }, cookie })).status).toBe(200);
  expect((await ask(phoneOrigin, '/models', { cookie: session })).status).toBe(403);
  expect((await ask(local, '/models', { cookie })).status).toBe(200);
});

it.each([
  ['http://127.0.0.1:1969', false], ['https://pilot.localhost', false],
  // Portless and the hosts file lead a name such as pilot.laptop here. An address stands for what the name leads to.
  ['https://127.0.0.1', false], ['https://192.0.2.7', true]
])('knows whether another device can open %s', async (origin, reachable) => {
  const { dataDir, phone, run } = await setup(), token = 'test-only';
  const app = createApp({ origin, localOrigin: local, token, runtime: { models: [] } as never, dataDir, phone });
  const post = (path: string, data?: object, cookie = '') => app.request(local + '/api/v1' + path, { method: path === '/phone-access' ? 'PUT' : 'POST', body: data && JSON.stringify(data),
    headers: { Origin: origin, Cookie: cookie, ...data && { 'Content-Type': 'application/json' } } });
  const cookie = (await post('/session', { token })).headers.get('set-cookie')!.split(';')[0]!;
  const { url, ...link } = await (await post('/session/link', undefined, cookie)).json() as { url: string };
  expect(new URL(url).origin).toBe(origin);
  // A Pilot with an address of its own doesn't need phone access.
  expect(link).toEqual({ others: 0, reachable, ...!reachable && { phone: false } });
  await post('/phone-access', { on: true }, cookie);
  expect(await (await post('/session/link', undefined, cookie)).json()).toMatchObject({ reachable: true, phone: true, url: expect.stringContaining(phoneOrigin) });
  expect((await openPhoneAccess(dataDir, local, run)).origin).toBe(phoneOrigin);
});
