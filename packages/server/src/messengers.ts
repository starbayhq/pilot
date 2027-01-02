import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeError, type DirectMessenger, type OwnerNotifier, type PilotRuntime, type RoutineNotification, type RoutineNotifier } from '@starbayhq/pilot-core';
import { routineStatus } from '@starbayhq/pilot-core/contracts';
import type { createUploads } from './uploads.ts';

/** Nothing once it is sent, or a delay if the service has certainly not taken it. An error means that nobody knows. */
type Sent = Promise<void | { retryAfterMs: number }>;
type ChatLine = { title: string; state: string; url: string };
type IncomingFile = { name: string; type: string; load(): Promise<Uint8Array> };

/** What an add-on's `messenger` does for the owner who is away. */
export type Messenger = {
  name: string;
  /** Who gets the messages. Nothing while nobody is connected. */
  readonly address?: string;
  /** A chat needs the owner, or a reply that they left has ended. `state` says which, in words. */
  alert(alert: ChatLine & { tool?: string }, signal: AbortSignal): Sent;
  /** The answer to the message `id`. Without `plain` it is Markdown. `link.label` says what only Pilot shows. */
  reply?(reply: { id: string; text: string; plain?: boolean; link?: { url: string; label?: string } }, signal: AbortSignal): Sent;
  /** Where the results of routines go, if anywhere. */
  readonly channel?: string;
  routine?(result: Omit<RoutineNotification, 'status' | 'toolError'> & { status: string }, signal: AbortSignal): Sent;
  /** Runs once Pilot is ready, until `signal` ends it. */
  listen?(pilot: MessengerHost, signal: AbortSignal): Promise<void>;
};
export type MessengerHost = {
  /** Put a message of the owner into their chat. `fresh` starts a new one. Once this returns, the message is safe. */
  receive(message: { id: string; text?: string; fresh?: boolean; file?: IncomingFile }): Promise<void>;
  /** The chats that the sidebar marks, in its order. */
  chats(): Promise<ChatLine[]>;
};
type Joined = { messenger: Messenger; stop: AbortController; listening?: Promise<void>; faulty?: boolean };
/** A messenger that never answers must not keep the others waiting. */
const sendLimitMs = 60_000;
type Runtime = Pick<PilotRuntime, 'receiveDirectMessage' | 'activity'>;
type Uploads = Pick<ReturnType<typeof createUploads>, 'save' | 'prepare'>;

/** Download only when the chat needs the file, after checking for a duplicate message. */
const prepareFile = ({ save, prepare }: Uploads, { name, type, load }: IncomingFile) => async (vision: boolean) => {
  try {
    const bytes = Buffer.from(await load());
    return await prepare([(await save(encodeURIComponent(name.toWellFormed()), type, bytes)).id], vision);
  } catch (error) {
    // A full disk can have space again at the next try, and a stopped download can start again.
    if (error instanceof RuntimeError || !(error instanceof Error) || error.name === 'AbortError' || ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code!)) throw error;
    // An add-on writes its errors for the owner. Later messages must not wait for a file that nobody can read.
    throw new RuntimeError(400, Object.getPrototypeOf(error) === Error.prototype && !('code' in error) ? error.message : 'Pilot could not read this file.');
  }
};

/** The messengers of add-ons. For each kind of message, Pilot uses the first that is connected and can send it. */
export function createMessengers(chatUrl: (id: string) => string) {
  const joined = new Map<string, Joined>();
  let ready: { runtime: Runtime; uploads: Uploads } | undefined;
  const linkTo = (id: string, entry?: number) => chatUrl(id) + (entry ? '#end-' + entry : '');

  function find(part: 'address' | 'channel', method: 'alert' | 'reply' | 'routine') {
    for (const [id, entry] of joined) {
      const { messenger, stop } = entry;
      try {
        const place = messenger[method] && messenger[part];
        if (place) return { messenger, stop: stop.signal, destination: id + ':' + place };
      } catch (error) {
        // Pilot reads this every few seconds.
        if (!entry.faulty) console.warn(`Add-on ${id} could not say its ${part}. ${error instanceof Error ? error.message : error}`);
        entry.faulty = true;
      }
    }
  }
  function target<Message>(part: 'address' | 'channel', method: 'alert' | 'reply' | 'routine', send: (messenger: Messenger, message: Message, signal: AbortSignal) => Sent) {
    return {
      get name() { return find(part, method)?.messenger.name; },
      get destination() { return find(part, method)?.destination; },
      async send(message: Message, signal: AbortSignal) {
        const found = find(part, method);
        if (!found) throw Object.assign(new Error('No messenger is connected.'), { code: 'messenger_disconnected' });
        const limit = AbortSignal.any([signal, found.stop, AbortSignal.timeout(sendLimitMs)]), over = Promise.withResolvers<never>();
        limit.throwIfAborted();
        limit.addEventListener('abort', () => over.reject(limit.reason), { once: true });
        over.promise.catch(() => {}); // Nobody waits for it after an add-on that throws at once.
        const answer = await Promise.race([send(found.messenger, message, limit), over.promise]);
        // Everything else, such as the response of a service, means that it is sent.
        return answer && Number.isFinite(answer.retryAfterMs) ? { retryAfterMs: answer.retryAfterMs } : undefined;
      }
    };
  }
  const owner: OwnerNotifier = target('address', 'alert', (messenger, { conversationId, title, ended, entry, tool, workspace }, signal) => messenger.alert({
    title, url: linkTo(conversationId, entry), state: ended === 'finished' ? 'finished' : ended ? 'needs attention' : tool ? 'waiting for approval' : 'waiting for your answer',
    ...tool && { tool: tool + (workspace ? ' (' + workspace + ')' : '') }
  }, signal));
  const direct: DirectMessenger = target('address', 'reply', (messenger, { messageId, link, ...reply }, signal) => messenger.reply!({
    ...reply, id: messageId, ...link && { link: { url: linkTo(link.conversationId, link.entry), label: link.label } }
  }, signal));
  const routines: RoutineNotifier = target('channel', 'routine', (messenger, { toolError, ...run }, signal) =>
    messenger.routine!({ ...run, status: routineStatus({ ...run, toolError }) }, signal));

  async function chats() {
    const { waiting, asking, unread, running } = await ready!.runtime.activity(), lines = new Map<string, ChatLine>();
    for (const [state, rows] of Object.entries({ 'waiting for approval': waiting, 'waiting for your answer': asking,
      'needs attention': unread.filter(chat => chat.failures), 'new reply': unread, running })) {
      for (const { id, title } of rows) {
        if (lines.has(id)) continue;
        const news = unread.find(chat => chat.id === id);
        const first = news && Math.min(...[news.messageId, ...news.replies ?? [], ...news.failures ?? []].map(entry => parseInt(entry, 10)));
        lines.set(id, { title, state, url: linkTo(id, first) });
      }
    }
    return [...lines.values()];
  }
  function listen(id: string, entry: Joined) {
    const { messenger, stop } = entry;
    if (!ready || !messenger.listen) return;
    const { runtime, uploads } = ready;
    entry.listening = (async () => messenger.listen!({
      chats,
      async receive({ id: messageId, text = '', fresh, file }) {
        if (find('address', 'reply')?.messenger !== messenger) throw new Error('Another messenger is connected.');
        await runtime.receiveDirectMessage(messageId, text, file && prepareFile(uploads, file), fresh);
      }
    }, stop.signal))().catch(error => { if (!stop.signal.aborted) console.warn(`Add-on ${id} stopped listening. ${error instanceof Error ? error.message : error}`); });
  }
  /** One that ignores its signal must not keep the others waiting. */
  async function end({ stop, listening }: Joined) {
    stop.abort();
    await Promise.race([listening, delay(5000, undefined, { ref: false })]);
  }

  return {
    owner, direct, routines,
    /** The messenger of an add-on that was loaded, or nothing when it is gone. Two versions never listen at once. */
    async set(id: string, messenger?: Messenger) {
      const before = joined.get(id);
      if (before) await end(before);
      if (!messenger) return void joined.delete(id);
      const entry: Joined = { messenger, stop: new AbortController() };
      joined.set(id, entry);
      listen(id, entry);
    },
    start(runtime: Runtime, uploads: Uploads) {
      ready = { runtime, uploads };
      for (const [id, entry] of joined) listen(id, entry);
    },
    async close() { await Promise.all([...joined.values()].map(end)); }
  };
}
export type Messengers = ReturnType<typeof createMessengers>;
