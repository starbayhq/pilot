import { defineDoc, LiveDoc, type ConversationId, type EntryId, type EntryRecord, type SubmissionId, type SubmissionRecord, type Tx } from '@earendil-works/pi-durable';
import { Chat, latestEntry } from './chat.ts';
import { readAssistant } from './message-delivery.ts';
import { messages } from './view.ts';

/**
 * How a prompt ended: its entry `to`, and `entry`, the last message of the reply or of the attempt that `failed`. `posted`
 * marks one that goes to the channel for routines, and `told` one that an alert has covered.
 */
type Outcome = { to: EntryId | 0; entry: EntryId; failed?: true; posted?: true; told?: true };
/**
 * A chat with something that the owner has not seen.
 * - `run`: the newest prompt and what steered it, as long as nobody has asked how they went.
 * - `posted`: those of `run` whose result goes to the channel for routines.
 * - `ended`: how the prompts before went, by their last message. A routine's reply that was cut off has failed.
 * - `failed`: the messages about routines that could not start, oldest first. They have no run.
 * - `noted`: when Pilot noticed the newest result, which is its `entry`.
 * - `news`: what alerts say about the chat. `next` is what the owner has yet to hear. `said` lasts until they look at the
 *   chat, and `failed` is the last entry of `failed` that they have heard about.
 */
type Result = {
  id: ConversationId; run: SubmissionId[]; posted?: SubmissionId[]; ended: Outcome[]; failed: EntryId[];
  noted?: { entry: EntryId; at: number }; news?: { next?: { ended: Ended; since: number }; said?: Ended; failed?: EntryId };
};
export type Ended = 'finished' | 'failed';

// A prompt adds its chat in the commit that admits it, so its result counts even if no browser was open or Pilot
// restarted before the run ended.
const UnreadResults = defineDoc<{ chats: Result[] }>({
  kind: 'pilot.unread-results', scope: 'session', version: 3, initial: () => ({ chats: [] }), checkpointWhen: () => true,
  // No release had an earlier version.
  migrate: () => ({ chats: [] })
});
// Every browser polls the list. The oldest results leave it first, and replies before failures.
const unreadLimit = 100;
// In one chat. It has as many routines, and each of them adds one failure until the owner has seen it.
const chatLimit = 50;

const row = (chats: Result[], id: ConversationId) => chats.find(item => item.id === id);
/** Pi numbers entries in order, so the highest one is the newest. */
const newest = ({ ended, failed }: Result) => Math.max(ended.at(-1)?.entry ?? 0, failed.at(-1) ?? 0) as EntryId;
const oldest = ({ ended, failed }: Result) => Math.min(ended[0]?.entry ?? Infinity, failed[0] ?? Infinity);
const hasFailed = ({ ended, failed }: Result) => failed.length > 0 || ended.some(outcome => outcome.failed);
function add(item: Result, found: Outcome[]) {
  // Steering shares its answer with the prompt that it joined, whose own can come back from Telegram later.
  const fresh = found.filter(({ entry, failed }) => !item.ended.some(outcome => outcome.entry === entry && outcome.failed === failed));
  item.ended = [...item.ended, ...fresh].sort((a, b) => a.entry - b.entry);
  while (item.ended.length > chatLimit) item.ended.splice(Math.max(0, item.ended.findIndex(outcome => !outcome.failed)), 1);
}

/**
 * Record how each prompt went that has ended, which its receipt tells. One that the owner stopped, one that ended in the
 * archive and steering that was withdrawn add nothing.
 */
async function settle(tx: Tx, item: Result & { reply?: Outcome; lost?: Outcome }) {
  item.ended ??= [];
  const { reply, lost } = item;
  // Earlier versions kept only the newest reply and the newest failure.
  if (reply || lost) {
    add(item, [...(lost ? [{ ...lost, failed: true as const }] : []), ...(reply ? [reply] : [])]);
    delete item.reply;
    delete item.lost;
  }
  if (!item.run.length) return;
  const { run } = await tx.doc(LiveDoc, item.id);
  // The answer is saved, but the chat is still working.
  if (run?.afterRun) return;
  const receipts: SubmissionRecord[] = [];
  for (const id of item.run) {
    const receipt = await tx.submission(id);
    if (receipt) receipts.push(receipt);
  }
  const ended = receipts.filter(({ status }) => !run || (status !== 'queued' && status !== 'placed'));
  if (!ended.length) return;
  item.run = receipts.filter(receipt => !ended.includes(receipt)).map(receipt => receipt.id);
  const posted = [...item.posted ?? []];
  if (!item.run.length) delete item.posted;
  const { archived, timeLimit, interactive } = await tx.doc(Chat, item.id);
  if (archived) {
    item.ended = [];
    item.failed = [];
    return;
  }
  const found: Outcome[] = [];
  const wanted = (entry: EntryRecord) => messages([entry]).length > 0;
  let maxEntryId: EntryId | undefined, read: EntryId | undefined;
  // The newest first. What a prompt left ends where the next one begins.
  for (const { id, entry: to, answer, reason } of receipts.toSorted((a, b) => (b.entry ?? Infinity) - (a.entry ?? Infinity))) {
    const range = { minEntryId: to, maxEntryId, wanted };
    const ended = (to: EntryId, entry: EntryId, failed: boolean): Outcome =>
      ({ to, entry, ...(failed && { failed }), ...(posted.includes(id) && { posted: true }) });
    if (to) maxEntryId = to - 1 as EntryId;
    if (item.run.includes(id)) continue;
    if (to && answer) {
      // Steering that a reply included has the same answer.
      if (answer === read) continue;
      read = answer;
      // Pi counts a cut-off reply as an answer. The routine's own status does not.
      const { assistant, cutoff } = await readAssistant(tx, answer);
      // The chat shows a question as the result of the call that asked it.
      const called = assistant?.content.some(block => block.type === 'toolCall');
      found.push(ended(to, called ? (await latestEntry(tx, item.id, range))?.id ?? to : answer, !!cutoff && !interactive));
    } else if (!found.some(outcome => outcome.failed) && (reason !== 'aborted' || timeLimit)) {
      // A prompt that ran out of time in the queue has no message at all, so it goes with the newest one.
      const entry = (await latestEntry(tx, item.id, range))?.id ?? to;
      if (entry) found.push(ended(to ?? entry, entry, true));
    }
  }
  add(item, found);
}
async function settleAll(tx: Tx) {
  const state = await tx.doc(UnreadResults);
  for (const item of state.chats) await settle(tx, item);
  const kept = state.chats.filter(item => item.run.length || newest(item));
  const ended = kept.filter(item => !item.run.length).sort((a, b) => newest(b) - newest(a));
  const dropped = new Set(ended.toSorted((a, b) => Number(hasFailed(b)) - Number(hasFailed(a))).slice(unreadLimit));
  if (kept.length < state.chats.length || dropped.size) state.chats = kept.filter(item => !dropped.has(item));
  return ended.filter(item => !dropped.has(item));
}

/** The results the owner has not seen yet, newest first. In each chat, `failures` say what went wrong. Both lists are in order. */
export async function unreadResults(tx: Tx) {
  // The document is only valid within its transaction.
  return (await settleAll(tx)).map(item => {
    const { failed = [], replies = [] } = Object.groupBy(item.ended, outcome => outcome.failed ? 'failed' : 'replies');
    return { id: item.id, entry: newest(item), replies: replies.map(outcome => outcome.entry),
      failures: [...new Set([...item.failed, ...failed.map(outcome => outcome.entry)])].sort((a, b) => a - b) };
  });
}

/** The chats that still work on a prompt. */
export async function chatsAtWork(tx: Tx) {
  return (await tx.doc(UnreadResults)).chats.flatMap(({ id, run }) => run.length ? [id] : []);
}
/**
 * The chats with a result to tell an owner about who is not looking at Pilot, `since` somebody first asked. A chat is worth
 * one alert until they open it, and a failure one more after a reply. An open question has an alert of its own.
 */
export async function resultNews(tx: Tx, now: number, questions: ReadonlyMap<ConversationId, EntryRecord>) {
  await settleAll(tx);
  return (await tx.doc(UnreadResults)).chats.flatMap(item => {
    const { id, run, failed, news } = item;
    if (newest(item) > (item.noted?.entry ?? 0)) item.noted = { entry: newest(item), at: now };
    const wanted = item.ended.filter(({ entry, failed, told, posted }) => !told && !posted && (failed || entry !== questions.get(id)?.id));
    const lost = wanted.some(outcome => outcome.failed) || failed.some(entry => entry > (news?.failed ?? 0));
    const ended: Ended | undefined = lost ? 'failed' : wanted.length ? 'finished' : undefined;
    if (!ended || news?.said === ended || news?.said === 'failed') {
      if (news?.next) delete news.next;
      return [];
    }
    if (news?.next?.ended !== ended) item.news = { ...news, next: { ended, since: now } };
    // Steering that came late has a run of its own after the reply.
    if (ended === 'finished' && run.length) return [];
    return [{ id, ended, since: item.news!.next!.since, upTo: newest(item) }];
  });
}
/** Where the owner goes on reading a chat: at the first result that they have not seen. The end of the chat would count as having read all. */
export async function firstUnseen(tx: Tx, id: ConversationId) {
  const item = row((await tx.doc(UnreadResults)).chats, id);
  return item && newest(item) ? oldest(item) : undefined;
}
/** An alert covers what a chat had up to an entry. */
function cover(item: Result, upTo: EntryId) {
  for (const outcome of item.ended) if (outcome.entry <= upTo) outcome.told = true;
  const failed = item.failed.findLast(entry => entry <= upTo);
  return { ...(failed && { failed }) };
}
/** The owner has heard how a chat went. If they have looked at it since, the next result is news again. */
export async function markNews(tx: Tx, id: ConversationId, { ended, upTo }: { ended: Ended; upTo: EntryId }) {
  const item = row((await tx.doc(UnreadResults)).chats, id);
  if (item) item.news = { ...cover(item, upTo), ...(item.news?.next && { said: ended }) };
}
/** The alert about a question also covers the reply that asked it. */
export async function markAsked(tx: Tx, id: ConversationId, question: EntryId) {
  const item = row((await tx.doc(UnreadResults)).chats, id);
  if (!item) return;
  await settle(tx, item);
  for (const outcome of item.ended) if (outcome.entry === question && !outcome.failed) outcome.told = true;
}
/**
 * An account connects. It gets the chats with a result since `known`. The owner is in Pilot at that moment, which lists the
 * others. Only the account that was `back` keeps what it has heard.
 */
export async function resetNews(tx: Tx, known: number, back: boolean) {
  await settleAll(tx);
  for (const item of (await tx.doc(UnreadResults)).chats) {
    if (!back && item.news?.said) delete item.news.said;
    if ((item.noted?.at ?? 0) <= known) item.news = { ...cover(item, newest(item)), ...(item.news?.said && { said: item.news.said }) };
  }
}
/**
 * Record how the chat's last run went. A new prompt changes the state that tells, so each admission calls this before it
 * writes anything. The owner has seen a chat that they write in.
 */
export async function closeResult(tx: Tx, id: ConversationId, byOwner = false) {
  const state = await tx.doc(UnreadResults);
  const item = row(state.chats, id);
  if (item) await settle(tx, item);
  if (item && (byOwner || (!item.run.length && !newest(item)))) state.chats = state.chats.filter(other => other.id !== id);
  // Without a browser nobody asks for the list, which would otherwise trim it.
  else if (!item && state.chats.length >= 2 * unreadLimit) await settleAll(tx);
}
function list(chats: Result[], id: ConversationId, change: Partial<Result>) {
  const item = row(chats, id);
  if (!item) return [...chats, { id, run: [], ended: [], failed: [], ...change }];
  Object.assign(item, change);
  return chats;
}
/** Expect a result from a prompt or from what steers it. Its commit has called `closeResult` or `dismissResult` before. */
export async function expectResult(tx: Tx, id: ConversationId, run: SubmissionId) {
  const state = await tx.doc(UnreadResults);
  state.chats = list(state.chats, id, { run: [...row(state.chats, id)?.run ?? [], run] });
}
/** The channel for routines gets the result of this run, whatever the configuration says by the time it is there. */
export async function postResult(tx: Tx, id: ConversationId, run: SubmissionId) {
  const item = row((await tx.doc(UnreadResults)).chats, id);
  if (item) item.posted = [...item.posted ?? [], run];
}

/**
 * Add a failure that has no run. `shown` is a message in the chat that already reports the same failure. It serves again
 * until the owner has seen it, and `append` then writes another. `after` is the last entry before it that is not such a
 * message, or 0. The channel for routines gets a failure that is `posted`. Returns the message that reports this failure.
 */
export async function addFailure(tx: Tx, id: ConversationId, shown: EntryId | undefined, posted: boolean, append: (after: EntryId | 0) => Promise<EntryId>) {
  await closeResult(tx, id);
  const state = await tx.doc(UnreadResults);
  const unseen = row(state.chats, id)?.failed ?? [];
  if (shown && unseen.includes(shown)) {
    // It is news again, unless an alert has said so. A channel can have had the one before.
    const item = row(state.chats, id)!;
    if (!posted) {
      delete item.noted;
      if (item.news?.failed) item.news.failed = Math.min(item.news.failed, shown - 1) as EntryId;
    }
    return shown;
  }
  const chat = await tx.doc(Chat, id);
  const known = chat.startFailure;
  const latest = await tx.latestEntryId(id) ?? 0;
  const after = known && latest === known.entry ? known.after : latest;
  const entry = await append(after);
  chat.startFailure = { entry, after };
  const news = row(state.chats, id)?.news;
  state.chats = list(state.chats, id, { failed: [...unseen, entry].slice(-chatLimit),
    // An earlier failure can still be news.
    ...(posted && (unseen.at(-1) ?? 0) <= (news?.failed ?? 0) && { news: { ...news, failed: entry } }) });
  return entry;
}

/** Add a result that no prompt here waits for. `write` can append the message that reports it. */
export async function addResult(tx: Tx, id: ConversationId, write: () => Promise<Outcome>) {
  if ((await tx.doc(Chat, id)).archived) return;
  await closeResult(tx, id);
  const state = await tx.doc(UnreadResults);
  state.chats = list(state.chats, id, {});
  add(row(state.chats, id)!, [await write()]);
}
/** A reply to Telegram that did not get there. The chat can have gone on since, so only the receipt tells how it went. */
export async function addUndelivered(tx: Tx, id: ConversationId, { entry: to, answer }: SubmissionRecord) {
  // Stop can withdraw a prompt before the chat shows it.
  if (to) await addResult(tx, id, async () => answer ? { to, entry: answer } : { to, entry: to, failed: true });
}

/**
 * Places in a chat that a device had on screen. `upTo` is the last entry there. `replying` is where a reply began that was
 * still running then, so the owner has not seen how that one ended.
 */
export type ReadMark = { id: ConversationId; places: { upTo: number; replying?: number }[] };
/** The owner has seen these places. Later results stay, and so does a failure whose own message was not on screen. */
export async function markRead(tx: Tx, marks: readonly ReadMark[]) {
  const state = await tx.doc(UnreadResults);
  for (const { id, places } of marks) {
    const item = row(state.chats, id);
    if (item) {
      await settle(tx, item);
      if (item.news) item.news = { ...(item.news.failed && { failed: item.news.failed }) };
      item.ended = item.ended.filter(({ to, entry, failed }) =>
        !places.some(({ upTo, replying = Infinity }) => to < replying && (failed ? entry === upTo : entry <= upTo)));
      item.failed = item.failed.filter(entry => !places.some(({ upTo }) => entry === upTo));
      if (!item.run.length && !newest(item)) state.chats = state.chats.filter(other => other.id !== id);
    }
  }
}

/**
 * The owner has dealt with a chat's results by archiving it, or by steering the reply that is running. A run that is still
 * going counts again when it ends, unless the chat is archived then.
 */
export async function dismissResult(tx: Tx, id: ConversationId) {
  const state = await tx.doc(UnreadResults);
  const item = row(state.chats, id);
  if (item) {
    await settle(tx, item);
    state.chats = [...state.chats.filter(other => other.id !== id), ...(item.run.length ? [{ id, run: [...item.run], ended: [], failed: [] }] : [])];
  }
}
