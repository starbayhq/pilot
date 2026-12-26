import { defineDoc, LiveDoc, type ConversationId, type Cursor, type EntryId, type Tx } from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import { readAssistant } from './message-delivery.ts';
import { messages } from './view.ts';

/**
 * A chat with something that the owner has not seen. Pi numbers entries in order, so each field is a position in the chat.
 * - `read`: the owner has seen the chat up to here.
 * - `pending`: a prompt has started, and nobody has looked at the chat since its run ended.
 * - `entry`: the end of the newest result after `read`.
 * - `failed`: the newest failure after `read`. It stays when a later prompt goes well.
 */
type Result = { id: ConversationId; read: number; pending?: true; entry?: EntryId; failed?: EntryId };

// A prompt adds its chat in the commit that admits it, so its result counts even if no browser was open or Pilot
// restarted before the run ended.
const UnreadResults = defineDoc<{ chats: Result[] }>({
  kind: 'pilot.unread-results', scope: 'session', version: 1, initial: () => ({ chats: [] }), checkpointWhen: () => true
});
// Every browser polls the list. The oldest results leave it first.
const unreadLimit = 100;

/** The last message after `read`. It loads one entry at a time, since a prompt can hold images. */
async function lastMessage(tx: Tx, { id, read }: Result) {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId: id, minEntryId: read + 1 as EntryId }, 1, cursor);
    // Summaries and workspace changes are not part of a reply.
    if (messages(page.items).some(message => message.role !== 'system')) return page.items[0].id;
    cursor = page.next;
  } while (cursor);
}

/**
 * Record how a run that has ended went, and return whether the chat still has something to see. A run that the owner
 * stopped and an archived chat add nothing.
 */
async function settle(tx: Tx, item: Result) {
  item.read ??= 0; // A row from before this field existed.
  if (item.pending) {
    const { run, runFailure } = await tx.doc(LiveDoc, item.id);
    if (run) return true;
    delete item.pending;
    const { archived, timeLimit, interactive } = await tx.doc(Chat, item.id);
    if (archived) return false;
    const last = runFailure?.reason === 'aborted' && !timeLimit ? undefined : await lastMessage(tx, item);
    if (last !== undefined) {
      item.entry = Math.max(last, item.entry ?? 0) as EntryId;
      // Pi counts a cut-off reply as an answer. The routine's own status does not.
      if (runFailure || (!interactive && (await readAssistant(tx, last)).cutoff)) item.failed = last;
    }
  }
  return item.entry !== undefined;
}
async function settleAll(tx: Tx) {
  const state = await tx.doc(UnreadResults);
  const kept: Result[] = [];
  for (const item of state.chats) if (await settle(tx, item)) kept.push(item);
  const ended = kept.filter(item => !item.pending).sort((a, b) => b.entry! - a.entry!);
  const dropped = new Set(ended.splice(unreadLimit));
  if (kept.length < state.chats.length || dropped.size) state.chats = kept.filter(item => !dropped.has(item));
  return { state, ended };
}

/**
 * Settle the chat's earlier result. A new prompt changes the state that tells how the last run went, so each admission
 * calls this, or `expectResult`, before it writes anything.
 */
export async function settleResult(tx: Tx, id: ConversationId) {
  const state = await tx.doc(UnreadResults);
  const item = state.chats.find(item => item.id === id);
  if (item && !await settle(tx, item)) {
    state.chats = state.chats.filter(item => item.id !== id);
    return { state };
  }
  return { state, item };
}

/** Expect a result from the prompt that this commit admits next. The owner has seen a chat that they write in. */
export async function expectResult(tx: Tx, id: ConversationId, byOwner: boolean) {
  const { state, item } = await settleResult(tx, id);
  if (item && !byOwner) item.pending = true;
  else {
    const read = await tx.latestEntryId(id) ?? 0;
    // Without a browser nobody asks for the list, which would otherwise trim it.
    if (state.chats.length >= 2 * unreadLimit) await settleAll(tx);
    state.chats = [...state.chats.filter(item => item.id !== id), { id, read, pending: true }];
  }
}

/**
 * Add a failure that has no run. `shown` is a message in the chat that already reports the same failure. It serves again
 * until the owner has seen it, and `append` then writes another. Returns the message that reports this failure.
 */
export async function addFailure(tx: Tx, id: ConversationId, shown: EntryId | undefined, append: () => Promise<EntryId>) {
  const { state, item } = await settleResult(tx, id);
  const read = item?.read ?? await tx.latestEntryId(id) ?? 0;
  const entry = item && shown !== undefined && shown > read ? shown : await append();
  if (item) {
    item.entry = Math.max(entry, item.entry ?? 0) as EntryId;
    item.failed = Math.max(entry, item.failed ?? 0) as EntryId;
  } else state.chats = [...state.chats, { id, read, entry, failed: entry }];
  return entry;
}

/** The results the owner has not seen yet, newest first. A chat that is still working is not among them. */
export async function unreadResults(tx: Tx) {
  // Copy the rows. The document is only valid within its transaction.
  return (await settleAll(tx)).ended.map(({ id, entry, failed }) => ({ id, entry: entry!, failed: failed !== undefined }));
}

/** Everything up to an entry counts as seen. A newer result stays. */
function see(item: Result, read: number) {
  item.read = Math.max(item.read, read);
  if (item.entry !== undefined && item.entry <= item.read) delete item.entry;
  if (item.failed !== undefined && item.failed <= item.read) delete item.failed;
  return item.pending || item.entry !== undefined;
}
/** The owner has seen these chats up to an entry. */
export async function markRead(tx: Tx, seen: ReadonlyMap<ConversationId, EntryId>) {
  const state = await tx.doc(UnreadResults);
  const done = new Set<ConversationId>();
  for (const item of state.chats) {
    const upTo = seen.get(item.id);
    if (upTo === undefined) continue;
    // A position beyond the end would hide the next result.
    const end = Math.min(upTo, await tx.latestEntryId(item.id) ?? 0);
    if (!await settle(tx, item) || !see(item, end)) done.add(item.id);
  }
  if (done.size) state.chats = state.chats.filter(item => !done.has(item.id));
}

/** Archiving a chat deals with its results. A run that is still going counts again if the chat is restored before it ends. */
export async function dismissResult(tx: Tx, id: ConversationId) {
  const state = await tx.doc(UnreadResults);
  const item = state.chats.find(item => item.id === id);
  if (!item) return;
  if (item.pending && (await tx.doc(LiveDoc, id)).run) see(item, item.entry ?? 0);
  else state.chats = state.chats.filter(item => item.id !== id);
}
