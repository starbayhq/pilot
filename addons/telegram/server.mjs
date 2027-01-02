import { randomBytes, randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHtml, deliveryError, ownerChat, postRoutine, telegramBot, waitForStart } from './bot.mjs';

const linkMs = 15 * 60_000;
const refusal = status => status === 409
  ? 'Another app reads the messages of this bot. Create a bot for Pilot alone.'
  : 'Telegram no longer accepts the token of this bot. Copy the current one from BotFather.';
/** What the page shows. */
class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function parseSaved(contents) {
  let data;
  try { data = JSON.parse(contents); } catch {}
  if (typeof data?.token !== 'string' || !/^\d+:[\w-]+$/.test(data.token) || !Number.isSafeInteger(data.userId) || data.userId <= 0
      || typeof data.bot !== 'string' || typeof data.account !== 'string') {
    throw new Error('Its file telegram.json is damaged. Move that file aside, turn Telegram off and on, and connect it again.');
  }
  return data;
}

/** The owner's private chat with a bot, and a channel for the results of routines. */
export default async function telegram({ dataDir, Marked }) {
  const path = join(dataDir, 'telegram.json'), toHtml = createHtml(Marked);
  let connection, attempt, host;
  // The file and the connection change together, and one change at a time.
  let changes = Promise.resolve();
  function exclusive(change) {
    const result = changes.then(change);
    changes = result.catch(() => {});
    return result;
  }
  /** Replace the file as a whole. Nothing comes between the answer of `wanted` and the change. */
  async function save(saved, wanted = () => true) {
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(saved) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      if (!wanted()) return false;
      renameSync(temp, path);
      return true;
    } finally { await rm(temp, { force: true }); }
  }
  const connectionTo = saved => {
    const bot = telegramBot(saved.token);
    return { ...ownerChat(bot, saved.userId, toHtml), bot, saved, stop: new AbortController() };
  };
  const contents = await readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (contents !== undefined) connection = connectionTo(parseSaved(contents));

  function poll(target, offset) {
    target.polling = target.poll(host.pilot, AbortSignal.any([host.ending, target.stop.signal]), offset).then(refused => { target.refused = refused; });
  }
  /** Send with the connection of this moment, and stop when that ends. The page tells when the last message may not have arrived. */
  async function through(signal, send) {
    const target = connection;
    if (!target) throw deliveryError('telegram_disconnected');
    try {
      const retry = await send(target, AbortSignal.any([signal, target.stop.signal]));
      target.unsent = !!retry;
      return retry;
    } catch (error) { target.unsent = true; throw error; }
  }

  function status(session, url) {
    const mine = attempt?.session === session && attempt.bot ? { id: attempt.id, bot: attempt.bot, url, error: attempt.error } : undefined;
    if (!connection) return { connected: false, attempt: mine };
    const { saved: { bot, account, channel }, refused, unsent } = connection;
    return { connected: true, bot, account, channel, attempt: mine, problem: refused ? refusal(refused) : unsent
      ? 'Pilot’s last message may not have reached you. If you have blocked the bot in Telegram, unblock it. Pilot sends its alerts again until they arrive.' : undefined };
  }

  /** Check the token, then wait for the owner to open the bot with a link that only this session gets. */
  async function start(session, input) {
    if (connection) return status(session);
    // People paste the whole message from BotFather.
    const token = /\d+:[\w-]{30,}/.exec(input)?.[0];
    if (!token) throw new Refused(400, 'That is not a bot token. Copy the line from BotFather that looks like 123456789:AAE…');
    attempt?.cancel.abort();
    const { pilot, ending } = host, cancel = new AbortController();
    const signal = AbortSignal.any([session, ending, cancel.signal, AbortSignal.timeout(linkMs)]);
    const current = attempt = { id: randomUUID(), session, cancel };
    const end = () => { if (attempt === current) attempt = undefined; };
    const bot = telegramBot(token);
    let name;
    try { name = await bot.username(signal); }
    catch {
      end();
      throw new Refused(502, 'Pilot could not reach Telegram. Check the internet connection of the computer that runs Pilot, and try again.');
    }
    if (!name) {
      end();
      throw new Refused(400, 'Telegram does not accept this token. Copy it from BotFather again.');
    }
    if (attempt !== current || signal.aborted) throw new Refused(409, 'This setup has ended. Start again.');
    const code = randomBytes(24).toString('base64url');
    current.bot = name;
    current.done = (async () => {
      const { from: user, offset, refused } = await waitForStart(bot, code, signal);
      if (cancel.signal.aborted || session.aborted || ending.aborted) return end();
      if (!user) {
        current.error = refused ? refusal(refused) : 'This link has expired. Start again.';
        return;
      }
      const saved = { token, userId: user.id, bot: name, account: (user.username ? '@' + user.username : user.first_name ?? '').slice(0, 64) };
      const target = await exclusive(async () => {
        // The owner can cancel or sign out until the file is there.
        if (await save(saved, () => attempt === current && !session.aborted)) return connection = connectionTo(saved);
      });
      end();
      if (!target) return;
      poll(target, offset);
      await through(target.stop.signal, (to, signal) => to.say('This chat is connected to Pilot.\n\nPilot writes here when a chat needs you, '
        + 'or when a reply that you left has ended. You can also send a question. /help shows what else you can do.', signal)).catch(() => {});
    })().catch(() => { current.error ??= 'Pilot could not save the connection. Check the storage of the computer that runs Pilot, and try again.'; });
    return status(session, 'https://t.me/' + name + '?start=' + code);
  }
  async function cancel(session) {
    if (attempt?.session !== session) return;
    const { done, cancel } = attempt;
    attempt = undefined;
    cancel.abort();
    await done;
  }
  const disconnect = () => exclusive(async () => {
    await rm(path, { force: true });
    const former = connection;
    connection = undefined;
    former?.stop.abort();
    await former?.polling;
    void former?.removeMenu(host.ending);
  });
  /** Post there once, so that the owner sees at once whether the bot may. */
  const setChannel = input => exclusive(async () => {
    if (!connection) throw new Refused(409, 'Connect Telegram first.');
    const channel = input.trim().replace(/^(?:https:\/\/)?t\.me\/(?=\w+$)/, '@') || undefined;
    if (channel && !/^(?:@\w+|-[1-9]\d*)$/.test(channel)) throw new Refused(400, 'Enter the name of the channel, such as @my_channel, or its number, such as -1001234567890.');
    if (channel && channel !== connection.saved.channel) {
      const taken = await connection.bot.send(channel, 'Pilot posts the results of routines here.', connection.stop.signal).then(retry => !retry, () => false);
      if (!taken) throw new Refused(400, 'Pilot could not post there. Check the name, and add your bot to the channel as an administrator who can post messages.');
    }
    const saved = { ...connection.saved, channel };
    await save(saved);
    connection.saved = saved;
  });

  return {
    messenger: {
      name: 'Telegram',
      get address() { return connection?.address; },
      get channel() { return connection?.saved.channel; },
      reply: (reply, signal) => through(signal, (to, signal) => to.reply(reply, signal)),
      alert: (alert, signal) => through(signal, (to, signal) => to.alert(alert, signal)),
      routine: (run, signal) => postRoutine(connection.bot, connection.saved.channel, run, toHtml, AbortSignal.any([signal, connection.stop.signal])),
      async listen(pilot, ending) {
        host = { pilot, ending };
        if (connection) poll(connection);
        await new Promise(resolve => ending.addEventListener('abort', resolve, { once: true }));
        await attempt?.done;
        await connection?.polling;
      }
    },
    async fetch(request, path, { session, confirm }) {
      const action = request.method + ' ' + path;
      if (action === 'GET /status') return Response.json(status(session));
      try {
        if (!host || host.ending.aborted) throw new Refused(503, 'Pilot is starting or shutting down.');
        if (action === 'DELETE /attempt') await cancel(session);
        else if (action === 'DELETE /connection') await disconnect();
        else {
          const { value } = await request.json().catch(() => ({}));
          if (typeof value !== 'string' || value.length > 4096) throw new Refused(400, 'Invalid request.');
          // Whoever holds the account can give Pilot tasks.
          confirm();
          if (action === 'PUT /connection') return Response.json(await start(session, value));
          if (action !== 'PUT /channel') return new Response(null, { status: 404 });
          await setChannel(value);
        }
        return Response.json(status(session));
      } catch (error) {
        if (error instanceof Refused) return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    }
  };
}
