import { defineDoc, LiveDoc, type ConversationId, type EntryId, type EntryRecord, type SubmissionId, type SubmissionRecord, type Tx } from '@earendil-works/pi-durable';
import { Chat, latestEntry } from './chat.ts';
import { readAssistant } from './message-delivery.ts';
import { messages } from './view.ts';

/** How a prompt ended: its entry `to`, and `entry`, the last message of the reply or of the attempt that failed. */
type Outcome = { to: EntryId; entry: EntryId };
/**
 * A chat with something that the owner has not seen.
 * - `run`: the newest prompt and what steered it, as long as nobody has asked how they went.
 * - `reply`: the newest reply.
 * - `lost`: the newest prompt that got no reply, or a routine's reply that was cut off.
 * - `failed`: the messages about routines that could not start, oldest first. They have no run.
 * - `alerted`: what an alert outside Pilot has said since the owner last looked at the chat.
 */
type Result = { id: ConversationId; run: SubmissionId[]; reply?: Outcome; lost?: Outcome; failed: EntryId[]; alerted?: Ended };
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
// As many as a chat has routines. Each of them adds one until the owner has seen it.
const failureLimit = 50;

const row = (chats: Result[], id: ConversationId) => chats.find(item => item.id === id);
/** Pi numbers entries in order, so the highest one is the newest. */
const newest = ({ reply, lost, failed }: Result) => Math.max(reply?.entry ?? 0, lost?.entry ?? 0, failed.at(-1) ?? 0) as EntryId;
const hasFailed = ({ lost, failed }: Result) => !!lost || failed.length > 0;

/**
 * Record how each prompt went that has ended, which its receipt tells. One that the owner stopped, one that ended in the
 * archive and steering that was withdrawn add nothing.
 */
async function settle(tx: Tx, item: Result) {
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
  const { archived, timeLimit, interactive } = await tx.doc(Chat, item.id);
  if (archived) {
    delete item.reply;
    delete item.lost;
    item.failed = [];
    return;
  }
  const found: Pick<Result, 'reply' | 'lost'> = {};
  const wanted = (entry: EntryRecord) => messages([entry]).length > 0;
  let maxEntryId: EntryId | undefined, read: EntryId | undefined;
  // The newest first, since each kind keeps only that. What a prompt left ends where the next one begins.
  for (const { id, entry: to, answer, reason } of receipts.toSorted((a, b) => (b.entry ?? Infinity) - (a.entry ?? Infinity))) {
    const range = { minEntryId: to, maxEntryId, wanted };
    if (to) maxEntryId = to - 1 as EntryId;
    if (item.run.includes(id)) continue;
    if (to && answer) {
      // Steering that a reply included has the same answer.
      if (answer === read) continue;
      read = answer;
      // Pi counts a cut-off reply as an answer. The routine's own status does not.
      const { assistant, cutoff } = await readAssistant(tx, answer);
      const kind = cutoff && !interactive ? 'lost' : 'reply';
      // The chat shows a question as the result of the call that asked it.
      const called = assistant?.content.some(block => block.type === 'toolCall');
      found[kind] ??= { to, entry: called ? (await latestEntry(tx, item.id, range))?.id ?? to : answer };
    } else if (!found.lost && (reason !== 'aborted' || timeLimit)) {
      // A prompt that ran out of time in the queue has no message at all, so it goes with the newest one.
      const entry = (await latestEntry(tx, item.id, range))?.id ?? to;
      if (entry) found.lost = { to: to ?? entry, entry };
    }
  }
  Object.assign(item, found);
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

/** The results the owner has not seen yet, newest first. `failures` are the messages that say what went wrong, in order. */
export async function unreadResults(tx: Tx) {
  // The document is only valid within its transaction.
  return (await settleAll(tx)).map(item => ({ id: item.id, entry: newest(item),
    failures: [...new Set([...item.failed, ...(item.lost ? [item.lost.entry] : [])])].sort((a, b) => a - b) }));
}

/** The chats that still work on a prompt, each with its newest one. */
export async function openPrompts(tx: Tx) {
  return (await tx.doc(UnreadResults)).chats.flatMap(({ id, run }) => run.length ? [{ id, prompt: run.at(-1)! }] : []);
}
/**
 * What to tell an owner who is not looking at Pilot. A chat is worth one alert until they open it, and a failure one more
 * after a reply. `again` repeats an alert that did not go out.
 */
export async function takeAlert(tx: Tx, id: ConversationId, again: boolean): Promise<Ended | undefined> {
  const item = row((await tx.doc(UnreadResults)).chats, id);
  if (!item) return;
  await settle(tx, item);
  if (!newest(item)) return;
  const ended = hasFailed(item) ? 'failed' : 'finished';
  if (!again && (item.alerted === ended || item.alerted === 'failed')) return;
  return item.alerted = ended;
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
  if (!item) return [...chats, { id, run: [], failed: [], ...change }];
  Object.assign(item, change);
  return chats;
}
/** Expect a result from a prompt or from what steers it. Its commit has called `closeResult` or `dismissResult` before. */
export async function expectResult(tx: Tx, id: ConversationId, run: SubmissionId) {
  const state = await tx.doc(UnreadResults);
  state.chats = list(state.chats, id, { run: [...row(state.chats, id)?.run ?? [], run] });
}

/**
 * Add a failure that has no run. `shown` is a message in the chat that already reports the same failure. It serves again
 * until the owner has seen it, and `append` then writes another. `after` is the last entry before it that is not such a
 * message, or 0. Returns the message that reports this failure.
 */
export async function addFailure(tx: Tx, id: ConversationId, shown: EntryId | undefined, append: (after: EntryId | 0) => Promise<EntryId>) {
  await closeResult(tx, id);
  const state = await tx.doc(UnreadResults);
  const unseen = row(state.chats, id)?.failed ?? [];
  if (shown && unseen.includes(shown)) return shown;
  const chat = await tx.doc(Chat, id);
  const known = chat.startFailure;
  const latest = await tx.latestEntryId(id) ?? 0;
  const after = known && latest === known.entry ? known.after : latest;
  const entry = await append(after);
  chat.startFailure = { entry, after };
  state.chats = list(state.chats, id, { failed: [...unseen, entry].slice(-failureLimit) });
  return entry;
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
      delete item.alerted;
      for (const { upTo, replying = Infinity } of places) {
        const { reply, lost, failed } = item;
        if (reply && reply.entry <= upTo && reply.to < replying) delete item.reply;
        if (lost?.entry === upTo && lost.to < replying) delete item.lost;
        if (failed.includes(upTo as EntryId)) item.failed = failed.filter(entry => entry !== upTo);
      }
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
    state.chats = [...state.chats.filter(other => other.id !== id), ...(item.run.length ? [{ id, run: [...item.run], failed: [] }] : [])];
  }
}
