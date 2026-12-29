import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OAuthCredential } from '@earendil-works/pi-ai';
import { ChatGPTStore, PilotCredentials } from '../src/credentials.ts';

const grok: OAuthCredential = { type: 'oauth', access: 'grok-access', refresh: 'grok-refresh', expires: 1 };
const rotated = { ...grok, access: 'next-access', refresh: 'next-refresh', expires: 2 };
const openai = { ...grok, access: 'other-access', refresh: 'other-refresh', pilotModels: [], pilotModelsFetchedAt: 0 };
let dir: string, file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pilot-grok-'));
  file = join(dir, 'grok-auth.json');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('keeps both accounts separate and leaves the ChatGPT file alone in explicit API mode', async () => {
  const chatgpt = new ChatGPTStore(dir);
  const store = new PilotCredentials(dir, chatgpt);
  expect(store.grokConnected).toBe(false);
  await store.modify('openai', async () => openai);
  await store.modify('xai', async () => grok);
  expect(await chatgpt.read('openai')).toEqual(openai);
  expect(await store.list()).toEqual([{ providerId: 'openai', type: 'oauth' }, { providerId: 'xai', type: 'oauth' }]);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readFile(file, 'utf8')).not.toContain(openai.refresh);
  const other = join(dir, 'chatgpt-auth.json');
  await chmod(other, 0o644);
  const keyed = new PilotCredentials(dir);
  expect(keyed.grokConnected).toBe(true);
  expect(await keyed.read('xai')).toEqual(grok);
  expect(await keyed.read('openai')).toBeUndefined();
  expect(await keyed.list()).toEqual([{ providerId: 'xai', type: 'oauth' }]);
  await expect(keyed.modify('openai', async () => openai)).rejects.toThrow(/Unsupported/);
  await keyed.delete('openai');
  await chmod(other, 0o600);
  const restarted = new PilotCredentials(dir, new ChatGPTStore(dir));
  expect(await restarted.read('openai')).toEqual(openai);
  await restarted.delete('openai');
  expect(await restarted.list()).toEqual([{ providerId: 'xai', type: 'oauth' }]);
  expect(await restarted.read('xai')).toEqual(grok);
});

it('serializes rotations and hides the grant immediately while logout waits for the last write', async () => {
  const store = new PilotCredentials(dir);
  await store.modify('xai', async () => grok);
  const rotation = Promise.withResolvers<OAuthCredential>();
  const first = store.modify('xai', () => rotation.promise);
  const cancelled = store.delete('xai', { signal: AbortSignal.abort() });
  expect(store.grokConnected).toBe(true);
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  const second = store.modify('xai', async current => {
    expect(current).toEqual(rotated);
    expect(await new PilotCredentials(dir).read('xai')).toEqual(rotated);
    return undefined;
  });
  const logout = Promise.all([store.delete('xai'), store.delete('xai')]);
  const drained = vi.fn();
  const drain = store.drain().then(drained);
  expect(store.grokDisconnecting).toBe(true);
  expect(store.grokConnected).toBe(false);
  expect(await store.read('xai')).toBeUndefined();
  expect(await store.list()).toEqual([]);
  expect(drained).not.toHaveBeenCalled();
  rotation.resolve(rotated);
  await first;
  expect(await second).toEqual(rotated);
  await drain;
  expect(new PilotCredentials(dir).grokConnected).toBe(false);
  await logout;
  expect(store.grokDisconnecting).toBe(false);
});

it('discards cancelled writes, skips cancelled callbacks and drains both independent queues', async () => {
  const store = new PilotCredentials(dir, new ChatGPTStore(dir));
  const blocked = Promise.withResolvers<OAuthCredential>();
  const pending = store.modify('openai', () => blocked.promise);
  await store.modify('xai', async () => grok);
  const controller = new AbortController();
  const cancelled = store.modify('xai', async () => {
    controller.abort();
    return rotated;
  }, controller);
  const skipped = vi.fn(async () => rotated);
  const queued = store.modify('xai', skipped, controller);
  const logout = store.delete('xai', controller);
  const draining = vi.fn();
  const drain = store.drain().then(draining);
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  expect(skipped).not.toHaveBeenCalled();
  await expect(logout).rejects.toMatchObject({ name: 'AbortError' });
  expect(store.grokConnected).toBe(true);
  expect(await new PilotCredentials(dir).read('xai')).toEqual(grok);
  expect(draining).not.toHaveBeenCalled();
  blocked.resolve(openai);
  await drain;
  await pending;
  expect(await store.read('openai')).toEqual(openai);
  await store.modify('xai', async () => rotated);
  expect(await store.read('xai')).toEqual(rotated);
});

it('rejects non-OAuth, malformed and oversized replacements without losing the saved grant', async () => {
  const store = new PilotCredentials(dir);
  await store.modify('xai', async () => grok);
  await expect(store.modify('xai', async () => ({ type: 'api_key', key: 'unused' }))).rejects.toThrow(/Invalid Grok/);
  await expect(store.modify('xai', async () => ({ ...grok, refresh: '' }))).rejects.toThrow(/Invalid Grok/);
  await expect(store.modify('xai', async () => ({ ...grok, access: 'a'.repeat(1_048_576) }))).rejects.toThrow(/size limit/);
  expect(await new PilotCredentials(dir).read('xai')).toEqual(grok);
});

it('refuses malformed, public, linked and oversized files on restart', async () => {
  const open = () => new PilotCredentials(dir);
  await writeFile(file, '{', { mode: 0o600 });
  expect(open).toThrow(/unreadable/);
  await writeFile(file, JSON.stringify({ ...grok, expires: 'invalid' }));
  expect(open).toThrow(/invalid data/);
  await writeFile(file, ' '.repeat(1_048_577));
  expect(open).toThrow(/private regular file/);
  await writeFile(file, JSON.stringify(grok));
  await chmod(file, 0o644);
  expect(open).toThrow(/private regular file/);
  await chmod(file, 0o600);
  const other = join(dir, 'other');
  await link(file, other);
  expect(open).toThrow(/private regular file/);
  await rm(file);
  await symlink(other, file);
  expect(open).toThrow(/Cannot open/);
});
