import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import type { PilotRuntime } from '@starbayhq/pilot-core';
import type { ConversationActivity, ConversationSummary } from '@starbayhq/pilot-core/contracts';
import * as privateFile from '../src/private-file.ts';
import { createTelegram } from '../src/telegram-connection.ts';
import { createUploads } from '../src/uploads.ts';

const token = '123456789:AAEabcdefghijklmnopqrstuvwxyz-_12345';
const session = () => new AbortController().signal;
const chatUrl = (id: string) => 'https://pilot.example/chats/' + id;
let directory: string;
let shutdown: AbortController;
/** What the bot has received, and what Pilot has sent through it. */
const files = new Map<string, Buffer>();
let updates: { update_id: number; message: object }[];
let sent: { chat_id: number; text: string }[];
let refused: number | undefined;
/** The owner has blocked the bot. */
let blocked: boolean;
/** Telegram takes a message and does not answer. */
let silent: boolean;
/** The requests for the bot's menu. */
let menus: string[];
let menuStatus: number;
/** The messages that show at once that Pilot has them. */
let seen: number[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pilot-telegram-'));
  shutdown = new AbortController();
  files.clear();
  updates = [];
  sent = [];
  refused = undefined;
  blocked = false;
  silent = false;
  menus = [];
  menuStatus = 200;
  seen = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const [, used, method] = /\/bot([^/]+)\/(\w+)$/.exec(String(url))!;
    if (used !== token) return Response.json({ ok: false }, { status: 401 });
    if (String(url).includes('/file/bot')) return new Response(new Uint8Array(files.get(method!)!));
    const input = JSON.parse(String(init!.body));
    if (method === 'getFile') return Response.json(files.has(input.file_id) ? { result: { file_path: input.file_id } } : {});
    if (method === 'getMe') return Response.json({ ok: true, result: { username: 'my_pilot_bot' } });
    if (method === 'sendMessage') {
      if (blocked) return Response.json({ ok: false }, { status: 403 });
      sent.push(input);
      if (silent) await new Promise((_, reject) => { init!.signal!.addEventListener('abort', reject); });
      return Response.json({ ok: true });
    }
    if (method === 'setMessageReaction') {
      seen.push(input.message_id);
      return Response.json({ ok: true });
    }
    if (/^(?:set|delete)/.test(method)) {
      menus.push(method);
      return Response.json({ ok: menuStatus === 200 }, { status: menuStatus });
    }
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
const quiet: ConversationActivity = { waiting: [], asking: [], running: [], unread: [] };
async function open(user?: number, activity = quiet) {
  const telegram = createTelegram(user, chatUrl, shutdown.signal);
  await telegram.load(directory);
  const receive = vi.fn<PilotRuntime['receiveDirectMessage']>(async () => {}), connecting = vi.fn(async (_destination: string) => {});
  telegram.listen({ receiveDirectMessage: receive, activity: async () => activity, connectAlerts: connecting }, createUploads(directory));
  return { telegram, receive, connecting };
}

it('connects the account that opens the bot with the one-time link, keeps it across restarts and forgets it on request', async () => {
  const { telegram, receive, connecting } = await open();
  const owner = session();
  expect(telegram.status(owner)).toEqual({ connected: false });
  expect(telegram.notifier.destination).toBeUndefined();
  const started = await telegram.start(owner, 'Use this token to access the HTTP API:\n' + token + '\nKeep your token secure.');
  const link = new URL(started.attempt!.url!);
  expect(link.origin + link.pathname).toBe('https://t.me/my_pilot_bot');
  expect(JSON.stringify(started)).not.toContain(token);
  expect(telegram.status(owner)).toEqual({ connected: false, attempt: { id: started.attempt!.id, bot: 'my_pilot_bot' } });
  expect(telegram.status(session())).toEqual({ connected: false });
  const code = link.searchParams.get('start')!;
  expect(menus).toEqual([]);
  write(1, { id: 456, username: 'stranger' }, '/start');
  write(2, { id: 456, username: 'stranger' }, '/start ' + code.slice(1));
  write(3, { id: 321, username: 'owner' }, '/start ' + code);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(connecting).toHaveBeenCalledExactlyOnceWith('telegram:dm:123456789:321');
  const status = { connected: true, bot: 'my_pilot_bot', account: '@owner' };
  expect(telegram.status(session())).toEqual(status);
  expect(sent).toEqual([expect.objectContaining({ chat_id: 321, text: expect.stringContaining('connected to Pilot') })]);
  write(4, { id: 456, username: 'stranger' }, 'Let me in');
  write(5, { id: 321, username: 'owner' }, 'What is due?');
  await vi.waitFor(() => expect(receive.mock.calls).toEqual([[5, 'What is due?', undefined, false]]));
  expect(menus).toEqual(['setMyCommands', 'setChatMenuButton']);

  const file = join(directory, 'telegram.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  shutdown.abort();
  await telegram.close();
  shutdown = new AbortController();
  const restarted = await open();
  expect(restarted.telegram.status(owner)).toEqual(status);
  expect(restarted.telegram.messenger.destination).toBe('telegram:dm:123456789:321');
  write(6, { id: 321 }, 'And after that?');
  await vi.waitFor(() => expect(restarted.receive.mock.calls).toEqual([[6, 'And after that?', undefined, false]]));

  const alert = { conversationId: '7', title: 'Report' };
  blocked = true;
  await expect(restarted.telegram.notifier.send(alert, owner)).rejects.toMatchObject({ code: 'telegram_403' });
  expect(restarted.telegram.status(owner).problem).toContain('may not have reached you');
  blocked = false;
  await restarted.telegram.notifier.send(alert, owner);
  expect(restarted.telegram.status(owner)).toEqual(status);
  await restarted.telegram.messenger.send({ messageId: 6, text: '**Report**.pdf', plain: true }, owner);
  expect(sent.at(-1)).toMatchObject({ text: '**Report**.pdf' });

  silent = true;
  const unanswered = expect(restarted.telegram.notifier.send(alert, owner)).rejects.toThrow();
  menus = [];
  expect(await restarted.telegram.disconnect(owner)).toEqual({ connected: false });
  await unanswered;
  expect(menus).toEqual(['deleteMyCommands', 'setChatMenuButton']);
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(restarted.telegram.notifier.send(alert, owner)).rejects.toMatchObject({ code: 'telegram_disconnected' });
  expect(sent).toHaveLength(4);
});

it.each(['cancels', 'signs out', 'starts again'])('forgets an account when the owner %s while it is being saved', async how => {
  const { telegram, receive } = await open();
  const signedIn = new AbortController();
  const link = async (owner: AbortSignal) => {
    const { attempt } = await telegram.start(owner, token);
    return { id: attempt!.id, message: '/start ' + new URL(attempt!.url!).searchParams.get('start') };
  };
  const first = await link(signedIn.signal);
  const saving = Promise.withResolvers<void>(), written = Promise.withResolvers<void>(), replaced = Promise.withResolvers<boolean>();
  const replace = privateFile.replacePrivateFile;
  using _file = vi.spyOn(privateFile, 'replacePrivateFile').mockImplementationOnce(async (...args) => {
    saving.resolve();
    await written.promise;
    const result = replace(...args);
    replaced.resolve(result);
    return result;
  });
  write(1, { id: 456, username: 'first' }, first.message);
  await saving.promise;
  const owner = session();
  if (how === 'starts again') {
    write(2, { id: 321, username: 'second' }, (await link(owner)).message);
    written.resolve();
    await vi.waitFor(() => expect(telegram.status(owner)).toMatchObject({ connected: true, account: '@second' }));
    expect(telegram.messenger.destination).toBe('telegram:dm:123456789:321');
    expect(JSON.parse(await readFile(join(directory, 'telegram.json'), 'utf8'))).toMatchObject({ userId: 321 });
    write(3, { id: 456 }, 'Is this still mine?');
    write(4, { id: 321 }, 'And mine?');
    await vi.waitFor(() => expect(receive.mock.calls).toEqual([[4, 'And mine?', undefined, false]]));
  } else {
    const cancelled = how === 'cancels' ? telegram.cancel(signedIn.signal, first.id) : signedIn.abort();
    written.resolve();
    expect(await replaced.promise).toBe(false);
    await cancelled;
    await expect(readFile(join(directory, 'telegram.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(telegram.status(owner)).toEqual({ connected: false });
  }
  await telegram.disconnect(owner);
  expect(sent.map(message => message.chat_id)).toEqual(how === 'starts again' ? [321] : []);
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

it('waits for admission before downloading a file and reports broken files to the chat', async () => {
  vi.stubEnv('PILOT_TELEGRAM_BOT_TOKEN', token);
  const { receive } = await open(321);
  for (const [index, file_id] of ['image', 'broken', 'pdf', 'gone'].entries()) {
    const id = index + 1;
    updates.push({ update_id: id, message: { message_id: id, chat: { id: 321, type: 'private' }, from: { id: 321, is_bot: false },
      document: { file_id, file_name: 'Bill \ud800.png', mime_type: file_id === 'pdf' ? 'application/pdf' : 'image/png' } } });
  }
  await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(4));
  const [image, broken, pdf, gone] = receive.mock.calls.map(([, , prepare]) => prepare!);
  const png = createCanvas(2, 2).toBuffer('image/png');
  files.set('image', png).set('broken', png.subarray(0, 40)).set('pdf', Buffer.from('%PDF-1.7 broken'));
  expect(await image!(true)).toMatchObject([{ name: 'Bill \ufffd.png', mimeType: 'image/png', parts: [{ type: 'text' }, { type: 'image' }] }]);
  await expect(broken!(true)).rejects.toMatchObject({ status: 400 });
  await expect(pdf!(true)).rejects.toMatchObject({ status: 400 });
  await expect(gone!(true)).rejects.toMatchObject({ status: 502 });
});

it('answers commands without the model, and works on when Telegram refuses the menu', async () => {
  vi.stubEnv('PILOT_TELEGRAM_BOT_TOKEN', token);
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  menuStatus = 429;
  const chat = (id: number, title: string) => ({ id: String(id), title }) as ConversationSummary;
  const report = chat(8, 'Report'), backup = chat(9, 'Backup');
  const { receive } = await open(321, {
    waiting: [chat(7, 'Release')], asking: [chat(6, 'Trip')], running: [report, backup, chat(10, 'Research'), chat(11, 'Export')],
    unread: [{ ...report, messageId: '45.0', replies: ['42.0', '45.0'] }, { ...backup, messageId: '51.0', failures: ['51.0'] }]
  });
  write(1, { id: 321 }, '/status@my_pilot_bot');
  write(2, { id: 321 }, '/help');
  write(3, { id: 321 }, '/start');
  write(4, { id: 321 }, '/model gpt');
  write(5, { id: 456 }, '/status');
  write(6, { id: 321 }, '/var/log is full. Why?');
  write(7, { id: 321 }, '/new');
  write(8, { id: 321 }, ' /new@my_pilot_bot What is due?');
  write(9, { id: 321 }, '/news');
  await vi.waitFor(() => expect(sent).toHaveLength(5));
  expect(receive.mock.calls).toEqual([
    [6, '/var/log is full. Why?', undefined, false], [7, '', undefined, true], [8, 'What is due?', undefined, true]
  ]);
  expect(sent.map(({ chat_id, text }) => [chat_id, text])).toEqual([
    [321, ['Release · waiting for approval\nhttps://pilot.example/chats/7', 'Trip · waiting for your answer\nhttps://pilot.example/chats/6',
      'Backup · needs attention\nhttps://pilot.example/chats/9#end-51', 'Report · new reply\nhttps://pilot.example/chats/8#end-42',
      'Research · running\nhttps://pilot.example/chats/10', 'And 1 more in Pilot.'].join('\n\n')],
    [321, expect.stringMatching(/^Send your question as text[^]*\/new · [^]*\/status · [^]*\/help · /)], [321, sent[1]?.text],
    [321, expect.stringContaining('doesn’t know this command')], [321, sent[3]?.text]
  ]);
  expect(warn.mock.calls).toEqual([['{"event":"telegram_menu_failed"}']]);
  await vi.waitFor(() => expect(seen).toEqual([6, 7, 8]));
});
