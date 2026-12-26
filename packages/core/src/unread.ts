import { defineDoc, LiveDoc, type ConversationId, type EntryId, type SubmissionId, type SubmissionRecord, type Tx } from '@earendil-works/pi-durable';
import { Chat, findEntry, latestEntry } from './chat.ts';
import { readAssistant } from './message-delivery.ts';
import { messages } from './view.ts';

/** How a run ended: the prompt `to` that it answers, and the reply `entry`, or the prompt again if there is none. */
type Outcome = { to: EntryId; entry: EntryId };
/**
 * A chat with something that the owner has not seen.
 * - `run`: the newest prompt and what steered it, until somebody asks how it went. Empty if an earlier version stored no ID.
 * - `reply`: the newest reply.
 * - `lost`: the newest prompt that got no reply, or a routine's reply that was cut off.
 * - `failed`: the newest message about a routine that could not start. It has no run.
 */
type Result = { id: ConversationId; run?: SubmissionId[]; reply?: Outcome; lost?: Outcome; failed?: EntryId };

// A prompt adds its chat in the commit that admits it, so its result counts even if no browser was open or Pilot
// restarted before the run ended.
const UnreadResults = defineDoc<{ chats: Result[] }>({
  kind: 'pilot.unread-results', scope: 'session', version: 2, initial: () => ({ chats: [] }), checkpointWhen: () => true,
  // Version 1 left out `entry` while a run went on, and only knew where a result ends.
  migrate: ({ chats }) => ({
    chats: (chats as { id: ConversationId; entry?: EntryId; failed?: true }[]).map(({ id, entry, failed }) =>
      ({ id, ...(entry === undefined ? { run: [] } : { [failed ? 'lost' : 'reply']: { to: entry, entry } }) }))
  })
});
// Every browser polls the list. The oldest results leave it first, and replies before failures.
const unreadLimit = 100;

const row = (chats: Result[], id: ConversationId) => chats.find(item => item.id === id);
/** Pi numbers entries in order, so the highest one is the newest. */
const newest = ({ reply, lost, failed }: Result) => Math.max(reply?.entry ?? 0, lost?.entry ?? 0, failed ?? 0) as EntryId;
const hasFailed = ({ lost, failed }: Result) => !!(lost || failed);

/** Record how the newest run went once it has ended. A run that the owner stopped and one that ended in the archive add nothing. */
async function settle(tx: Tx, item: Result) {
  const { run } = item;
  if (run === undefined) return;
  const live = await tx.doc(LiveDoc, item.id);
  if (live.run) return;
  delete item.run;
  const { archived, timeLimit, interactive } = await tx.doc(Chat, item.id);
  if (archived) {
    delete item.reply;
    delete item.lost;
    delete item.failed;
    return;
  }
  const { runFailure } = live;
  // The receipt names the prompt and its answer, so nothing is loaded to find them. A prompt can hold images. A steer that
  // came too late for the reply it was meant for got a run of its own, and one that was withdrawn has no entry.
  let receipt: SubmissionRecord | undefined;
  for (const input of runFailure?.inputs.slice(0, 1) ?? run.toReversed()) {
    const record = await tx.submission(input);
    if (record?.entry) { receipt = record; break; }
  }
  const reason = runFailure?.reason ?? receipt?.reason;
  if (reason === 'aborted' && !timeLimit) return;
  const to = receipt?.entry ?? (await findEntry(tx, item.id, entry => messages([entry]).some(message => message.role !== 'system')))?.id;
  if (to === undefined) return;
  // The chat shows a question as the result of the call that asked it.
  const entry = (!reason && interactive && interactive.asked && (await latestEntry(tx, item.id))?.id) || (receipt?.answer ?? to);
  // Pi counts a cut-off reply as an answer. The routine's own status does not.
  const lost = reason || (!interactive && (await readAssistant(tx, entry)).cutoff);
  item[lost ? 'lost' : 'reply'] = { to, entry };
}
async function settleAll(tx: Tx) {
  const state = await tx.doc(UnreadResults);
  for (const item of state.chats) await settle(tx, item);
  const kept = state.chats.filter(item => item.run !== undefined || newest(item));
  const ended = kept.filter(item => item.run === undefined).sort((a, b) => newest(b) - newest(a));
  const dropped = new Set(ended.toSorted((a, b) => Number(hasFailed(b)) - Number(hasFailed(a))).slice(unreadLimit));
  if (kept.length < state.chats.length || dropped.size) state.chats = kept.filter(item => !dropped.has(item));
  return ended.filter(item => !dropped.has(item));
}

/** The results the owner has not seen yet, newest first. */
export async function unreadResults(tx: Tx) {
  // The document is only valid within its transaction.
  return (await settleAll(tx)).map(item => ({ id: item.id, entry: newest(item), failed: hasFailed(item) }));
}

/**
 * Move the place that the owner has seen the chat up to. Only a chat in which a routine could not start keeps one. It
 * tells whether that routine may repeat its message, also once the chat has left the list.
 */
async function moveRead(tx: Tx, id: ConversationId, upTo = Infinity) {
  const chat = await tx.doc(Chat, id);
  if (chat.read === undefined || upTo <= chat.read) return;
  // A place beyond the end would hide the next failure.
  chat.read = Math.max(chat.read, Math.min(upTo, await tx.latestEntryId(id) ?? 0));
}

/**
 * Record how the chat's last run went. A new prompt changes the state that tells, so each admission calls this before it
 * writes anything. The owner has seen a chat that they write in.
 */
export async function closeResult(tx: Tx, id: ConversationId, byOwner = false) {
  const state = await tx.doc(UnreadResults);
  const item = row(state.chats, id);
  if (item) await settle(tx, item);
  if (byOwner) await moveRead(tx, id);
  if (item && (byOwner || (item.run === undefined && !newest(item)))) state.chats = state.chats.filter(other => other.id !== id);
  // Without a browser nobody asks for the list, which would otherwise trim it.
  else if (!item && state.chats.length >= 2 * unreadLimit) await settleAll(tx);
}
function list(chats: Result[], id: ConversationId, change: Omit<Result, 'id'>) {
  const item = row(chats, id);
  if (!item) return [...chats, { id, ...change }];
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
 * until the owner has seen it, and `append` then writes another. Returns the message that reports this failure.
 */
export async function addFailure(tx: Tx, id: ConversationId, shown: EntryId | undefined, append: () => Promise<EntryId>) {
  await closeResult(tx, id);
  const chat = await tx.doc(Chat, id);
  chat.read ??= 0;
  const entry = shown !== undefined && shown > chat.read ? shown : await append();
  const state = await tx.doc(UnreadResults);
  state.chats = list(state.chats, id, { failed: Math.max(entry, row(state.chats, id)?.failed ?? 0) as EntryId });
  return entry;
}

/**
 * `upTo` is the last entry that a device had on screen. `replying` is where a reply began that was still running then, so
 * the owner has not seen how that one ended.
 */
export type ReadMark = { id: ConversationId; upTo: number; replying?: number };
/** The owner has seen these chats. Newer results stay. */
export async function markRead(tx: Tx, marks: readonly ReadMark[]) {
  const state = await tx.doc(UnreadResults);
  for (const { id, upTo, replying = Infinity } of marks) {
    const item = row(state.chats, id);
    if (item) {
      await settle(tx, item);
      const seen = (outcome?: Outcome) => outcome && outcome.entry <= upTo && outcome.to < replying;
      if (seen(item.reply)) delete item.reply;
      if (seen(item.lost)) delete item.lost;
      if (item.failed && item.failed <= upTo) delete item.failed;
      if (item.run === undefined && !newest(item)) state.chats = state.chats.filter(other => other.id !== id);
    }
    await moveRead(tx, id, upTo);
  }
}

/**
 * The owner has dealt with a chat's results by archiving it, or by steering the reply that is running. A run that is still
 * going counts again when it ends, unless the chat is archived then.
 */
export async function dismissResult(tx: Tx, id: ConversationId) {
  const state = await tx.doc(UnreadResults);
  const run = row(state.chats, id)?.run;
  const going = run !== undefined && !!(await tx.doc(LiveDoc, id)).run;
  if (row(state.chats, id)) state.chats = [...state.chats.filter(item => item.id !== id), ...(going ? [{ id, run }] : [])];
  await moveRead(tx, id);
}
