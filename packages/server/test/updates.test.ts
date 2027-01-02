import { once } from 'node:events';
import { mkdir, mkdtempDisposable, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { keepSession, takeKeptSession, type KeptSession } from '../src/auth.ts';
import { isNewer, newestVersion, removeOldVersions, type Updates } from '../src/updates.ts';

async function folder() {
  const directory = await mkdtempDisposable(join(tmpdir(), 'pilot-updates-'));
  onTestFinished(directory.remove);
  return directory.path;
}

/** Answers like the releases on GitHub. Its installer writes down what it was told. */
async function releases(installer = 'printf "%s %s" "$PILOT_HOME" "$PILOT_UPDATING" > "$PILOT_HOME/installed"') {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.method + ' ' + request.url);
    if (request.url === '/latest') response.writeHead(302, { Location: 'https://github.com/starbayhq/pilot/releases/tag/v1.10.0' }).end();
    else if (request.url === '/download/v1.10.0/install.sh') response.end(installer);
    else response.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => { server.close(); server.closeAllConnections(); await once(server, 'close'); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

async function pilot(updates: Partial<Updates>, options: { dataDir?: string; keptSession?: KeptSession; session?: string } = {}) {
  const origin = 'http://127.0.0.1:1969';
  const app = createApp({ origin, token: 'test-only', runtime: {} as never, dataDir: options.dataDir ?? await folder(), keptSession: options.keptSession,
    updates: { version: '1.9.1', ...updates } });
  const request = (path: string, method = 'GET', data?: unknown, Cookie = '') => app.request(origin + '/api/v1' + path, { method, body: JSON.stringify(data),
    headers: { Origin: origin, Cookie, ...data !== undefined && { 'Content-Type': 'application/json' } } });
  const session = options.session ?? (await request('/session', 'POST', { token: 'test-only' })).headers.get('set-cookie')!.split(';')[0]!;
  return { session, request: (path: string, method?: string, data?: unknown) => request(path, method, data, session), anonymous: request };
}

it('compares versions by their numbers', () => {
  expect(isNewer('1.10.0', '1.9.1')).toBe(true);
  for (const version of ['1.9.1', '1.9.0', '1.8.9', '0.10.0']) expect(isNewer(version, '1.9.1')).toBe(false);
});

it('reads the newest version from the address of its release, and says when it cannot', async () => {
  const { url, requests } = await releases();
  expect(await newestVersion(undefined, url)).toBe('1.10.0');
  expect(requests).toEqual(['HEAD /latest']);
  await expect(newestVersion(undefined, url + '/elsewhere')).rejects.toThrow('Could not reach GitHub.');
});

it('updates an installed Pilot from the page, and keeps whoever asked for it signed in', async () => {
  const home = await folder(), dataDir = await folder(), { url } = await releases();
  const restarts: (KeptSession | undefined)[] = [];
  const first = await pilot({ url, home: home + '/', restart: async session => { restarts.push(session); await keepSession(dataDir, session!); } });
  expect((await first.anonymous('/updates')).status).toBe(401);
  expect(await (await first.request('/updates')).json()).toEqual({ version: '1.10.0', newer: true, installable: true, restarts: true });
  for (const version of ['1.9.1', '1.9.0']) expect((await first.request('/updates', 'POST', { version })).status).toBe(409);
  expect((await first.request('/updates', 'POST', { version: '1.10.0; id' })).status).toBe(400);
  expect(restarts).toEqual([]);
  expect(await (await first.request('/updates', 'POST', { version: '1.10.0' })).json()).toEqual({ restarting: true });
  // The installer leaves the restart to Pilot.
  expect(await readFile(join(home, 'installed'), 'utf8')).toBe(home + ' 1');
  expect(restarts).toHaveLength(1);

  const keptSession = await takeKeptSession(dataDir);
  expect(await takeKeptSession(dataDir)).toBeUndefined();
  const second = await pilot({ version: '1.10.0', url }, { keptSession, session: first.session });
  expect(await (await second.request('/updates')).json()).toMatchObject({ newer: false });
  // Nobody else gets in.
  expect((await (await pilot({ url }, { keptSession: undefined, session: first.session })).request('/updates')).status).toBe(401);
});

it('forgets a kept session when the restart takes too long', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const dataDir = await folder();
  await keepSession(dataDir, { id: 'id', expires: Date.now() + 60 * 60_000 });
  expect((await stat(join(dataDir, 'session-after-update'))).mode & 0o777).toBe(0o600);
  vi.advanceTimersByTime(5 * 60_000);
  expect(await takeKeptSession(dataDir)).toBeUndefined();
  expect(await readdir(dataDir)).toEqual([]);
});

it('shows why the installer stopped, and can try again', async () => {
  const home = await folder();
  const { url } = await releases(`printf '\\r#### 100.0%%\\n' >&2; printf '\\nThe download is damaged.\\n\\nNothing was installed.\\n' >&2; exit 1`);
  const { request } = await pilot({ url, home });
  for (let i = 0; i < 2; i++) {
    const response = await request('/updates', 'POST', { version: '1.10.0' });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: 'The download is damaged.\n\nNothing was installed.' });
  }
  expect((await request('/updates', 'POST', { version: '1.11.0' })).status).toBe(502);
});

it('leaves a Pilot that was built from its source alone', async () => {
  const { url, requests } = await releases(), { request } = await pilot({ url });
  expect(await (await request('/updates')).json()).toEqual({ version: '1.10.0', newer: true, installable: false, restarts: false });
  expect((await request('/updates', 'POST', { version: '1.10.0' })).status).toBe(409);
  expect(requests).toEqual(['HEAD /latest']);
});

it('deletes the versions before the newest, and nothing else', async () => {
  const home = await folder();
  for (const path of ['app/1.9.0', 'app/1.9.1', 'app/1.10.0', 'app/notes', 'node/26.15.0', 'node/26.15.1', 'data/1.9.0']) await mkdir(join(home, path), { recursive: true });
  const left = async () => ({ app: (await readdir(join(home, 'app'))).sort(), node: await readdir(join(home, 'node')), data: await readdir(join(home, 'data')) });
  const before = await left();
  await removeOldVersions(home, '1.10.0');
  await writeFile(join(home, 'pilot'), "#!/bin/sh\n# Comment\nversion='1.10.0'\nnode='26.15.1'\n");
  // An earlier version can still be running, so it deletes nothing.
  await removeOldVersions(home, '1.9.1');
  expect(await left()).toEqual(before);
  await removeOldVersions(home, '1.10.0');
  expect(await left()).toEqual({ app: ['1.10.0', 'notes'], node: ['26.15.1'], data: ['1.9.0'] });
});
