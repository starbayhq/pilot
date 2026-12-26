import { defineDoc, LiveDoc, type ConversationId, type Cursor, type EntryId, type Tx } from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import { messages } from './view.ts';

/** `entry` is the last message of the result. It is absent until the run has ended and somebody asked for the list. */
type Result = { id: ConversationId; entry?: EntryId; failed?: true };
type Unread = Result & { entry: EntryId };

// The chats with a result the owner has not had on screen, in the order of their last prompt. A send adds its chat in the
// commit that admits it, so a result counts even if no browser was open or Pilot restarted before the run ended.
const UnreadResults = defineDoc<{ chats: Result[] }>({
  kind: 'pilot.unread-results', scope: 'session', version: 1, initial: () => ({ chats: [] }), checkpointWhen: () => true
});
// Every browser polls the list. The oldest results leave it first.
const unreadLimit = 100;

export async function expectResult(tx: Tx, id: ConversationId) {
  const state = await tx.doc(UnreadResults);
  state.chats = [...state.chats.filter(item => item.id !== id).slice(1 - unreadLimit), { id }];
}

/** Whether the owner has yet to see an entry that was part of a result. */
export async function isUnread(tx: Tx, id: ConversationId, entry: EntryId) {
  return (await tx.doc(UnreadResults)).chats.some(item => item.id === id && item.entry !== undefined && item.entry >= entry);
}

/** Add a failure that has no run to report it. */
export async function addFailure(tx: Tx, id: ConversationId, entry: EntryId) {
  const state = await tx.doc(UnreadResults);
  const item = state.chats.find(item => item.id === id);
  // The result of a run that is still going ends after this entry, so it covers the failure.
  if (item && item.entry === undefined && (await tx.doc(LiveDoc, id)).run) return;
  if (item?.entry !== undefined && item.entry >= entry) item.failed = true;
  else state.chats = [...state.chats.filter(item => item.id !== id).slice(1 - unreadLimit), { id, entry, failed: true }];
}

async function lastMessage(tx: Tx, conversationId: ConversationId) {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId }, 4, cursor);
    // Summaries and workspace changes are not part of a reply.
    const entry = page.items.find(item => messages([item]).some(message => message.role !== 'system'));
    if (entry) return entry.id;
    cursor = page.next;
  } while (cursor);
}

/** Record how each ended run went. A run that the owner stopped and an archived chat have nothing new to read. */
async function settle(tx: Tx, chats: Result[]) {
  const kept: Result[] = [];
  for (const item of chats) {
    if (item.entry === undefined) {
      const { run, runFailure } = await tx.doc(LiveDoc, item.id);
      if (!run) {
        const { archived, timeLimit } = await tx.doc(Chat, item.id);
        if (archived || (runFailure?.reason === 'aborted' && !timeLimit)) continue;
        const entry = await lastMessage(tx, item.id);
        if (entry === undefined) continue;
        item.entry = entry;
        if (runFailure) item.failed = true;
      }
    }
    kept.push(item);
  }
  return kept;
}

/** The results the owner has not seen yet, newest first. */
export async function unreadResults(tx: Tx) {
  const state = await tx.doc(UnreadResults);
  const kept = await settle(tx, state.chats);
  if (kept.length < state.chats.length) state.chats = kept;
  // Copy the rows. The document is only valid within its transaction.
  return kept.flatMap(({ id, entry, failed }): Unread[] => entry === undefined ? [] : [{ id, entry, ...(failed && { failed }) }])
    .sort((a, b) => b.entry - a.entry);
}

/** Remove each result that ends at or before the last message the owner saw. A newer result stays. */
export async function markRead(tx: Tx, seen: ReadonlyMap<ConversationId, EntryId>) {
  const state = await tx.doc(UnreadResults);
  if (!state.chats.some(item => seen.has(item.id))) return;
  const kept = (await settle(tx, state.chats)).filter(({ id, entry }) => entry === undefined || entry > (seen.get(id) ?? 0));
  if (kept.length < state.chats.length) state.chats = kept;
}

/** Archiving a chat deals with its result. A run that is still going counts again if the chat is restored before it ends. */
export async function dismissResult(tx: Tx, id: ConversationId) {
  const state = await tx.doc(UnreadResults);
  if (state.chats.some(item => item.id === id && item.entry !== undefined)) state.chats = state.chats.filter(item => item.id !== id);
}
