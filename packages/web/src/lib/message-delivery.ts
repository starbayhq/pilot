import type { AttachmentInput, ConversationSnapshot, QuestionReply } from '@starbayhq/pilot-core/contracts';
import { api, ApiError, Unreachable } from './api';
import { uploadAttachment, type Draft, type DraftSettings } from './attachments';
import { browserTimezone } from './dates';
import { draftTitle, messageDigest, type Drafts } from './drafts';
import { validSnapshot } from './watch-conversation';

const sendTimeout = 30_000;
// Pilot accepts text at once. A longer wait often means a dead connection, and a browser can hold several of them.
const textTimeout = 8_000;
const giveUpAfter = 45_000;

type Receipt = { id: string; requestId: string; messageId?: string };

// A response arrived without a matching receipt. Only the owner should retry.
export class MissingReceipt extends Error {}

function confirmed(receipt: Receipt, requestId: string) {
  return receipt?.requestId === requestId && typeof receipt.id === 'string' && receipt.id.length > 0
    && (receipt.messageId === undefined || typeof receipt.messageId === 'string' && /^[1-9]\d*\.\d+$/.test(receipt.messageId));
}

async function sendRequest<T>(ms: number, timeoutMessage: string, request: (signal: AbortSignal) => Promise<T>) {
  const signal = AbortSignal.timeout(ms);
  try { return await request(signal); }
  catch (cause) {
    // An error status is definitive even if its response body timed out.
    if (!signal.aborted || cause instanceof ApiError) throw cause;
    throw new Unreachable(cause, timeoutMessage);
  }
}

/**
 * Sends again while no answer comes, for about 45 seconds. The server accepts each request ID once, so a send that did
 * arrive is not repeated. Returns undefined once `active` says that nobody waits for it any more.
 */
export async function untilAnswered<T>(send: (restart: () => void) => Promise<T>, active: () => boolean, retrying?: () => void) {
  let end = performance.now() + giveUpAfter;
  for (let tries = 1;; tries++) {
    try {
      return await send(() => {
        end = performance.now() + giveUpAfter;
        tries = 1;
      });
    } catch (cause) {
      // A phone can suspend the page during the first try. Always make a second one.
      if (!(cause instanceof Unreachable) || (tries > 1 && performance.now() > end)) throw cause;
    }
    retrying?.();
    await new Promise(resolve => setTimeout(resolve, Math.min(500 * 2 ** (tries - 1), 4000)));
    if (!active()) return;
  }
}

export async function postAnswer(chat: ConversationSnapshot, reply: QuestionReply, offline: boolean, timezone: string | undefined) {
  const receipt = await sendRequest(textTimeout, 'Answer timed out. Check this chat before retrying.',
    signal => api<Receipt>('conversations/' + chat.id + '/answers', 'POST', {
      ...reply, expectedModel: chat.model, offline, workspaceRevision: chat.workspaceRevision ?? 0, timezone
    }, signal));
  if (!confirmed(receipt, 'question:' + reply.questionId) || !receipt.messageId?.endsWith('.0')
      || !Number.isSafeInteger(Number(receipt.messageId)) || Number(receipt.messageId) <= Number(reply.questionId)) {
    throw new Error('Answer not confirmed. Check the chat before retrying.');
  }
  return receipt.messageId;
}

// A retry can collide with a temporary change while the original is still in flight.
function needsNewRequest(error: ApiError, retry: boolean) {
  return error.status === 409 && (!retry || error.code === 'workspace_revision_conflict' || error.code === 'submission_conflict');
}

// Keep the draft in New chat until setup returns a usable snapshot of the intended chat.
async function setupChat(data: object, id?: string) {
  const path = id ? 'conversations/' + id : 'conversations';
  const snapshot = await sendRequest(sendTimeout, 'Chat setup timed out. Try sending again.', signal =>
    api(path, id ? 'PATCH' : 'POST', data, signal));
  if (!validSnapshot(snapshot) || (id && snapshot.id !== id)) throw new Error('Chat setup was not confirmed. Try sending again.');
  return snapshot;
}

// A lost create reply must be retried with the original payload. A different
// workspace needs a new request because its binding must be set at creation.
export async function createConversation(drafts: Drafts, draft: Draft, settings: DraftSettings & { yolo: boolean },
  workspaceRevision?: number, confirmNewChat?: () => boolean
): Promise<{ snapshot: ConversationSnapshot; receipt?: Receipt; draft?: Draft; error?: string } | undefined> {
  if (drafts.get('') !== draft) return;
  const text = draft.text.trim(), { job } = draft;
  const title = draftTitle(text || draft.attachments[0].name) || 'New conversation';
  const attempt = draft.creation;
  const sameBinding = attempt && attempt.project === settings.project && attempt.location === settings.location;
  const creation = sameBinding ? { ...attempt, title: attempt.title || title } : { ...settings, title, autoTitle: true, requestId: crypto.randomUUID() };
  // Web access that was chosen since. Without a choice, the chat keeps what the server gave it.
  const access = settings.offline === creation.offline ? undefined : settings.offline;
  const changed = creation.model !== settings.model || creation.thinkingLevel !== settings.thinkingLevel
    || !!creation.yolo !== settings.yolo || access !== undefined;
  // Text-only first sends can start generation on the create round trip. Save the
  // same key, digest and timezone before dispatch so a lost response is replayable.
  // Recover a differently titled setup separately. Undo can only reconstruct a title from the message itself.
  const direct = !draft.attachments.length && !changed && creation.yolo !== undefined && (draft.attempt || creation.title === title);
  const digest = direct ? await messageDigest({ text, job }) : undefined;
  if (drafts.get('') !== draft) return;
  const reset = () => {
    const fresh = { ...draft, creation: undefined, attempt: undefined };
    drafts.set('', fresh);
    return fresh;
  };
  if (draft.attempt && (!sameBinding || draft.attempt.digest !== digest)) {
    // Even an empty recovered snapshot can race the original admission.
    if (!confirmNewChat?.()) return;
    return createConversation(drafts, reset(), settings, workspaceRevision);
  }
  const first = digest ? draft.attempt ?? { digest, requestId: creation.requestId, timezone: browserTimezone() } : undefined;
  const pending = { ...draft, creation, attempt: first };
  drafts.set('', pending);
  function conflictWith(chat: ConversationSnapshot) {
    if (chat.workspaceRevision) return 'changed workspaces';
    if (drafts.has(chat.id)) return 'already has a draft';
    if (chat.messages.length) return 'has messages';
    if (chat.model.split('/', 1)[0] !== settings.model.split('/', 1)[0]) return 'uses a different provider';
    if (chat.model !== creation.model && chat.model !== settings.model) return 'changed models';
  }
  let snapshot: ConversationSnapshot | undefined;
  try {
    if (first) {
      const receipt = await sendRequest(textTimeout, 'Send timed out. Check your chats before retrying.', signal =>
        api<Receipt & { snapshot: ConversationSnapshot }>('conversations', 'POST',
          { ...creation, firstMessage: { text, timezone: first.timezone, allowQuestions: true, job } }, signal));
      if (drafts.get('') !== pending) return;
      if (!confirmed(receipt, creation.requestId) || !validSnapshot(receipt.snapshot)) throw new MissingReceipt('Missing first message receipt.');
      drafts.delete('');
      return { snapshot: receipt.snapshot, receipt };
    }
    snapshot = await setupChat(creation);
    if (drafts.get('') !== pending) return;
    // Apply any model, approval or web access changes made before retrying to the recovered chat.
    const looser = snapshot.yolo && !settings.yolo || !snapshot.offline && settings.offline;
    if ((changed || looser) && !conflictWith(snapshot)) {
      const { model, thinkingLevel, yolo } = settings;
      const offline = settings.offline || access;
      const patch = changed ? { model, expectedModel: snapshot.model, thinkingLevel, yolo, offline }
        : { ...(!yolo && { yolo }), ...(offline && { offline }) };
      snapshot = await setupChat({ ...patch, workspaceRevision }, snapshot.id);
      if (drafts.get('') !== pending) return;
    }
  } catch (error) {
    if (drafts.get('') !== pending) return;
    // A failed PATCH still needs the original creation key to recover the same chat.
    if (!snapshot && error instanceof ApiError) {
      if (needsNewRequest(error, !!draft.attempt)) {
        reset();
        throw new ApiError(409, error.message + ' Check recent chats or send again to start a new chat.', error.code);
      }
      if (!draft.attempt) {
        if (error.status === 400) reset();
        else if (error.status === 413 || error.status === 404) drafts.set('', draft);
        else if (first && error.status === 429) drafts.set('', { ...pending, attempt: undefined });
      }
    }
    throw error;
  }
  const conflict = conflictWith(snapshot);
  if (conflict) {
    reset();
    return { snapshot, error: `The original chat ${conflict}. Review it in the sidebar or send again to start a new chat.` };
  }
  const moved = { text: draft.text, attachments: draft.attachments, settings, job };
  drafts.set(snapshot.id, moved);
  drafts.delete('');
  return { snapshot, draft: moved };
}

export type UploadProgress = { completed: number; total: number; cancel: () => void };

type OnUpload = (progress?: UploadProgress) => void;

async function prepareFiles(drafts: Drafts, id: string, draft: Draft, onUpload: OnUpload, waiting: () => boolean) {
  const missing = draft.attachments.find(file => file.kind === 'missing');
  if (missing) throw new Error('Reattach ' + missing.name + ' before sending.');
  const uploads = draft.attachments.filter(file => file.kind === 'upload');
  const queue = uploads.filter(file => !file.uploadId);
  if (queue.length) {
    const transfer = new AbortController();
    const stop = transfer.signal;
    const total = queue.length;
    let completed = 0;
    const cancel = () => { if (completed < total) transfer.abort(); };
    onUpload({ completed, total, cancel });
    if (stop.aborted) return;
    while (queue.length) {
      // Only small files share an uplink. Budget time for both at 40 KiB/s.
      const [first, second] = queue;
      const pair = second && first.size + second.size <= 1024 * 1024;
      const batch = queue.splice(0, pair ? 2 : 1);
      const bytes = first.size + (pair ? second.size : 0);
      const transferMs = Math.ceil(bytes / (40 * 1024)) * 1000;
      // Keep a late acknowledgement even when the other upload failed or the user cancelled.
      let failure: unknown;
      await Promise.all(batch.map(async item => {
        let uploadId: string;
        try {
          uploadId = await sendRequest(sendTimeout + transferMs, `Uploading ${item.name} timed out. Try sending again.`,
            signal => uploadAttachment(item, AbortSignal.any([signal, stop])));
        } catch (error) {
          // An expired session must lock immediately, even when the other file is still in flight.
          if (error instanceof ApiError && error.status === 401) {
            transfer.abort();
            throw error;
          }
          // Another try cannot help with an error that Pilot has explained.
          if (!failure || failure instanceof Unreachable) failure = error;
          return;
        }
        if (drafts.get(id) !== draft) return;
        item.uploadId = uploadId;
        drafts.set(id, draft);
        completed++;
        if (!stop.aborted && completed < total) onUpload({ completed, total, cancel });
      }));
      if (stop.aborted || drafts.get(id) !== draft || !waiting()) return;
      if (failure) throw failure;
    }
    onUpload();
  }
  const attachments: AttachmentInput[] = draft.attachments.map(item => {
    if (item.kind === 'text') return { name: item.name, text: item.text };
    if (item.kind === 'upload' && item.uploadId) return item.uploadId;
    throw new Error('Upload of ' + item.name + ' was not confirmed. Try sending again.');
  });
  return { attachments, count: uploads.length };
}

export async function postMessage(drafts: Drafts, id: string, draft: Draft, options: {
  expectedModel: string; offline?: boolean; workspaceRevision?: number; steerId?: string; followUp?: true;
  onUpload: OnUpload; onEditedRetry: () => void;
  /** False once the user has cancelled the send or the session has ended. Uploads can finish after that. */
  waiting?: () => boolean;
}) {
  const { expectedModel, offline, workspaceRevision, steerId, waiting = () => true } = options;
  let pending = draft;
  try {
    const files = draft.attachments.length ? await prepareFiles(drafts, id, draft, options.onUpload, waiting) : undefined;
    if (draft.attachments.length && !files) return;
    const message = { text: draft.text.trim(), ...(files && { attachments: files.attachments }), job: draft.job };
    const digest = await messageDigest(message);
    if (drafts.get(id) !== draft || !waiting()) return;
    // Keep the original target and timezone for an unconfirmed send, even after a reload.
    let attempt = draft.attempt?.digest === digest ? draft.attempt
      : { digest, requestId: crypto.randomUUID(), expectedModel, workspaceRevision, timezone: browserTimezone(), steerId, followUp: options.followUp };
    if (offline) attempt.offline = true;
    if (attempt.rejected) {
      attempt = { ...attempt, rejected: undefined, timezone: browserTimezone() };
      // A definitive rejection lets the owner choose Steer instead, even on a host without follow-ups.
      if (attempt.steerId) attempt.followUp = options.followUp;
      // Only a model confirmed for this draft can replace the rejected one. Keep the workspace and steer pinned.
      if (draft.settings?.model === expectedModel) attempt.expectedModel = expectedModel;
    }
    if (draft.attempt && draft.attempt !== attempt && !attempt.steerId) options.onEditedRetry();
    pending = { ...draft, attempt };
    // Only the matching text went through the new-copy confirmation. An edit can still be rejected.
    if (!files && (draft.checkQueue === true || draft.checkQueue?.digest === digest)) pending.checkQueue = undefined;
    drafts.set(id, pending);
    // Without a known revision, admit a fresh managed send only before the first switch.
    const revision = attempt.workspaceRevision ?? (workspaceRevision === undefined ? undefined : 0);
    const body = { ...message, allowQuestions: true, expectedModel: attempt.expectedModel, offline: attempt.offline, workspaceRevision: revision,
      requestId: attempt.requestId, timezone: attempt.timezone, steerId: attempt.steerId, followUp: attempt.followUp };
    // Admission can process four PDFs sequentially, up to 20 seconds each.
    const timeout = files?.count ? sendTimeout + files.count * 20_000 : textTimeout;
    const receipt = await sendRequest(timeout, 'Send timed out. Check this chat before retrying.',
      signal => api<Receipt>('conversations/' + id + '/messages', 'POST', body, signal));
    if (drafts.get(id) !== pending) return;
    if (!confirmed(receipt, attempt.requestId)) throw new MissingReceipt('Message not confirmed. Check this chat before retrying.');
    drafts.delete(id);
    return receipt;
  } catch (error) {
    if (drafts.get(id) !== pending) return;
    if (pending !== draft && pending.attempt && error instanceof ApiError && [400, 404, 409, 413, 429].includes(error.status)) {
      // A rejected edit says nothing about an earlier send. Restore its key without losing the edit.
      const replay = pending.attempt === draft.attempt;
      if (!replay && draft.attempt && !draft.attempt.rejected) drafts.set(id, draft);
      else if (needsNewRequest(error, replay)) {
        // A resumed reply can include this text even though the original request ID is spent.
        const checkQueue = replay && pending.attempt.steerId && error.code === 'submission_conflict'
          ? { digest: pending.attempt.digest, length: pending.text.trim().length } : pending.checkQueue;
        drafts.set(id, { ...pending, attempt: undefined, checkQueue });
      } else if (!replay) {
        // Keep the target so an unchanged retry cannot silently move to another workspace or run.
        drafts.set(id, { ...pending, attempt: { ...pending.attempt, rejected: true } });
      }
    }
    throw error;
  }
}
