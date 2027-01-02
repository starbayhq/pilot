import { setImmediate } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentState, Conversation, ConversationId, ConversationView, Cursor, EntryId, EntryRecord, Harness, InboxState, InputEntry, LiveState, Page, TaskId, ToolSlot, ToolTaskInput } from '@earendil-works/pi-durable';
import { AssistantEntry, CompactionEntry, ToolResultEntry, UserEntry, defineEntry } from '@earendil-works/pi-durable';
import type { AssistantMessage, Message, TextContent } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import type {
  ChatFile, ChatFiles, ChatMessage, ChatNote, ConversationSnapshot, ConversationSummary, Delegation, RetrySchedule,
  MessageAttachment, ModelFailureReason, WebArtifactRef, WebSource, WorkspaceApprovalRequest
} from './contracts.ts';
import { RuntimeError } from './errors.ts';
import { Report, RoutineFailure, UndoneReply, isAside, selectedModel, type Metadata, type Steer } from './chat.ts';
import { QuestionAnswer, questionsFrom } from './questions.ts';
import { chatNotes, chatSources, isCitationUrl, modelFailureReasons, questionTool, record, resumeLabel, timeLimitError } from './contracts.ts';
import { modelFailure } from './model-failure.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { publishArtifactTool, readArtifactTool, artifactMetadata } from './web-artifacts.ts';

// Pi loads model content, including image bytes, for every entry in a transcript window.
export const transcriptPageSize = 24;

export type AttachmentData = { text: string; attachments: MessageAttachment[] };
export const AttachmentMessage = defineEntry<AttachmentData>('pilot.attachment-message');
export const RoutineMessage = defineEntry<{ routineId: string; name: string; scheduledAt: number; workspaceName?: string }>('pilot.routine-message');
export const WorkspaceChange = defineEntry<{ text: string }>('pilot.workspace-change');
/** `automatic`: Pilot went on with a job by itself. The first time in a row, it says why the reply had failed. */
type ResumeData = { unanswered?: boolean; steers?: string[]; automatic?: true | ModelFailureReason };
// Entries written before this data existed have none.
export const ResumeMessage = defineEntry<ResumeData>('pilot.resume');
export function resumeText({ unanswered, steers = [], automatic }: ResumeData = {}) {
  return [...automatic ? [] : [resumeLabel(unanswered)], ...steers].join('\n\n');
}
export function isAutomatic(entry: InputEntry | EntryRecord) {
  return entry.kind === ResumeMessage.kind && !!(entry.data as ResumeData | undefined)?.automatic;
}

/** A text block that opens a message from Pilot to the model. `notice` is what the transcript shows instead. */
export type Notice = TextContent & { notice?: string };
export function noticeText(message: Message) {
  const first: Notice | undefined = message.role === 'user' && Array.isArray(message.content) && message.content[0]?.type === 'text'
    ? message.content[0] : undefined;
  return first?.notice;
}

// A queued input already has its entry kind and data, but no transcript ID yet.
export function isAttachmentInput(entry?: InputEntry): entry is InputEntry & { data: AttachmentData } {
  return entry?.kind === AttachmentMessage.kind;
}

export function approvalDenied(entry?: EntryRecord) {
  return ToolResultEntry.is(entry) && entry.data?.diagnostics.some(d => d.code === 'approval_denied');
}

function artifactRef(value: unknown): WebArtifactRef[] {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !('conversationId' in value)
      || typeof value.conversationId !== 'string' || !('title' in value) || typeof value.title !== 'string') return [];
  const revises = 'revises' in value && typeof value.revises === 'string' ? value.revises : undefined;
  return [{ id: value.id, conversationId: value.conversationId, title: value.title,
    ...('timestamp' in value && typeof value.timestamp === 'number' && { timestamp: value.timestamp }),
    ...('kind' in value && value.kind === 'file' && { kind: 'file' }), ...(revises !== undefined && { revises }) }];
}

/** Pending workspace requests by delegated conversation. */
export type SpecialistRequests = ReadonlyMap<ConversationId, NonNullable<Delegation['approvals']>>;

function delegateDetails(name: string, details: unknown) {
  if (!['delegate', 'continue_delegate', 'delegation_status', 'wait_delegate'].includes(name) || !details || typeof details !== 'object'
      || !('conversationId' in details) || typeof details.conversationId !== 'number'
      || !Number.isSafeInteger(details.conversationId) || details.conversationId < 1
      || !('title' in details) || typeof details.title !== 'string'
      || !('status' in details) || !['running', 'waiting', 'stopping', 'completed', 'failed', 'stopped'].includes(String(details.status))) return {};
  const artifacts = 'artifacts' in details && Array.isArray(details.artifacts) ? details.artifacts.flatMap(artifactRef) : [];
  return { delegation: {
    conversationId: String(details.conversationId), title: details.title, status: details.status as Delegation['status'],
    ...('model' in details && typeof details.model === 'string' && { model: details.model }), ...(artifacts.length && { artifacts })
  } };
}

// A rejected call's validation error repeats every argument it received. Publish calls keep the document out of the transcript view.
function withoutReceivedArguments(text: string) {
  const at = text.indexOf('\n\nReceived arguments:');
  return at < 0 ? text : text.slice(0, at) + (text.endsWith('\n</harness>') ? '\n</harness>' : '');
}

export function messageId(entry: EntryRecord, index: number) {
  return `${entry.id}.${index}`;
}

/** A decision on a call leaves its details empty. Pi measures the whole call, the wait for that decision included. */
function decided(details: unknown) {
  return !!details && typeof details === 'object' && !Object.keys(details).length;
}

export function chatMessage(entry: EntryRecord, message: Message, index: number): ChatMessage {
  const id = messageId(entry, index);
  if (message.role === 'user' && (AttachmentMessage.is(entry) || QuestionAnswer.is(entry))) {
    return { id, timestamp: message.timestamp, role: 'user', ...entry.data };
  }
  const base = { id, text: contentText(message.content), timestamp: message.timestamp };
  if (message.role === 'user' && RoutineMessage.is(entry)) return { ...base, role: 'user', routineName: entry.data.name, ...(entry.data.workspaceName && { workspaceName: entry.data.workspaceName }) };
  if (message.role === 'user' && ResumeMessage.is(entry)) {
    const text = resumeText(entry.data), failure = entry.data?.automatic;
    return text || !failure ? { ...base, role: 'user', text }
      : { ...base, role: 'system', notice: true, text: failure === true ? '' : `${modelFailureReasons[failure]} Pilot tries again by itself.` };
  }
  const notice = noticeText(message);
  if (notice) return { ...base, role: 'system', notice: true, text: notice };
  if (message.role === 'toolResult') {
    const questions = message.toolName === questionTool && questionsFrom(entry);
    if (questions) return { id, role: 'assistant', timestamp: message.timestamp, questions, text: questions.map(q => q.question).join('\n') };
    const pictureCount = message.content.filter(part => part.type === 'image').length;
    return { ...base, role: 'tool', callId: message.toolCallId, name: message.toolName, failed: message.isError,
      ...(pictureCount && { pictureCount }),
      ...(message.durationMs !== undefined && !decided(message.details) && { durationMs: message.durationMs }),
      ...(message.toolName === readArtifactTool && !message.isError && { text: 'Read saved artifact source.' }),
      ...((message.toolName === publishArtifactTool || message.toolName === questionTool) && message.isError && { text: withoutReceivedArguments(base.text) }),
      ...delegateDetails(message.toolName, message.details) };
  }
  if (CompactionEntry.is(entry)) return { ...base, role: 'system', compaction: true };
  if (message.role !== 'assistant') return { ...base, role: 'user' };

  const calls = message.content.flatMap(block => block.type === 'toolCall' && block.name !== questionTool
    ? [{ id: block.id, name: block.name, arguments: JSON.stringify(block.name === publishArtifactTool
      ? { title: block.arguments.title, revises: block.arguments.revises } : block.arguments, null, 2) }] : []);
  const { searches, sources } = readSearchMetadata(message);
  return {
    ...base, role: 'assistant', calls, failed: message.stopReason === 'error' || message.stopReason === 'aborted',
    ...(message.stopReason === 'length' && { outputLimited: true }),
    // Saved metadata keeps each search's last observed status. A search still
    // running when the stream ended or the host stopped was interrupted.
    ...(searches?.length && { searches: searches.map(search => search.status === 'running'
      ? { ...search, status: 'interrupted' as const } : search) }),
    ...(sources?.length && { sources })
  };
}

export function messages(entries: readonly EntryRecord[], chat?: ConversationId): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const entry of entries) {
    if (WorkspaceChange.is(entry) || UndoneReply.is(entry)) {
      result.push({ id: entry.id + '.0', role: 'system', workspaceChange: true, text: entry.data.text });
      continue;
    }
    if (RoutineFailure.is(entry)) {
      const { name, error, scheduledAt } = entry.data;
      result.push({ id: entry.id + '.0', role: 'system', failed: true, text: `Routine “${name}” could not start. ${error}`, timestamp: scheduledAt });
    }
    if (Report.is(entry)) {
      const { failed, ...data } = entry.data;
      if (chat && entry.conversationId !== chat) delete data.delegation;
      result.push({ id: entry.id + '.0', role: 'system', ...(failed ? { failed } : { workspaceChange: true }), ...data });
    }
    const artifact = artifactMetadata(entry);
    if (artifact) result.push({ id: `${entry.id}.0`, role: 'tool', text: '', artifact });
    entry.model?.forEach((message, index) => {
      if (message.role === 'system') return;
      const row = chatMessage(entry, message, index);
      if (row.notice && !row.text) return;
      if (message.role === 'assistant' && !row.text && !row.calls?.length && !row.searches && !row.sources
          && !row.outputLimited && message.content.some(b => b.type === 'toolCall' && b.name === questionTool)) return;
      if (index === 0 && entry.model?.length === 1 && (
        (row.role === 'user' && (UserEntry.is(entry) || AttachmentMessage.is(entry))) ||
        (AssistantEntry.is(entry) && message.role === 'assistant' && message.stopReason === 'stop'
          && !isEmptyReply(message) && !message.content.some(block => block.type === 'toolCall'))
      )) row.branchable = true;
      // An inherited tool result is history, not access to the original task's live transcript.
      if (chat && entry.conversationId !== chat) delete row.delegation;
      result.push(row);
    });
  }
  return result;
}

// SQLite can resolve every page in the same event-loop turn. Yield once even for
// short scans (a search may backfill many small chats), then about every 5 ms.
export async function* readPages<T>(read: (cursor?: Cursor) => Promise<Page<T, Cursor>>, signal?: AbortSignal) {
  let cursor: Cursor | undefined;
  let yieldAt = 0;
  do {
    if (performance.now() >= yieldAt) {
      await setImmediate();
      yieldAt = performance.now() + 5;
    }
    signal?.throwIfAborted();
    const page = await read(cursor);
    signal?.throwIfAborted();
    yield page.items;
    cursor = page.next;
  } while (cursor);
  signal?.throwIfAborted();
}

export type LogbookPaths = { logbookPath(path: unknown): path is string; savedPath(answer: string): string | undefined };
type FileProbe = { after?: EntryId; newest?: EntryId };

// The call can be on another page, and a later round can reuse its ID. Pi keeps the exact assistant entry on the task.
async function readPaths(chat: Conversation, task: TaskId, id: string) {
  return chat.commit(async tx => {
    const input = (await tx.task(task))?.input as ToolTaskInput | undefined;
    if (!input || !('assistant' in input)) return;
    const message = (await tx.entry(AssistantEntry, input.assistant))?.model?.[0];
    if (message?.role !== 'assistant') return;
    for (const call of message.content) {
      if (call.type === 'toolCall' && call.id === id && call.name === 'mcp__logbook__read') return call.arguments?.paths;
    }
  }, BACKGROUND_CONTEXT);
}

// Read Pi's branch-aware history in small batches. Its entries can include large model images.
// A cursor names the first entry still to examine and the first attachment, note or citation still to show in it.
// A probe checks both lists in one pass, stopping at the first match instead of filling a page.
export async function chatFiles(chat: Conversation, tasks: Metadata['delegations'], before: string | undefined, signal: AbortSignal,
  mode: 'files' | 'sources' | FileProbe, logbook?: LogbookPaths): Promise<ChatFiles> {
  const [upper, offset] = before === undefined ? [Number.MAX_SAFE_INTEGER, 0] : before.split('.').map(Number);
  if (before !== undefined && (!/^[1-9]\d*\.\d+$/.test(before) || !Number.isSafeInteger(upper) || !Number.isSafeInteger(offset))) {
    throw new RuntimeError(400, 'Invalid files cursor.');
  }
  const files: ChatFile[] = [], sources: ChatFiles['sources'] = mode === 'files' ? undefined : [];
  const notes: ChatNote[] = [];
  const topics = new Map<string, WebSource>();
  const delegated = new Map<string, ChatFile>();
  for (const task of tasks ?? []) for (const artifact of task.artifacts ?? []) {
    delegated.set(artifact.id, { artifact, messageId: 'task:' + task.child, timestamp: artifact.timestamp });
  }
  const probe = typeof mode === 'object' ? mode : undefined;
  const range = { maxEntryId: upper as EntryId, ...(probe?.after && { minEntryId: probe.after + 1 as EntryId }) };
  const pages = readPages(cursor => chat.entries(range, 4, cursor, BACKGROUND_CONTEXT), signal);
  let scanned = 0, uploads = 0, older = 0, noteOffset = 0;
  scan: for await (const batch of pages) for (const entry of batch) {
    if (probe) probe.newest ??= entry.id;
    else if (++scanned > 256 || uploads >= 8 || files.length > 200) { older = entry.id; break scan; }
    if (AttachmentMessage.is(entry) && entry.data.attachments.some(item => 'id' in item)) uploads++;
    const result = entry.model?.[0];
    const topic = result?.role === 'toolResult' && !result.isError && record(result.details) && result.details.forumTopic;
    if (record(topic) && typeof topic.title === 'string' && typeof topic.url === 'string' && isCitationUrl(topic.url) && !topics.has(topic.url))
      topics.set(topic.url, { title: topic.title, url: topic.url });
    if (sources) {
      let position = 0;
      for (const [index, message] of (entry.model ?? []).entries()) {
        if (message.role !== 'assistant') continue;
        const citations = readSearchMetadata(message).sources;
        if (!citations?.length) continue;
        for (const source of chatSources(messageId(entry, index), citations)) {
          if (++position <= offset && entry.id === upper) continue;
          if (sources.length === 200) return { files, sources, topics: topics.size ? [...topics.values()] : undefined, before: entry.id + '.' + (position - 1) };
          sources.push(source);
        }
      }
      if (mode === 'sources') continue;
    }
    if (logbook && ToolResultEntry.is(entry) && result?.role === 'toolResult' && !result.isError) {
      const { toolName, toolCallId, timestamp } = result;
      const saved = toolName === 'mcp__logbook__write' || toolName === 'mcp__logbook__edit';
      const paths = saved ? [logbook.savedPath(contentText(result.content))]
        : toolName === 'mcp__logbook__read' && entry.byTaskId && await readPaths(chat, entry.byTaskId, toolCallId);
      if (Array.isArray(paths)) for (const [index, path] of paths.entries()) {
        if ((entry.id === upper && index < offset) || !logbook.logbookPath(path)) continue;
        if (notes.length === 200) { older = entry.id; noteOffset = index; break scan; }
        notes.push({ path, saved, timestamp });
      }
    }
    const artifact = artifactMetadata(entry, true);
    if (artifact) files.push({ artifact, messageId: messageId(entry, 0), timestamp: artifact.timestamp });
    if (AttachmentMessage.is(entry)) {
      for (const [index, item] of entry.data.attachments.entries()) {
        if (entry.id === upper && index < offset) continue;
        files.push({ messageId: messageId(entry, 0), index, timestamp: entry.model?.[0]?.timestamp,
          attachment: 'id' in item ? item : { name: item.name } });
        if (files.length > 200) break;
      }
    }
    // A result may repeat earlier publications. Never follow a source chat's inherited delegation.
    if (entry.conversationId === chat.id) entry.model?.forEach((message, index) => {
      if (message.role !== 'toolResult') return;
      for (const ref of delegateDetails(message.toolName, message.details).delegation?.artifacts ?? []) {
        delegated.set(ref.id, { artifact: ref, messageId: messageId(entry, index), timestamp: ref.timestamp ?? message.timestamp });
      }
    });
    if (probe && (files.length || notes.length || sources?.length || topics.size || delegated.size)) break scan;
  }
  for (const [id, file] of delegated) if (Number(id) > older && Number(id) <= upper) files.push(file);
  const entry = (file: ChatFile) => 'artifact' in file ? Number(file.artifact.id) : parseInt(file.messageId, 10);
  files.sort((a, b) => entry(b) - entry(a));
  const next = files[200];
  return { files: files.slice(0, 200), sources, topics: topics.size ? [...topics.values()] : undefined, notes: notes.length ? chatNotes(notes) : undefined,
    before: next ? entry(next) + '.' + ('index' in next ? next.index : 0) : older ? older + '.' + noteOffset : undefined };
}

/** History is append-only. Remember which chats have files and how far we checked the others. */
export function createFileProbe() {
  const checked = new Map<ConversationId, { through: EntryId; found: boolean; logbook?: LogbookPaths }>();
  return async (chat: Conversation, tasks: Metadata['delegations'], signal: AbortSignal, logbook?: LogbookPaths) => {
    signal.throwIfAborted();
    if (tasks?.some(task => task.artifacts?.length)) return true;
    const saved = checked.get(chat.id);
    const prior = saved?.logbook === logbook ? saved : undefined;
    if (prior?.found) return true;
    const probe: FileProbe = { after: prior?.through };
    const page = await chatFiles(chat, undefined, undefined, signal, probe, logbook);
    const found = [page.files, page.notes, page.sources, page.topics].some(list => list?.length);
    // A cancelled or older scan must not advance the next reader's cursor.
    signal.throwIfAborted();
    if (probe.newest && checked.get(chat.id) === saved) {
      checked.set(chat.id, { through: probe.newest, found, logbook });
      if (checked.size > 64) checked.delete(checked.keys().next().value!);
    }
    return found;
  };
}

export const chatPageSize = 100;

/** Top-level conversations, newest first. Delegated children have an owner. */
export async function* topLevelPages(harness: Harness, signal?: AbortSignal) {
  const pages = readPages(cursor =>
    harness.commit(tx => tx.scanConversations({ order: 'descending' }, chatPageSize, cursor), BACKGROUND_CONTEXT), signal);
  for await (const items of pages) yield items.filter(row => !row.owner);
}

type WorkspaceStatus = Pick<ConversationSummary, 'location' | 'workspaceUnavailable' | 'yolo'>;

export function summary(id: ConversationId, meta: Metadata, agent: AgentState, workspace: WorkspaceStatus): ConversationSummary {
  const { title, project, archived, pinnedAt, workspaceRevision, createdAt } = meta;
  const { thinkingLevel } = agent;
  // Keep the wire order. Lists serialize faster on Node 26 without conditional spreads.
  const row = Object.assign({ id: String(id), title }, project ? { project } : null,
    { archived, thinkingLevel: thinkingLevel ?? null });
  return Object.assign(row, workspace, meta.offline ? { offline: true as const } : null, workspaceRevision ? { workspaceRevision } : null,
    { model: selectedModel(agent), createdAt }, pinnedAt === undefined ? null : { pinnedAt });
}

/**
 * A reply without an answer and without a tool call, as some models send after their last tool result. OpenAI’s models
 * mark a progress update, such as “I’ll check the totals”, as commentary.
 */
export function isEmptyReply({ content }: AssistantMessage) {
  return !content.some(block => block.type === 'toolCall'
    || (block.type === 'text' && block.text.trim() && !block.textSignature?.includes('"phase":"commentary"')));
}

export function resumableTask(id: ConversationId, meta: Metadata, live: LiveState, last?: EntryRecord): { taskId: TaskId; partial?: AssistantMessage } | undefined {
  if (live.run || meta.switchedSinceRun) return;
  const message = last?.model?.[0];
  const reply = message?.role === 'assistant' ? message : undefined;
  if (!live.runFailure) {
    if (meta.closeoutRun) return { taskId: meta.closeoutRun };
    // Pi keeps a length-limited answer in model context, so no excerpt is needed.
    if (last?.byTaskId && last.conversationId === id && reply && (reply.stopReason === 'length' || isEmptyReply(reply))) return { taskId: last.byTaskId };
    return;
  }
  const { taskId } = live.runFailure;
  // Never offer a prior attempt's text for a later failure without output.
  const cut = last?.byTaskId === taskId && (reply?.stopReason === 'aborted' || reply?.stopReason === 'error');
  return { taskId, ...(cut && { partial: reply }) };
}

/** Whether a failed run left nothing to resume from: no text and no tool result. */
export function isUnanswered({ runFailure }: LiveState, entries: readonly EntryRecord[]) {
  return !!runFailure && !entries.some(entry => entry.id >= (runFailure.first ?? 0) && entry.model?.some(message =>
    message.role === 'toolResult' || (message.role === 'assistant' && !!contentText(message.content).trim())));
}

/** Steering that was accepted but never placed, because its run failed first. Stop discards it, as the composer says. */
export function undelivered(meta: Metadata, { run, runFailure }: LiveState): Steer[] {
  const failed = !run && runFailure && (runFailure.reason !== 'aborted' || meta.timeLimit) ? runFailure : undefined;
  return meta.steers?.filter(steer => steer.lost || steer.interrupted || (failed && !failed.inputs.includes(steer.id))) ?? [];
}

function retrySchedule(retry: { from: number; at: number; error: string }): RetrySchedule {
  return { from: retry.from, at: retry.at, reason: modelFailure(retry.error).reason };
}

export function snapshot(
  meta: Metadata, view: ConversationView, contextWindow: ConversationSnapshot['contextWindow'], workspace: WorkspaceStatus,
  approvalRequest: (meta: Metadata, slot: ToolSlot) => WorkspaceApprovalRequest | undefined, requests?: SpecialistRequests,
  transcript = messages(view.entries, view.conversation.id), questionsEnabled = false,
  /** The entries before the window that routines which could not start have pushed out of it. */
  earlier: readonly EntryRecord[] = [],
  /** The entry of `meta.question` once the chat is idle. */
  kept?: EntryRecord
): ConversationSnapshot {
  const live: LiveState = view.docs['pi.live'] ?? {};
  const input = meta.interactive && live.run?.inputs[0];
  const inbox = view.docs['pi.inbox'] as InboxState | undefined;
  // The deadline aborts a run as Stop does. The chat's marker tells the two apart.
  const failure = live.run ? undefined : live.runFailure;
  const reason = failure?.reason;
  const error = reason === 'aborted' ? meta.timeLimit && timeLimitError : reason?.replaceAll('_', ' ');
  const generation = live.run && live.generation;
  const compactionFailure = live.compactionFailure;
  const partial = live.generation?.message;
  const { searches } = readSearchMetadata(partial);
  const recent = earlier.length ? [...earlier, ...view.entries] : view.entries;
  const last = live.run ? undefined : recent.findLast(entry => !isAside(entry));
  const resumable = !view.conversation.owner && !meta.archived && resumableTask(view.conversation.id, meta, live, last);
  const lost = undelivered(meta, live);
  const job = meta.job?.reply === meta.reply ? meta.job : undefined;
  const asked = kept ?? (!failure && !meta.closeoutRun && meta.interactive ? last : undefined);
  const question = questionsEnabled && asked && !meta.archived && !meta.switchedSinceRun
    && !view.conversation.owner && asked.model?.[0]?.role === 'toolResult'
    && asked.model[0].toolName === questionTool && messages([asked]).find(message => message.questions);
  return {
    ...summary(view.conversation.id, meta, view.docs['pi.agent'] as AgentState, workspace),
    ...(meta.branchedFrom && { branchedFrom: meta.branchedFrom }),
    messages: transcript, before: view.before, contextWindow,
    status: live.run ? 'running' : error ? 'failed' : reason === 'aborted' ? 'stopped' : 'idle',
    ...(live.run && { runId: String(live.run.taskId), responseId: String(live.run.first ?? live.run.taskId) }),
    ...(question && { pendingQuestionId: question.id, ...(!view.entries.includes(asked) && { pendingQuestion: question }) }),
    ...(input && { steering: { inputId: String(input), queued: (inbox?.items ?? []).flatMap(item =>
      item.mode !== 'write' && typeof item.content === 'string' && (item.mode === 'steer' || meta.steers?.some(s => s.id === item.id && s.followUp))
        ? [{ id: String(item.id), text: item.content, ...(item.mode === 'followUp' && { followUp: true as const }) }] : []) } }),
    ...(generation?.retry && { retry: { attempt: generation.attempt, ...retrySchedule(generation.retry) } }),
    ...(live.compactions?.length && { compactions: live.compactions.map(({ taskId, trigger, blocking, attempt, retry }) => ({
      taskId: String(taskId), trigger, blocking, attempt, ...(retry && { retry: retrySchedule(retry) })
    })) }),
    ...(compactionFailure && { lastCompactionFailure: { taskId: String(compactionFailure.taskId),
      trigger: compactionFailure.trigger, reason: modelFailure(compactionFailure.error).reason } }),
    ...(resumable && { resumableRunId: String(resumable.taskId), ...(isUnanswered(live, recent) && { unanswered: true as const }) }),
    ...(lost.length && { undelivered: lost.map(({ id, text, lost }) => ({ id: String(id), text, ...(lost && { earlier: true as const }) })) }),
    ...(meta.delegations?.length && { delegations: meta.delegations.map(task => {
      const approvals = task.stopping ? undefined : requests?.get(task.child);
      return {
        conversationId: String(task.child), assignmentId: String(task.generation), title: task.title,
        status: task.stopping ? 'stopping' as const : approvals?.length ? 'waiting' as const : task.status,
        ...(task.model && { model: task.model }), ...(task.artifacts?.length && { artifacts: task.artifacts }), ...(approvals?.length && { approvals })
      };
    }) }),
    ...(meta.plan && { plan: meta.plan }),
    ...(job && { job: { check: job.check, until: meta.deadline, ...(job.yoloScope && { trusted: true as const }), ...(job.result && { result: job.result, cost: job.cost, ms: job.ms, ...(job.budget?.spent && job.result !== 'passed' && { overBudget: true as const }) }),
      ...(job.retry?.at && !live.run && { retryAt: job.retry.at }) } }),
    partial: contentText(partial?.content ?? []),
    ...(searches?.length && { liveSearches: searches }),
    liveTools: live.tools?.map(tool => {
      const request = approvalRequest(meta, tool);
      const details = tool.status === 'running' && tool.details;
      const progress = details && typeof details === 'object' && 'mcpProgress' in details && details.mcpProgress;
      return {
        callId: tool.callId, name: tool.name, status: tool.status,
        output: tool.name === readArtifactTool ? '' : typeof progress === 'string' ? progress : tool.output ?? '',
        ...(request && { approval: request })
      };
    }) ?? [],
    ...(error && { error }),
    ...(failure?.reason === 'model_error' && { failureReason: modelFailure(failure.detail).reason })
  };
}
