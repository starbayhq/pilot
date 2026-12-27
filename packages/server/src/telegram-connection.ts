import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { obj } from '@earendil-works/pi-schema';
import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { RuntimeError, type DirectMessenger, type OwnerNotifier, type PilotRuntime } from '@starbayhq/pilot-core';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';
import { telegramHtml } from './telegram-format.ts';
import type { createUploads } from './uploads.ts';
import { commandAnswer, configuredBot, deliveryError, newChat, telegramBot, telegramOwner, waitForStart, type IncomingFile } from './telegram.ts';
import { body, boundedText, compileRequest } from './request.ts';

const linkMs = 15 * 60_000;
const botToken = compileRequest(obj({ token: boundedText(1, 4096) }));
const refusal = (status: number) => status === 409
  ? 'Another app reads the messages of this bot. Create a bot for Pilot alone.'
  : 'Telegram no longer accepts the token of this bot. Copy the current one from BotFather.';

type Saved = { token: string; userId: number; bot: string; account: string };
type Connection = ReturnType<typeof telegramOwner> & { bot?: string; account?: string; stop: AbortController; polling?: Promise<void>; refused?: number; unsent?: boolean };
type Attempt = { id: string; owner: AbortSignal; cancel: AbortController; bot?: string; error?: string; done?: Promise<void> };
type DirectChat = Pick<PilotRuntime, 'receiveDirectMessage' | 'activity' | 'connectAlerts'>;
type Uploads = Pick<ReturnType<typeof createUploads>, 'save' | 'prepare'>;
export type Telegram = ReturnType<typeof createTelegram>;

/** Download only when the chat needs the file, after checking for a duplicate message. */
const prepareTelegramFile = ({ save, prepare }: Uploads, { name, type, load }: IncomingFile) => async (vision: boolean) => {
  const bytes = await load();
  try { return await prepare([(await save(encodeURIComponent(name.toWellFormed()), type, bytes)).id], vision); }
  catch (error) {
    // A full disk can have space again at the next try. Later messages must not wait for anything else.
    throw error instanceof RuntimeError || ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code!) ? error
      : new RuntimeError(400, 'Pilot could not read this file.');
  }
};

function parseSaved(contents: string): Saved {
  let data: Partial<Saved> | undefined;
  try { data = JSON.parse(contents); } catch {}
  if (typeof data?.token !== 'string' || !/^\d+:[\w-]+$/.test(data.token) || !Number.isSafeInteger(data.userId) || data.userId! <= 0
      || typeof data.bot !== 'string' || typeof data.account !== 'string') {
    throw new Error('Invalid telegram.json file. Move it aside while Pilot is stopped, then connect Telegram again.');
  }
  return data as Saved;
}

/** The owner's private chat with a bot, from the server configuration or connected in Settings while Pilot runs. */
export function createTelegram(configuredUser: number | undefined, chatUrl: (id: string) => string, shutdown: AbortSignal) {
  const managed = configuredUser !== undefined;
  let path: string | undefined;
  let connection: Connection | undefined;
  let attempt: Attempt | undefined;
  let handlers: { runtime: DirectChat; uploads: Uploads } | undefined;
  // The file and the connection change together, and one change at a time.
  let changes: Promise<unknown> = Promise.resolve();
  function exclusive<T>(change: () => Promise<T>) {
    const result = changes.then(change);
    changes = result.catch(() => {});
    return result;
  }
  if (managed) connection = { ...telegramOwner(configuredBot(), configuredUser, chatUrl), stop: new AbortController() };

  function connectionTo({ token, userId, bot, account }: Saved): Connection {
    return { ...telegramOwner(telegramBot(token), userId, chatUrl), bot, account, stop: new AbortController() };
  }
  function poll(target: Connection, offset?: number) {
    if (!handlers) return;
    const { runtime, uploads } = handlers;
    const signal = AbortSignal.any([shutdown, target.stop.signal]);
    target.polling = target.poll(async (messageId, text, file) => {
      const question = newChat(text), fresh = question !== undefined;
      const answer = !file && !fresh && await commandAnswer(text, runtime.activity, chatUrl);
      if (!answer) {
        await runtime.receiveDirectMessage(messageId, question ?? text, file && prepareTelegramFile(uploads, file), fresh);
        return void target.seen(messageId, signal).catch(() => {});
      }
      // If this answer gets lost, the owner can send the command again.
      await through(signal, (to, signal) => to.say(answer, signal, messageId)).catch(() => {});
    }, signal, offset)
      .then(refused => { target.refused = refused; });
  }
  /** Send with the connection of this moment, and stop when that ends. Settings tells when the last message may not have arrived. */
  async function through<T>(signal: AbortSignal, send: (target: Connection, signal: AbortSignal) => Promise<T>) {
    const target = connection;
    if (!target) throw deliveryError('telegram_disconnected');
    try {
      const refusal = await send(target, AbortSignal.any([signal, target.stop.signal]));
      target.unsent = !!refusal;
      return refusal;
    } catch (error) { target.unsent = true; throw error; }
  }

  function status(owner: AbortSignal, url?: string) {
    const mine = attempt?.owner === owner ? attempt : undefined;
    return {
      connected: !!connection, ...(managed && { managed }),
      ...(connection?.bot && { bot: connection.bot, account: connection.account }),
      ...(connection?.refused ? { problem: refusal(connection.refused) } : connection?.unsent && {
        problem: 'Pilot’s last message may not have reached you. If you have blocked the bot in Telegram, unblock it. Pilot sends its alerts again until they arrive.'
      }),
      ...(mine?.bot && { attempt: { id: mine.id, bot: mine.bot, ...(url && { url }), error: mine.error } })
    };
  }
  function editable() {
    if (managed) throw new HTTPException(409, { message: 'Telegram is set up in the server configuration.' });
    if (!path || !handlers || shutdown.aborted) throw new HTTPException(503, { message: 'Pilot is starting or shutting down.' });
    return { file: path, handlers };
  }

  /** Check the token, then wait for the owner to open the bot with a link that only this session gets. */
  async function start(owner: AbortSignal, input: string) {
    const { file, handlers } = editable();
    if (connection) return status(owner);
    // People paste the whole message from BotFather.
    const token = /\d+:[\w-]{30,}/.exec(input)?.[0];
    if (!token) throw new HTTPException(400, { message: 'That is not a bot token. Copy the line from BotFather that looks like 123456789:AAE…' });
    attempt?.cancel.abort();
    const cancel = new AbortController();
    const signal = AbortSignal.any([owner, shutdown, cancel.signal, AbortSignal.timeout(linkMs)]);
    const current: Attempt = { id: randomUUID(), owner, cancel };
    attempt = current;
    const end = () => { if (attempt === current) attempt = undefined; };
    const bot = telegramBot(token);
    let name: string | undefined;
    try { name = await bot.username(signal); }
    catch {
      end();
      throw new HTTPException(502, { message: 'Pilot could not reach Telegram. Check the internet connection of the server and try again.' });
    }
    if (!name) {
      end();
      throw new HTTPException(400, { message: 'Telegram does not accept this token. Copy it from BotFather again.' });
    }
    if (attempt !== current || signal.aborted) throw new HTTPException(409, { message: 'This setup has ended. Start again.' });
    const code = randomBytes(24).toString('base64url');
    current.bot = name;
    current.done = (async () => {
      const { from: user, offset, refused } = await waitForStart(bot, code, signal);
      if (cancel.signal.aborted || owner.aborted || shutdown.aborted) return end();
      if (!user) {
        current.error = refused ? refusal(refused) : 'This link has expired. Start again.';
        return;
      }
      const saved = { token, userId: user.id, bot: name, account: (user.username ? '@' + user.username : user.first_name ?? '').slice(0, 64) };
      const target = await exclusive(async () => {
        const over = () => attempt !== current || owner.aborted;
        if (over()) return;
        // The owner can cancel or sign out until the file is there.
        if (!await replacePrivateFile(file, JSON.stringify(saved) + '\n', () => !over())) return;
        const target = connectionTo(saved);
        try { await handlers.runtime.connectAlerts(target.destination); }
        catch (error) { await rm(file, { force: true }); throw error; }
        return connection = target;
      });
      end();
      if (!target) return;
      poll(target, offset);
      await through(target.stop.signal, (to, signal) => to.say('This chat is connected to Pilot.\n\nPilot writes here when a chat needs you, '
        + 'or when a reply that you left has ended. You can also send a question. /help shows what else you can do.', signal)).catch(() => {});
    })().catch(() => { current.error ??= 'Pilot could not save the connection. Check the storage of the server and try again.'; });
    return status(owner, 'https://t.me/' + name + '?start=' + code);
  }
  async function cancel(owner: AbortSignal, id: string) {
    if (attempt?.owner !== owner || attempt.id !== id) return;
    const { done, cancel } = attempt;
    attempt = undefined;
    cancel.abort();
    await done;
  }
  async function disconnect(owner: AbortSignal) {
    const { file } = editable();
    await exclusive(async () => {
      await rm(file, { force: true });
      const former = connection;
      connection = undefined;
      former?.stop.abort();
      await former?.polling;
      void former?.removeMenu(shutdown);
    });
    return status(owner);
  }

  const messenger: DirectMessenger = {
    get destination() { return connection?.destination; },
    send: ({ text, messageId, plain, link }, signal) =>
      through(signal, (target, signal) => target.say(text, signal, messageId, plain ? undefined : telegramHtml(text), link))
  };
  const notifier: OwnerNotifier = {
    get destination() { return connection?.destination; },
    send: (alert, signal) => through(signal, (target, signal) => target.alert(alert, signal))
  };
  return {
    messenger, notifier, status, start, cancel, disconnect,
    /** Read the saved connection. Call it with the data directory's lock, before saved deliveries go on. */
    async load(dataDir: string) {
      path = join(dataDir, 'telegram.json');
      if (managed) return;
      const contents = await readPrivateFile(path, 4096).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (contents !== undefined) connection = connectionTo(parseSaved(contents));
    },
    listen(runtime: DirectChat, uploads: Uploads) {
      handlers = { runtime, uploads };
      if (connection) poll(connection);
    },
    async close() {
      attempt?.cancel.abort();
      await attempt?.done;
      await connection?.polling;
    }
  };
}

export function mountTelegram(api: Hono, telegram: Telegram, session: (c: Context) => AbortSignal, confirm?: (c: Context) => void) {
  api.get('/telegram', c => c.json(telegram.status(session(c))));
  api.post('/telegram/connection', async c => {
    const { token } = await body(c, botToken);
    const owner = session(c);
    if (confirm && !telegram.status(owner).managed) confirm(c);
    return c.json(await telegram.start(owner, token), 202);
  });
  api.delete('/telegram/connection', async c => c.json(await telegram.disconnect(session(c))));
  api.delete('/telegram/attempts/:id', async c => {
    await telegram.cancel(session(c), c.req.param('id'));
    return c.json({ ok: true });
  });
}
