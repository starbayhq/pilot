import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTelegram } from '../src/telegram-connection.ts';

const token = '123456789:AAEabcdefghijklmnopqrstuvwxyz-_12345';
const session = () => new AbortController().signal;
const chatUrl = (id: string) => 'https://pilot.example/chats/' + id;
let directory: string;
let shutdown: AbortController;
/** What the bot has received, and what Pilot has sent through it. */
let updates: { update_id: number; message: object }[];
let sent: { chat_id: number; text: string }[];
let refused: number | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pilot-telegram-'));
  shutdown = new AbortController();
  updates = [];
  sent = [];
  refused = undefined;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const [, used, method] = /\/bot([^/]+)\/(\w+)$/.exec(String(url))!;
    const input = JSON.parse(String(init!.body));
    if (used !== token) return Response.json({ ok: false }, { status: 401 });
    if (method === 'getMe') return Response.json({ ok: true, result: { username: 'my_pilot_bot' } });
    if (method === 'sendMessage') { sent.push(input); return Response.json({ ok: true }); }
    if (refused) return Response.json({ ok: false }, { status: refused });
    if (input.offset) updates = updates.filter(item => item.update_id >= input.offset);
    if (!updates.length) await new Promise(resolve => setTimeout(resolve, 10));
    init!.signal!.throwIfAborted();
    return Response.json({ ok: true, result: updates });
  }));
});
afterEach(async () => {
  shutdown.abort();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
function write(id: number, from: object, text: string) {
  updates.push({ update_id: id, message: { message_id: id, text, chat: { id: (from as { id: number }).id, type: 'private' }, from: { is_bot: false, ...from } } });
}
async function open(user?: number) {
  const telegram = createTelegram(user, chatUrl, shutdown.signal);
  await telegram.load(directory);
  const handlers = { receive: vi.fn(async (_id: number, _text: string) => {}), connected: vi.fn(async () => {}) };
  telegram.listen(handlers);
  return { telegram, ...handlers };
}

it('connects the account that opens the bot with the one-time link, keeps it across restarts and forgets it on request', async () => {
  const { telegram, receive, connected } = await open();
  const owner = session();
  expect(telegram.status(owner)).toEqual({ connected: false });
  expect(telegram.notifier.destination).toBeUndefined();
  const started = await telegram.start(owner, 'Use this token to access the HTTP API:\n' + token + '\nKeep your token secure.');
  const link = new URL(started.attempt!.url!);
  expect(link.origin + link.pathname).toBe('https://t.me/my_pilot_bot');
  expect(JSON.stringify(started)).not.toContain(token);
  // Only the session that asked gets the link.
  expect(telegram.status(session())).toEqual({ connected: false });
  const code = link.searchParams.get('start')!;
  write(1, { id: 456, username: 'stranger' }, '/start');
  write(2, { id: 456, username: 'stranger' }, '/start ' + code.slice(1));
  write(3, { id: 321, username: 'owner' }, '/start ' + code);
  await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
  const status = { connected: true, bot: 'my_pilot_bot', account: '@owner' };
  expect(telegram.status(session())).toEqual(status);
  expect(sent).toEqual([expect.objectContaining({ chat_id: 321, text: expect.stringContaining('connected to Pilot') })]);
  write(4, { id: 456, username: 'stranger' }, 'Let me in');
  write(5, { id: 321, username: 'owner' }, 'What is due?');
  await vi.waitFor(() => expect(receive.mock.calls).toEqual([[5, 'What is due?']]));

  const file = join(directory, 'telegram.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  shutdown.abort();
  await telegram.close();
  shutdown = new AbortController();
  const restarted = await open();
  expect(restarted.telegram.status(owner)).toEqual(status);
  expect(restarted.telegram.messenger.destination).toBe('telegram:dm:123456789:321');
  write(6, { id: 321 }, 'And after that?');
  await vi.waitFor(() => expect(restarted.receive.mock.calls).toEqual([[6, 'And after that?']]));

  expect(await restarted.telegram.disconnect(owner)).toEqual({ connected: false });
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(restarted.telegram.notifier.send({ conversationId: '7', title: 'Report' }, owner)).rejects.toMatchObject({ code: 'telegram_disconnected' });
  expect(sent).toHaveLength(1);
});

it('explains why a bot cannot be connected, and leaves a configured one alone', async () => {
  const { telegram } = await open();
  const owner = session();
  await expect(telegram.start(owner, 'my_pilot_bot')).rejects.toMatchObject({ status: 400 });
  await expect(telegram.start(owner, token.replace('AAE', 'BBE'))).rejects.toMatchObject({ status: 400 });
  refused = 404;
  const { attempt } = await telegram.start(owner, token);
  await vi.waitFor(() => expect(telegram.status(owner).attempt?.error).toContain('BotFather'));
  await telegram.cancel(session(), attempt!.id);
  expect(telegram.status(owner).attempt).toBeDefined();
  await telegram.cancel(owner, attempt!.id);
  expect(telegram.status(owner)).toEqual({ connected: false });

  vi.stubEnv('PILOT_TELEGRAM_BOT_TOKEN', token);
  const configured = (await open(321)).telegram;
  expect(configured.status(owner)).toMatchObject({ connected: true, managed: true });
  await expect(configured.start(owner, token)).rejects.toMatchObject({ status: 409 });
  await expect(configured.disconnect(owner)).rejects.toMatchObject({ status: 409 });
  vi.stubEnv('PILOT_TELEGRAM_BOT_TOKEN', undefined);
  expect(() => createTelegram(321, chatUrl, shutdown.signal)).toThrow('PILOT_TELEGRAM_BOT_TOKEN');
});
