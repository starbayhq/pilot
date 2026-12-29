import { setImmediate as nextTurn } from 'node:timers/promises';
import type { AuthInteraction } from '@earendil-works/pi-ai';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import { grokLogin, mountGrokLogin } from '../src/grok-login.ts';

const disconnected = { connected: false, model: '' };
const connected = { connected: true, model: 'xai/grok' };
const userCode = 'ABCD-1234';
const verificationUri = 'https://accounts.x.ai/device?user_code=' + userCode;
const device = { type: 'device_code', userCode, verificationUri, deviceCode: 'private-device-token' } as const;

function fixture() {
  const owner = new AbortController(), other = new AbortController(), shutdown = new AbortController();
  const account = { ...disconnected, refresh: 'private-refresh-token' };
  const calls: (AuthInteraction & PromiseWithResolvers<void>)[] = [];
  const provider = {
    status: () => account,
    async login(interaction: AuthInteraction) {
      const call = { ...interaction, ...Promise.withResolvers<void>() };
      calls.push(call);
      call.signal!.addEventListener('abort', () => call.reject(new Error('cancelled')), { once: true });
      await call.promise;
      Object.assign(account, connected);
    },
    logout: vi.fn(async () => { Object.assign(account, disconnected); })
  };
  const login = grokLogin(provider, shutdown.signal);
  onTestFinished(() => login.close());
  const app = new Hono();
  mountGrokLogin(app, login, c => (c.req.header('session') === 'other' ? other : owner).signal);
  const request = (method: string, path: string, session = 'owner', data?: object) => app.request('/providers/xai/' + path, {
    method, headers: { session, 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  const status = async (session?: string) => (await request('GET', 'status', session)).json();
  const start = (session?: string) => request('POST', 'login', session, {});
  const cancel = (id: string, session?: string) => request('DELETE', 'login/' + id, session);
  const unlink = () => request('DELETE', 'connection');
  return { owner, shutdown, calls, provider, login, request, status, start, cancel, unlink };
}

it('relays only the device link and user code, and only to the initiating Pilot session', async () => {
  const { request, start, status, cancel, unlink, calls } = fixture();
  expect((await request('POST', 'login', 'owner', { profile: 1 })).status).toBe(400);
  const [first, repeat] = await Promise.all([start(), start()]);
  expect(first.status).toBe(202);
  const { attempt } = await first.json();
  expect(attempt).toEqual({ id: expect.any(String), status: 'pending' });
  expect(await repeat.json()).toEqual({ ...disconnected, attempt });
  expect(calls).toHaveLength(1);
  calls[0].notify({ type: 'auth_url', url: 'https://auth.x.ai/unexpected' });
  expect(await status()).toEqual({ ...disconnected, attempt });
  calls[0].notify(device);
  calls[0].notify({ type: 'progress', message: 'private diagnostic' });
  const ready = { ...disconnected, attempt: { id: attempt.id, status: 'ready', url: verificationUri, userCode } };
  expect(await status()).toEqual(ready);
  expect(await (await start()).json()).toEqual(ready);
  expect(await status('other')).toEqual(disconnected);
  expect((await start('other')).status).toBe(409);
  expect((await cancel(attempt.id, 'other')).status).toBe(404);
  expect((await unlink()).status).toBe(409);
  calls[0].resolve();
  await nextTurn();
  expect(await status()).toEqual(connected);
  expect(await (await start()).json()).toEqual(connected);
  expect(calls).toHaveLength(1);
  expect(await (await unlink()).json()).toEqual(disconnected);
});

it('reports a host configuration problem without opening a device sign-in', async () => {
  const { provider, status, start, calls } = fixture();
  const problem = 'Unset OPENAI_CUSTOM_HEADERS on the Pilot host.';
  Object.assign(provider.status(), { problem });
  expect(await status()).toEqual({ ...disconnected, problem });
  expect((await start()).status).toBe(409);
  expect(calls).toHaveLength(0);
});

it('cancels on request or session expiry and ignores late events and stale cancellation', async () => {
  const { start, cancel, owner, calls, status } = fixture();
  const { attempt } = await (await start()).json();
  expect(await (await cancel(attempt.id)).json()).toEqual({ ok: true });
  expect(calls[0].signal!.aborted).toBe(true);
  await start();
  calls[1].notify(device);
  owner.abort();
  expect(calls[1].signal!.aborted).toBe(true);
  expect(await status()).toEqual(disconnected);
  const next = await (await start('other')).json();
  expect(next.attempt.id).not.toBe(attempt.id);
  calls[0].notify(device);
  calls[1].notify(device);
  expect((await cancel(attempt.id, 'other')).status).toBe(404);
  expect(await status('other')).toEqual(next);
});

it.each(['http://x.ai/device', 'https://notx.ai/', 'https://grok.com.example/', 'https://name:secret@auth.x.ai/',
  'https://grok.com/?device_code=private-token', 'invalid'])('rejects an unsafe verification link (%s)', async url => {
  const { start, status, calls } = fixture();
  await start();
  calls[0].notify({ ...device, verificationUri: url });
  expect((await status()).attempt).toEqual({ id: expect.any(String), status: 'failed', error: expect.stringMatching(/retry/i) });
  expect(calls[0].signal!.aborted).toBe(true);
});

it('expires a short-lived code, scrubs failures and allows a fresh attempt', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { start, status, calls } = fixture();
  await start();
  const complete = 'https://login.grok.com/device?code=' + userCode;
  calls[0].notify({ ...device, verificationUri: 'https://grok.com/device', verificationUriComplete: complete, expiresInSeconds: 5 });
  expect((await status()).attempt).toMatchObject({ status: 'ready', url: complete });
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls[0].signal!.aborted).toBe(true);
  expect((await status()).attempt).toEqual({ id: expect.any(String), status: 'failed', error: expect.stringMatching(/expired/) });
  expect(await status('other')).toEqual(disconnected);
  for (const [failure, message] of [
    ['xAI device authorization was denied', /denied/], ['Device flow timed out', /expired/],
    ['xAI device code expired', /expired/], ['private-refresh-token', /retry/i]
  ] as const) {
    await start();
    const call = calls.at(-1)!;
    call.notify(device);
    call.reject(new Error(failure));
    await nextTurn();
    const { attempt } = await status();
    expect(attempt).toEqual({ id: expect.any(String), status: 'failed', error: expect.stringMatching(message) });
    expect(attempt.error).not.toContain('private');
  }
  await start();
  await vi.advanceTimersByTimeAsync(600_000);
  expect((await status()).attempt.error).toMatch(/expired/);
});

it('blocks concurrent changes while disconnecting and scrubs storage failures', async () => {
  const { provider, start, unlink } = fixture();
  const logout = Promise.withResolvers<void>();
  provider.logout.mockReturnValueOnce(logout.promise);
  const pending = unlink();
  expect((await start()).status).toBe(409);
  expect((await unlink()).status).toBe(409);
  logout.reject(new Error('private-refresh-token'));
  const result = await pending;
  expect(result.status).toBe(500);
  expect(await result.text()).not.toContain('private');
  expect((await start()).status).toBe(202);
});

it('aborts an active sign-in and waits for the provider on shutdown', async () => {
  const { start, shutdown, login, calls, status, provider } = fixture();
  const finish = Promise.withResolvers<void>();
  const begin = provider.login;
  provider.login = interaction => begin(interaction).finally(() => finish.promise);
  await start();
  shutdown.abort();
  expect(calls[0].signal!.aborted).toBe(true);
  let closed = false;
  const closing = login.close().then(() => { closed = true; });
  await nextTurn();
  const waited = !closed;
  finish.resolve();
  await closing;
  expect(waited).toBe(true);
  expect(await status()).toEqual(disconnected);
  expect((await start()).status).toBe(409);
});
