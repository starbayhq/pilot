import { mkdtempDisposable, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { openSessionStore, sessions, sessionSeconds } from '../src/auth.ts';

const origin = 'http://127.0.0.1:1969', day = 24 * 60 * 60 * 1000;

async function folder() {
  const directory = await mkdtempDisposable(join(tmpdir(), 'pilot-sessions-'));
  onTestFinished(directory.remove);
  return directory.path;
}

/** Start Pilot with what an earlier start left in the folder. */
async function start(dataDir?: string, token = 'test-only') {
  const app = createApp({ origin, token, runtime: { models: [] } as never, dataDir: dataDir ?? '/unused', sessionStore: dataDir ? await openSessionStore(dataDir) : undefined });
  const request = (path: string, session = '', method = 'GET', data?: object) => app.request(origin + '/api/v1' + path, { method, body: data && JSON.stringify(data),
    headers: { Origin: origin, Cookie: session, ...data && { 'Content-Type': 'application/json' } } });
  return {
    request,
    status: async (session: string) => (await request('/models', session)).status,
    signIn: async () => (await request('/session', '', 'POST', { token })).headers.get('set-cookie')!.split(';')[0]!
  };
}

it('keeps browsers signed in across a restart, and a sign-out too', async () => {
  const dataDir = await folder(), first = await start(dataDir);
  const laptop = await first.signIn(), phone = await first.signIn();
  expect((await first.request('/session', phone, 'DELETE')).status).toBe(200);
  const saved = await readFile(join(dataDir, 'sessions.json'), 'utf8');
  expect((await stat(join(dataDir, 'sessions.json'))).mode & 0o777).toBe(0o600);
  // Whoever reads the file, for example in a backup, can't sign in with it.
  expect(saved).not.toContain(laptop.split('=')[1]);
  expect(JSON.parse(saved)).toHaveLength(1);

  const second = await start(dataDir);
  expect([await second.status(laptop), await second.status(phone)]).toEqual([200, 401]);
  // A new access token ends the sessions of the old one.
  expect(await (await start(dataDir, 'another')).status(laptop)).toBe(401);
  expect(await readdir(dataDir)).toEqual(['sessions.json']);
});

it('signs out every other browser', async () => {
  const dataDir = await folder(), { request, signIn, status } = await start(dataDir);
  const laptop = await signIn(), phone = await signIn(), tablet = await signIn();
  expect((await request('/session/others', '', 'DELETE')).status).toBe(401);
  expect(await (await request('/session/link', laptop, 'POST')).json()).toMatchObject({ others: 2 });
  const { url } = await (await request('/session/link', phone, 'POST')).json() as { url: string };
  expect((await request('/session/others', laptop, 'DELETE')).status).toBe(200);
  // A link that the phone made before doesn't let it in again.
  expect((await request('/session', '', 'POST', { code: url.split('#sign-in=')[1] })).status).toBe(401);
  expect(await Promise.all([laptop, phone, tablet].map(status))).toEqual([200, 401, 401]);
  expect(await (await request('/session/link', laptop, 'POST')).json()).toMatchObject({ others: 0 });
  expect(await (await start(dataDir)).status(phone)).toBe(401);
});

it('moves the end of a session in use once a day, and ends one that nobody uses', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { request, signIn } = await start();
  const session = await signIn(), cookie = async () => (await request('/models', session)).headers.get('set-cookie');
  expect(await cookie()).toBeNull();
  vi.setSystemTime(Date.now() + 1.5 * day);
  expect(await cookie()).toContain(session + '; Max-Age=2592000;');
  expect(await cookie()).toBeNull();
  vi.setSystemTime(Date.now() + 29.5 * day);
  expect(await cookie()).toContain(session);
  vi.setSystemTime(Date.now() + 30 * day);
  expect((await request('/models', session)).status).toBe(401);
});

it('ends an open connection at the end of a session, although one timer can’t wait that long', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const auth = sessions({ accessToken: 'test-only', seconds: sessionSeconds.token });
  const signal = auth.signal(auth.login('test-only')!)!;
  vi.advanceTimersByTime(30 * day - 1);
  expect(signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
});

it('keeps the shorter session of a passkey, and ends it with the key', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const saved: Parameters<NonNullable<Parameters<typeof sessions>[0]['store']>['save']>[0][] = [];
  const options = { secret: 'workspace', seconds: sessionSeconds.passkey, store: { saved: [], save: async (all: typeof saved[number]) => { saved.push(all); } } };
  const auth = sessions(options), work = auth.issue('work'), home = auth.issue('home');
  vi.advanceTimersByTime(day / 4);
  expect(auth.renew(work)).toBe(false);
  const restart = (known: string[]) => sessions({ ...options, store: { ...options.store, saved: saved.at(-1)! }, known: key => known.includes(key!) });
  // Pilot stopped after the key was gone, before it could save the end of its sessions.
  const next = restart(['home']);
  expect([!!next.signal(work), !!next.signal(home)]).toEqual([false, true]);
  next.revoke('home');
  expect(saved.at(-1)).toEqual([]);
  expect(next.signal(home)).toBeUndefined();
  const last = restart(['work', 'home']).issue('work');
  vi.advanceTimersByTime(day / 2);
  expect(restart(['work', 'home']).signal(last)).toBeUndefined();
});

it('starts with a damaged file and replaces it', async () => {
  const dataDir = await folder(), reported = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => reported.mockRestore());
  await writeFile(join(dataDir, 'sessions.json'), '[{"id":1}]', { mode: 0o600 });
  const session = await (await start(dataDir)).signIn();
  expect(reported).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('sessions_unreadable'));
  expect(await (await start(dataDir)).status(session)).toBe(200);
});
