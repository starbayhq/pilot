import { validChatId } from '@starbayhq/pilot-core/contracts';
import type { ChatFile, ChatMessage, ConversationActivity, ConversationPatch, ConversationSnapshot, ConversationSummary, Delegation, ProjectFolder, QuestionReply, UserQuestion, WorkspaceChoice } from '@starbayhq/pilot-core/contracts';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { Transcript } from './transcript.svelte';
import { onMissingUpdate, validSummary, watchConversation } from './watch-conversation';
import { api, ApiError, controlTimeout, request, Unreachable } from './api';
import { ChatRuntime } from './chat-runtime.svelte';
import { Drafts, draftPrefix, firstTitle } from './drafts';
import type { Draft } from './attachments';
import { browserTimezone } from './dates';
import { createConversation, MissingReceipt, postAnswer, postMessage, untilAnswered, type UploadProgress } from './message-delivery';
import { toolLabel } from './tool-summary';
import { workspaceSettingsKey } from './workspace-choice';

/** With `top`, the message returns to that offset instead of the middle of the view. With `end`, the ID is that of a result’s last entry, which can be a tool call. */
export type MessageTarget = { messageId: string; top?: number; end?: boolean; file?: ChatFile };
type JumpTarget = 'approval' | MessageTarget;
/** What the chat list says about a chat, by the most urgent state. */
type ChatMark = 'approval' | 'question' | 'running' | 'failed' | 'new';
const attentionOrder: ChatMark[] = ['approval', 'question', 'failed', 'new'];
export const markLabels = { approval: 'Needs approval', question: 'Has a question', failed: 'Failed', new: 'New reply' };
/** The end of this message was on screen. `responseId`: a reply that was still running then, so that its end has yet to be seen. */
type ReadMark = { id: string; messageId: string; responseId?: string };
/** The ends of the replies and failures in a chat that the owner has not seen, first one first. */
type Listed = [id: string, result: { replies: string[]; failures: string[]; toolErrors?: string[] }];

/** Pi numbers entries across all chats, so a later message always has a larger number. */
export const entryOf = (messageId: string) => parseInt(messageId, 10);
/** What these marks leave of the list. */
function unseen(listed: Listed[], marks: ReadMark[]) {
  if (!marks.length) return listed;
  const byChat = Map.groupBy(marks, mark => mark.id);
  return listed.flatMap(([id, result]): Listed[] => {
    const read = byChat.get(id);
    if (!read) return [[id, result]];
    const places = new Set(read.map(mark => entryOf(mark.messageId)));
    const keep = (end: string) => !places.has(entryOf(end));
    const replies = result.replies.filter(keep), failures = result.failures.filter(keep);
    return replies.length || failures.length ? [[id, { replies, failures, toolErrors: result.toolErrors?.filter(keep) }]] : [];
  });
}
// As many as the server takes at a time.
const markLimit = 300;
// The page can close at any moment, and the request then still goes out. One that hangs must not hold up the next.
const reportRead = (chats: ReadMark[]) => request('conversations/read', {
  method: 'POST', keepalive: true, signal: AbortSignal.timeout(30_000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chats })
});
type Preview = { text: string; files: string[]; previousUser?: string; messageId?: string };

function delegationNotice(child: Delegation) {
  const names = child.approvals?.map(item => toolLabel(item.name)).join(', ');
  return names ? [`${child.title} needs approval for ${names}.`] : [];
}

// One instance per selection, even when returning to the same chat.
class ActiveConversation {
  readonly id: string;
  readonly transcript = new Transcript();
  readonly sideQuestion = $state({ question: '', expectedModel: '', asked: '', answer: '', error: '', asking: undefined as AbortController | undefined });
  watch?: ReturnType<typeof watchConversation>;
  connection = $state('Connecting');
  follow = $state(true);
  jump = $state.raw<JumpTarget>();
  /** Where the reader has stopped, unless the chat follows its latest message. */
  place?: () => MessageTarget | undefined;
  loadingFiles = $state(false);
  busy = $state(false);
  controlError = $state<() => string>();
  queueNotice = $state<string>();
  current = $derived(this.transcript.snapshot);
  running = $derived(this.current?.status === 'running');
  archived = $derived(!!this.current?.archived);
  latestUser = $derived(this.current?.messages.findLast(item => item.role === 'user')?.id);
  // Text-only deltas retain both arrays, so they need no new approval announcement.
  delegations = $derived(this.current?.delegations);
  readonly cancelling = new SvelteSet<string>();
  approvalNotice = $derived(this.transcript.approvals.map(({ name }) => `Approval needed for ${name}.`)
    .concat((this.delegations ?? []).flatMap(delegationNotice)).join(' '));

  mark: ChatMark | undefined = $derived(this.approvalNotice ? 'approval' : this.current?.pendingQuestionId ? 'question'
    : this.running ? 'running' : undefined);

  // A receipt can precede the stream. Never insert this preview into the
  // transcript, whose messages must remain usable for paging and links.
  accepted = $state.raw<Preview>();

  constructor(id = '') {
    this.id = id;
  }

  reached(messageId: string) {
    // Entry IDs increase even if a busy run pushes the input out of the latest page.
    const tail = this.current?.messages.at(-1);
    return tail && entryOf(tail.id) >= entryOf(messageId);
  }

  close() {
    this.watch?.();
    this.sideQuestion.asking?.abort();
  }
}

const basePath = import.meta.env.BASE_URL;
const chatsPath = basePath + 'chats/';
const currentKey = 'pilot.current:v2';
export function chatPath(id: string) {
  return chatsPath + (id ? encodeURIComponent(id) : 'new');
}

function chatTarget() {
  const path = location.pathname.replace(/\/$/, '');
  const home = path === basePath.slice(0, -1) || path === basePath + 'index.html';
  let id = path.startsWith(chatsPath) ? path.slice(chatsPath.length) : '';
  if (home) {
    try { id = sessionStorage.getItem(currentKey) ?? ''; } catch { /* Storage is optional. */ }
  }
  return { path, home, id };
}

export async function openingChats(init: RequestInit) {
  const { id } = chatTarget();
  const opening = validChatId(id) ? id : 'recent';
  let before: string | null = null;
  const rows = await request<ConversationSummary[]>('conversations', {
    ...init, headers: { 'X-Pilot-Open-Chat': opening },
    onHeaders(headers) { before = headers.get('X-Pilot-Before'); }
  });
  return { rows, older: before ? { opening, before } : undefined };
}

// Keep write-ins in memory across navigation, separate from the ordinary message draft.
export class QuestionDraft {
  index = $state(0);
  error = $state('');
  choices = $state<{ pick: number; text: string }[]>([]);
  /** Web access was off while this form was open. If it is on by the time of the answer, that needs a second Send. */
  offline = false;
  constructor(readonly id: string, readonly questions: UserQuestion[], readonly text: string) {
    this.choices = questions.map(() => ({ pick: -1, text: '' }));
  }
}

class PendingSend {
  constructor(readonly questionId?: string) {}
  uploading = $state.raw<UploadProgress>();
  preview = $state.raw<Preview>();
  /** A try got no answer. The next one is on its way. */
  retrying = $state(false);
  /** Pilot first makes a separate copy of the project. */
  copying = $state(false);
}

// The list, drafts and pending sends survive navigation. Each selection gets
// its own stream, history requests and transient UI state.
export class ChatWorkspace {
  rows = $state.raw<ConversationSummary[]>([]);
  older = $state.raw<{ opening: string; before: string }>();
  mcpIssues = $state.raw<ConversationActivity['mcpIssues']>();
  byId = $derived(new Map(this.rows.map(row => [row.id, row])));
  // The open chat follows its own stream while connected. Otherwise the next poll takes over.
  #marks = new SvelteMap<string, ChatMark>();
  #polled = $state(false);
  // The server knows which results the owner has seen on any device. Each poll replaces the list.
  #listed = $state.raw<Listed[]>([]);
  // The places in each chat that were on screen here, with whether their reply was still running, and which of them the
  // server has yet to confirm.
  #seen = new Map<string, Map<number, boolean>>();
  #unconfirmed = $state.raw<ReadMark[]>([]);
  #reportTimer?: number;
  #reporting = false;
  // Requests of Mark all read that are on their way.
  #clearing = $state.raw<ReadMark[]>([]);
  // A result that waits for either needs no mark meanwhile.
  #unread = $derived(new Map(unseen(this.#listed, [...this.#unconfirmed, ...this.#clearing])));
  // When the server last confirmed a change to the list. A poll that left before can still show the old one.
  #confirmedAt = 0;
  #places = new Map<string, MessageTarget>();
  hasUnread = $derived(this.#unread.size > 0);
  /** The chats that need the owner, most urgent first and then by the newest result. */
  attention = $derived.by(() => {
    const found: { row: ConversationSummary; rank: number }[] = [];
    for (const id of new Set([...this.#marks.keys(), ...this.#unread.keys(), this.active.id])) {
      const row = this.byId.get(id), mark = this.mark(id);
      const rank = mark ? attentionOrder.indexOf(mark) : -1;
      if (row && rank >= 0) found.push({ row, rank });
    }
    return found.sort((a, b) => a.rank - b.rank).map(item => item.row);
  });
  search = $state('');
  readonly drafts = new Drafts();
  readonly runtime = new ChatRuntime(this);
  active = $state.raw(new ActiveConversation());
  archived = $state(false);
  error = $state('');
  #outbox = new SvelteMap<string, PendingSend>();
  #questions = new SvelteMap<string, QuestionDraft>();
  question = $derived(this.active.current?.pendingQuestionId && !this.active.accepted ? this.#questions.get(this.active.id) : undefined);
  #onSelect: (changed: boolean) => void;
  #unauthorized: (cause: unknown) => boolean;
  #session = 0;

  constructor(onSelect: (changed: boolean) => void, unauthorized: (cause: unknown) => boolean) {
    this.#onSelect = onSelect;
    this.#unauthorized = unauthorized;
  }

  pending = $derived(this.#outbox.get(this.active.id));
  sending = $derived(this.#outbox.size > 0);
  // The stream can deliver the committed user message before the POST returns.
  preview = $derived(this.active.accepted ??
    (this.pending?.preview && this.pending.preview.previousUser === this.active.latestUser ? this.pending.preview : undefined));
  busy = $derived(!!this.pending || this.active.busy);
  // Delivery belongs to the draft. A failed reply or a separate action can need attention at the same time.
  deliveryNotice = $derived.by(() => {
    if (this.busy) return;
    if (this.runtime.queueCheck?.matches) return this.active.queueNotice ?? 'Check the chat and any undelivered messages before sending again.';
    if (this.runtime.unconfirmed) return `Delivery is unconfirmed. Check ${this.active.id ? 'this chat' : 'recent chats'} before retrying.`;
  });
  composingDisabled = $derived(this.busy || !!this.active.accepted || (!!this.active.id && !this.active.current));
  controlsDisabled = $derived(this.composingDisabled || this.active.running);

  report = (cause: unknown) => {
    if (!this.#unauthorized(cause)) this.error = cause instanceof Error ? cause.message : 'Could not reach Pilot.';
  };

  /** Another device can have added, renamed or archived chats. A row that changes here meanwhile is newer than the answer. */
  async refreshRows(signal: AbortSignal) {
    const older = this.older;
    if (!older) {
      const before = this.byId;
      const rows = await request<ConversationSummary[]>('conversations', { signal });
      if (!signal.aborted) this.remember(rows, before);
      return;
    }
    const rows = await request<ConversationSummary[]>('conversations?before=' + encodeURIComponent(older.before), {
      signal, headers: { 'X-Pilot-Open-Chat': older.opening }
    });
    signal.throwIfAborted();
    if (older !== this.older) return;
    // The selected chat and activity updates can sit anywhere in ID order. Keep their newer state.
    const current = this.byId;
    this.rows = this.rows.concat(rows.filter(row => !current.has(row.id))).sort((a, b) => Number(b.id) - Number(a.id));
    this.older = undefined;
    if (this.active.id && !this.active.watch) this.restore(true);
  }

  // Publish once per response so a batch of changes rebuilds the list and its index just once.
  remember(input: ConversationSummary | ConversationSummary[], before = this.byId) {
    const current = this.byId;
    let changes: Map<string, ConversationSummary> | undefined;
    let archivedIds: Set<string> | undefined;
    for (const item of Array.isArray(input) ? input : [input]) {
      const { id, title, archived, pinnedAt, model, thinkingLevel, createdAt, yolo, offline, project, location, workspaceUnavailable, workspaceRevision } = item;
      const row = current.get(id);
      if (row !== before.get(id) || changes?.has(id) || (row?.workspaceRevision ?? 0) > (workspaceRevision ?? 0)) continue;
      const summary = { id, title, archived, pinnedAt, model, thinkingLevel, createdAt, yolo, offline, project, location, workspaceUnavailable, workspaceRevision };
      if (row && (Object.keys(summary) as (keyof ConversationSummary)[]).every(key => summary[key] === row[key])) continue;
      (changes ??= new Map()).set(id, summary);
      if (archived && !row?.archived) (archivedIds ??= new Set()).add(id);
    }
    if (!changes) return;
    if (archivedIds) {
      // Archiving on any device clears the results and hides the question. An earlier poll can still list them.
      this.#listed = this.#listed.filter(([chat]) => !archivedIds.has(chat));
      for (const id of archivedIds) if (this.#marks.get(id) === 'question') this.#marks.delete(id);
      this.#confirmedAt = performance.now();
    }
    const added = [...changes.values()].filter(row => !current.has(row.id));
    const rows = this.rows.map(row => changes.get(row.id) ?? row);
    this.rows = added.length ? added.reverse().concat(rows).sort((a, b) => b.createdAt - a.createdAt) : rows;
  }

  mark(id: string) {
    const mark = id === this.active.id && this.active.current && !this.#polled ? this.active.mark : this.#marks.get(id);
    const unread = this.#unread.get(id);
    return unread && (!mark || mark === 'running') ? unread.failures.length ? 'failed' : 'new' : mark;
  }
  /** How many replies in this chat the owner has not seen, and the first entry that is news to them. */
  unread(id: string) {
    const unread = this.#unread.get(id);
    if (!unread) return;
    const { replies, failures, toolErrors } = unread;
    return { replies: replies.length, toolError: !!toolErrors?.length,
      first: Math.min(replies.length ? entryOf(replies[0]) : Infinity, failures.length ? entryOf(failures[0]) : Infinity) };
  }
  /**
   * `asked` is when the poll left, by the page's clock, and `before` the chats at that moment. Returns false for one that is
   * out of date and changes nothing.
   */
  updateActivity({ waiting, asking, running, unread = [], mcpIssues, assistantName }: ConversationActivity, asked: number, before = this.byId) {
    if (asked < this.#confirmedAt) return false;
    if (assistantName !== this.runtime.agent?.assistantName) void this.runtime.refreshAgent();
    this.mcpIssues = mcpIssues;
    this.#polled = document.hidden || this.active.connection !== 'Connected';
    this.remember([...running, ...asking, ...waiting, ...unread], before);
    const marks = new Map<string, ChatMark>();
    for (const [mark, rows] of [['running', running], ['question', asking], ['approval', waiting]] as const) {
      for (const row of rows) marks.set(row.id, mark);
    }
    for (const id of this.#marks.keys()) if (!marks.has(id)) this.#marks.delete(id);
    for (const [id, mark] of marks) this.#marks.set(id, mark);
    // Replacing an empty list on each idle poll would regroup every sidebar title.
    if (unread.length || this.#listed.length) {
      this.#listed = unread.map(({ id, replies = [], failures = [], toolErrors }) => [id, { replies, failures, toolErrors }]);
    }
    void this.#report();
    return true;
  }

  /**
   * The end of this message is on screen, possibly while the reply `responseId` is still running. Every device can drop the
   * mark of a result there. The last poll need not have listed it: the result may be newer.
   */
  seen(id: string, messageId: string, responseId?: string) {
    const place = entryOf(messageId);
    // What came before that reply is complete.
    const running = !!responseId && place >= Number(responseId);
    const places = this.#seen.get(id) ?? new Map<number, boolean>();
    // The same place says something new once its reply has ended, or if the server lists it again.
    if (places.has(place) && (running || !places.get(place))) {
      const unread = this.#unread.get(id);
      const here = (result: string) => entryOf(result) === place;
      if (!unread?.replies.some(here) && !unread?.failures.some(here)) return;
    }
    this.#seen.set(id, places.set(place, running));
    this.#unconfirmed = [...this.#unconfirmed, { id, messageId, ...(running && { responseId }) }];
    // Several messages can come into view at once. One request reports them.
    this.#reportTimer ??= window.setTimeout(() => {
      this.#reportTimer = undefined;
      void this.#report();
    });
  }
  /**
   * Tell the server what the owner has seen in each chat, one request at a time. Each poll tries again what did not get
   * there, for example after a lost connection.
   */
  async #report() {
    if (this.#reporting) return;
    const session = this.#session;
    this.#reporting = true;
    while (this.#unconfirmed.length) {
      const marks = this.#unconfirmed.slice(0, markLimit);
      try {
        await reportRead(marks);
        if (session !== this.#session) return;
        this.#confirm(marks);
      } catch (cause) {
        if (session !== this.#session) return;
        if (!(cause instanceof ApiError) || cause.status >= 500) break;
        // The server would refuse them again. Seeing these results once more counts again.
        for (const { id } of marks) this.#seen.delete(id);
      }
      this.#unconfirmed = this.#unconfirmed.filter(mark => !marks.includes(mark));
    }
    this.#reporting = false;
  }
  #confirm(marks: ReadMark[]) {
    this.#listed = unseen(this.#listed, marks);
    this.#confirmedAt = performance.now();
  }
  /** The page may be about to close or lose its session. This repeats what a request on its way says, since that can still fail. */
  async flush() {
    const marks = [...this.#clearing, ...this.#unconfirmed], parts: ReadMark[][] = [];
    // The newest go first, in case the browser allows a closing page only so much.
    while (marks.length) parts.push(marks.splice(-markLimit));
    await Promise.all(parts.map(part => reportRead(part).catch(() => { /* The next poll sends them again if the page stays. */ })));
  }
  async markAllRead() {
    const session = this.#session;
    // This includes what a report has yet to confirm.
    const marks = this.#listed.flatMap(([id, { replies, failures }]) =>
      [...failures, ...replies].map(messageId => ({ id, messageId })));
    this.#clearing = [...this.#clearing, ...marks];
    try {
      for (let at = 0; at < marks.length && session === this.#session; at += markLimit) {
        const part = marks.slice(at, at + markLimit);
        await reportRead(part);
        if (session === this.#session) this.#confirm(part);
      }
    } catch (cause) {
      if (session === this.#session) this.report(cause);
    }
    this.#clearing = this.#clearing.filter(mark => !marks.includes(mark));
  }

  #reset(id = '') {
    const { current, id: previous, mark } = this.active;
    // The stream can know more than the last poll.
    if (current && !this.#polled) {
      if (mark) this.#marks.set(previous, mark);
      else this.#marks.delete(previous);
    }
    const place = this.active.place?.();
    if (place) this.#places.set(previous, place);
    else this.#places.delete(previous);
    this.active.close();
    this.active = new ActiveConversation(id);
    this.error = '';
    this.#onSelect(true);
  }
  clear() {
    ++this.#session;
    this.#reset();
    this.runtime.invalidate();
    this.rows = [];
    this.older = undefined;
    this.mcpIssues = undefined;
    this.#marks.clear();
    this.#listed = [];
    this.#seen.clear();
    this.#unconfirmed = [];
    this.#reporting = false;
    this.#clearing = [];
    this.#places.clear();
    this.search = '';
    this.#outbox.clear();
  }
  /** Remove unsent text when the owner signs out. A session that ends by itself keeps it. */
  forgetDrafts() {
    this.#questions.clear();
    this.drafts.clear();
  }

  #write(id: string, replace = false, hash = '') {
    let path = chatPath(id);
    if (this.archived !== !!this.byId.get(id)?.archived) path += this.archived ? '?view=archived' : '?view=recent';
    // The way to an unread result must not lead there again after a reload.
    if (!hash.startsWith('#end-')) path += hash;
    if (location.pathname + location.search + location.hash === path) return;
    // A pending first send or branch can finish while the phone sheet is open.
    const sheet = history.state?.sheet;
    history[replace || sheet ? 'replaceState' : 'pushState'](null, '', path);
    if (sheet) history.pushState({ sheet }, '');
  }

  restore(initial = false) {
    const { path, home, id: target } = chatTarget();
    const row = this.byId.get(target) ?? (home ? this.rows.find(item => !item.archived) : undefined);
    const missing = !home && path !== chatPath('') && !row;
    // Back can reach a different old chat. Close the previous chat now, then
    // start the new stream once the list confirms this is a top-level chat.
    if (missing && this.older && validChatId(target) && target !== this.older.opening) {
      this.#reset(target);
      return;
    }
    const view = new URLSearchParams(location.search).get('view');
    const id = row?.id ?? '';
    const place = this.active.id !== id ? this.#places.get(id) : undefined;
    if (initial || this.active.id !== id || missing) this.#select(id, undefined, !initial);
    else this.#onSelect(false);
    this.archived = !missing && (view === 'archived' || (view !== 'recent' && !!row?.archived));
    const hash = row && !home ? location.hash : '';
    this.#write(id, true, hash);
    this.#followHash(hash);
    if (place && !hash) this.jumpTo(place);
    if (missing) this.error = 'Conversation not found.';
  }
  #followHash(hash: string) {
    const target = /^#(?:message-([1-9]\d*\.\d+)|end-([1-9]\d*))$/.exec(hash);
    if (target) this.jumpTo({ messageId: target[1] ?? target[2], end: !target[1] });
    else this.active.jump = undefined;
  }
  jumpTo(target: JumpTarget) {
    this.active.follow = false;
    this.error = '';
    this.active.jump = target;
  }

  toggleArchiveFilter() {
    this.archived = !this.archived;
    this.#write(this.active.id);
  }
  choose({ id, archived }: Pick<ConversationSummary, 'id' | 'archived'>, hash = '') {
    this.archived = archived;
    this.#write(id, false, hash);
    if (!id || id !== this.active.id || !this.active.watch) this.#select(id);
    this.#followHash(hash);
  }
  #select(id: string, initial?: ConversationSnapshot, refresh = true) {
    this.#reset(id);
    try {
      if (id) sessionStorage.setItem(currentKey, id);
      else sessionStorage.removeItem(currentKey);
    } catch { /* Storage is optional. */ }
    if (!id) {
      this.search = '';
      this.runtime.openDraft();
      if (refresh && this.runtime.managed) void this.runtime.refreshAgent(true);
      return;
    }
    const chat = this.active;
    const apply = (snapshot: ConversationSnapshot) => {
      this.#polled = false;
      chat.transcript.apply(snapshot, !chat.follow);
      if (chat.accepted?.messageId && chat.reached(chat.accepted.messageId)) chat.accepted = undefined;
      // An updated stream can retire a form before the answer POST returns.
      const questionId = snapshot.pendingQuestionId;
      if (questionId !== this.#questions.get(id)?.id) {
        if (this.#outbox.get(id)?.questionId) this.#outbox.delete(id);
        const message = questionId && (snapshot.pendingQuestion ?? snapshot.messages.findLast(item => item.id === questionId));
        if (message && message.questions?.length) this.#questions.set(id, new QuestionDraft(message.id, message.questions, message.text));
        // A routine hides the form only while it runs, and the archive until the chat is restored.
        else if (snapshot.status !== 'running' && !snapshot.archived) this.#questions.delete(id);
      }
      const asked = this.#questions.get(id);
      if (asked && snapshot.offline) asked.offline = true;
      this.remember(snapshot);
    };
    const bound = initial ?? this.byId.get(id);
    this.runtime.addProject(bound?.project, bound?.location);
    if (initial) apply(initial);
    chat.watch = watchConversation(id, next => {
      chat.connection = 'Connected';
      apply(next);
    }, () => { chat.connection = 'Reconnecting'; },
    () => { chat.connection = 'Disconnected'; this.error = 'Reload to use this server version.'; },
    () => void this.runtime.refreshAgent());
  }
  // Other tabs read the settings again.
  announceSettings() {
    try { localStorage.setItem(workspaceSettingsKey, crypto.randomUUID()); } catch { /* Storage is optional. */ }
  }
  workspaceChanged = async () => {
    this.announceSettings();
    await this.runtime.refreshAgent(true);
  };

  /** Start new chats in the workspace and project of this chat with the web access that this chat has. */
  keepWebAccess = async () => {
    const session = this.#session;
    try {
      const { location, project, offline } = this.runtime;
      await this.runtime.savePreference('web-access', { location, project, offline });
    } catch (cause) { if (session === this.#session) this.report(cause); }
  };

  chooseWorkspace = (location: WorkspaceChoice, project?: string, copy?: true) => {
    if (this.active.id || location !== this.runtime.location) void this.change({ location, project });
    else if (project !== undefined) void this.change({ project });
    if (copy) this.runtime.updateDraft({ ...this.runtime.draft, copy });
  };

  change = async (patch: ConversationPatch, onFailure?: () => void) => {
    if (!this.active.id) {
      this.runtime.changeDraft(patch);
      if (patch.location !== undefined || patch.project !== undefined) this.error = '';
      return;
    }
    if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
      patch = { ...patch, expectedModel: this.runtime.model };
    }
    if (patch.location !== undefined || ((patch.yolo !== undefined || patch.offline !== undefined) && this.runtime.managed)) {
      patch = { ...patch, workspaceRevision: this.runtime.row?.workspaceRevision ?? 0 };
    }
    const owner = this.active;
    if (!await this.saveConversation(owner.id, patch) && owner === this.active) onFailure?.();
  };

  saveConversation = async (id: string, patch: ConversationPatch) => {
    const owner = this.active;
    const session = this.#session;
    const before = this.byId.get(id), written = this.drafts.get(id);
    owner.busy = true;
    this.error = '';
    try {
      const result = await api<ConversationSummary>('conversations/' + id + '?summary=1', 'PATCH', patch);
      if (session !== this.#session) return false;
      if (result?.id !== id || !validSummary(result)) throw new Error('Invalid conversation update.');
      // Once the stream has seen this workspace revision, it may already reflect newer approvals.
      const row = this.byId.get(id);
      if (row === before || (result.workspaceRevision ?? 0) > (row?.workspaceRevision ?? 0)) this.remember(result);
      else if (row) {
        // The stream, a refresh or another request has changed the chat meanwhile. Take only what is still as it was before.
        const merged = { ...row };
        for (const key of ['title', 'archived', 'pinnedAt'] as const) if (row[key] === before?.[key]) Object.assign(merged, { [key]: result[key] });
        this.remember(merged);
      }
      const draft = this.drafts.get(id);
      if (draft && (patch.model || (patch.offline !== undefined && draft === written))) {
        const { model, thinkingLevel, offline } = { ...result, ...draft.settings, ...patch };
        // A concurrent switch can change the returned summary after this selection.
        this.drafts.set(id, { ...draft, settings: { model, thinkingLevel: patch.model ? result.thinkingLevel : thinkingLevel, offline } });
      }
      // Even if the chat already had these values here, an open search refreshes and a poll under way is out of date.
      this.rows = this.rows.map(row => row.id === id ? { ...row } : row);
      if (owner === this.active && id === owner.id && patch.archived !== undefined) {
        this.archived = result.archived;
        this.#write(id, true);
      }
      return true;
    } catch (e) {
      if (owner === this.active) this.report(e);
      return false;
    } finally { owner.busy = false; }
  };

  prepareNewChat(source: ConversationSummary, draft?: Draft) {
    if (this.#outbox.has('')) {
      this.error = 'Wait for the message in New chat to finish sending.';
      return;
    }
    const pending = this.drafts.get('');
    if ((pending?.text || pending?.attachments.length) && !window.confirm(draft
      ? 'Replace your draft in New chat with this message and its files?' : 'Discard your draft and files in New chat?')) return;
    const { model, thinkingLevel, location, project, offline } = source;
    const binding = source.workspaceUnavailable || (!location && this.runtime.managed) ? { location: 'none' as const } : { location, project };
    const settings = { model, thinkingLevel, ...binding, offline: offline || undefined, yolo: false };
    this.drafts.set('', { ...(draft ?? { text: '', attachments: [] }), settings });
    return true;
  }

  async branch(message: ChatMessage) {
    const owner = this.active, source = owner.current;
    if (!source || this.controlsDisabled) return;
    const draft: Draft | undefined = message.role === 'user' ? {
      text: message.text, attachments: (message.attachments ?? []).map(file => 'text' in file
        ? { kind: 'text', ...file } : { kind: 'upload', uploadId: file.id, name: file.name, mimeType: file.mimeType, size: 0 })
    } : undefined;
    // Before the first prompt there is no Pi entry to fork. Let New chat create it on Send.
    if (draft && !owner.transcript.before && owner.transcript.rows[0]?.id === message.id) {
      if (!this.prepareNewChat(source, draft)) return;
      this.choose({ id: '', archived: false });
      if (source.workspaceUnavailable) this.error = 'The original workspace is unavailable. This draft has no workspace.';
      return true;
    }
    owner.busy = true;
    this.error = '';
    // Keep the same receipt through a lost response, including a reload or a new sign-in.
    const key = draftPrefix + 'branch:' + source.id + ':' + message.id;
    let requestId: string = crypto.randomUUID();
    try {
      try { requestId = sessionStorage.getItem(key) ?? requestId; sessionStorage.setItem(key, requestId); } catch { /* Storage is optional. */ }
      const next = await untilAnswered(() => api<ConversationSnapshot>('conversations/' + source.id + '/branches', 'POST', {
        messageId: message.id, requestId, expectedModel: source.model, offline: !!source.offline, workspaceRevision: source.workspaceRevision ?? 0
      }, controlTimeout()), () => this.active === owner);
      if (!next || this.active !== owner) return;
      if (next.branchedFrom?.id !== source.id || next.branchedFrom.messageId !== message.id) throw new Error('Branch not confirmed. Try again.');
      try { sessionStorage.removeItem(key); } catch { /* Storage is optional. */ }
      this.search = '';
      this.archived = next.archived;
      this.remember(next);
      this.#write(next.id);
      this.#select(next.id, next);
      if (draft && !this.drafts.has(next.id)) this.runtime.updateDraft(draft);
      return true;
    } catch (cause) { if (owner === this.active) this.report(cause); }
    finally { owner.busy = false; }
  }

  async answer(answers: QuestionReply['answers']) {
    const { question, active: { current } } = this;
    if (!question || !current || this.controlsDisabled) return;
    if (question.offline && !this.runtime.offline) {
      question.offline = false;
      question.error = 'Web access is on in this chat again. Send again to use it.';
      return;
    }
    const { id } = current;
    const pending = new PendingSend(question.id);
    this.#outbox.set(id, pending);
    this.error = question.error = '';
    try {
      const { offline } = this.runtime, timezone = browserTimezone();
      const messageId = await untilAnswered(() => postAnswer(current, { questionId: question.id, answers }, offline, timezone),
        () => this.#outbox.get(id) === pending);
      const chat = this.active;
      if (messageId && this.#outbox.get(id) === pending && chat.id === id && !chat.reached(messageId)) {
        chat.accepted = { messageId, text: 'Answer sent', files: [] };
      }
    } catch (cause) {
      if (this.#outbox.get(id) !== pending) return;
      if (id === this.active.id && this.#unauthorized(cause)) return;
      question.error = cause instanceof Error ? cause.message : 'Could not reach Pilot.';
      if (id === this.active.id && cause instanceof ApiError && cause.status === 409) this.active.watch?.resync();
    } finally {
      if (this.#outbox.get(id) === pending) this.#outbox.delete(id);
    }
  }

  // A send survives Back/Forward. Keep its draft locked by id, moving the lock
  // from the new-chat draft to the server id before starting the message POST.
  async send(followUp?: true) {
    let owner = this.active;
    let id = owner.id;
    if (this.busy || this.runtime.draftOutdated) return;
    let draft = this.runtime.draft;
    const expectedModel = this.runtime.model;
    const workspaceRevision = this.runtime.managed ? this.runtime.row?.workspaceRevision ?? 0 : undefined;
    let { offline } = this.runtime;
    const steerId = owner.current?.steering?.inputId;
    const input = { text: draft.text.trim(), files: draft.attachments.map(file => file.name), previousUser: owner.latestUser };
    const pending = new PendingSend();
    // A retry may already be in the transcript. Steers belong to the queue until picked up.
    if (!steerId && !draft.attempt) pending.preview = input;
    this.#outbox.set(id, pending);
    this.error = '';
    let cancelled = false, transfer: UploadProgress | undefined;
    // A press on Cancel can end after a retry has replaced the transfer that it began on.
    const cancel = () => {
      if (!transfer) return;
      cancelled = true;
      transfer.cancel();
    };
    const waiting = () => !cancelled && this.#outbox.get(id) === pending;
    const retrying = () => { pending.retrying = true; };
    // A failed try has saved the request ID with the draft.
    const latest = () => draft = this.drafts.get(id) ?? draft;
    try {
      let receipt: Awaited<ReturnType<typeof postMessage>>;
      if (!id) {
        let { creationSettings } = this.runtime;
        if (draft.copy) {
          pending.copying = true;
          const copy = await api<ProjectFolder>('settings/workspace/folders/' + encodeURIComponent(creationSettings.project!) + '/copies', 'POST',
            { title: firstTitle(draft) }, AbortSignal.timeout(300_000));
          if (this.#outbox.get(id) !== pending) return;
          pending.copying = false;
          creationSettings = { ...creationSettings, project: copy.name };
          // Another try works in the same copy.
          this.drafts.set(id, { ...latest(), copy: undefined, workspaceChosen: true, settings: { ...draft.settings!, project: copy.name } });
          if (owner === this.active) this.runtime.openDraft();
          void this.runtime.refreshAgent();
        }
        const confirmNewChat = () => owner === this.active &&
          window.confirm('The original message may have been sent. Check recent chats first. Send this draft in a new chat?');
        const created = await untilAnswered(() => createConversation(this.drafts, latest(), creationSettings, workspaceRevision, confirmNewChat), waiting, retrying);
        if (!created || this.#outbox.get(id) !== pending) return;
        if (created.error) {
          this.remember(created.snapshot);
          throw new Error(created.error);
        }
        this.#outbox.delete(id);
        id = created.snapshot.id;
        // A recovered receipt can belong to a chat with another send in flight.
        if (!this.#outbox.has(id)) this.#outbox.set(id, pending);
        if (created.draft) draft = created.draft;
        offline ||= !!created.snapshot.offline;
        receipt = created.receipt;
        if (owner === this.active) {
          this.archived = created.snapshot.archived;
          this.#write(id, true);
          this.#select(id, created.snapshot);
          owner = this.active;
        } else this.remember(created.snapshot);
      }
      receipt ??= await untilAnswered(restart => postMessage(this.drafts, id, latest(), {
        expectedModel, offline, workspaceRevision, steerId, followUp, waiting,
        onUpload(progress) {
          // A slow upload can outlast the whole retry window before the first message POST.
          if (!progress) { restart(); pending.retrying = false; }
          transfer = progress;
          pending.uploading = progress && { ...progress, cancel };
        },
        onEditedRetry() { pending.preview = input; }
      }), waiting, retrying);
      // Cancel leaves the draft intact. Moving focus to Message could turn a second Enter into a retry.
      if (!receipt) return;
      const chat = this.active;
      if (id === chat.id && this.#outbox.get(id) === pending) {
        const { messageId, id: submission } = receipt;
        if (messageId) {
          if (!chat.reached(messageId)) chat.accepted = { ...input, messageId };
        } else if (steerId) {
          // A steer can reach the transcript before we see it in the queue.
          onMissingUpdate(chat.watch?.resync, () => chat.latestUser === input.previousUser
            && chat.current?.steering?.inputId === steerId && !chat.current.steering.queued.some(item => item.id === submission));
        }
      }
    } catch (cause) {
      if (id === this.active.id && this.#outbox.get(id) === pending) {
        // The draft's unconfirmed-delivery notice still applies after the connection returns.
        if ((cause instanceof Unreachable || cause instanceof MissingReceipt) && !pending.uploading && this.drafts.get(id)?.attempt) return owner;
        if (!id && cause instanceof ApiError && cause.status !== 401 && this.runtime.location) void this.runtime.refreshAgent();
        const check = this.drafts.get(id)?.checkQueue;
        if (cause instanceof ApiError && cause.code === 'submission_conflict' && check && check !== draft.checkQueue) {
          this.active.queueNotice = cause.message;
        } else this.report(cause);
      }
    } finally {
      if (this.#outbox.get(id) === pending) this.#outbox.delete(id);
    }
    return owner;
  }
}
