import type { Context } from '@earendil-works/chord/context';
import {
  CompactionEntry, defineDoc, defineDocFamily, defineEntry, type AgentState, type ConversationId, type EntryId, type EntryRecord, type SubmissionId, type TaskId,
  type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import type { ChatPlan, ConversationSnapshot, Delegation, WebArtifactRef, WorkspaceChoice } from './contracts.ts';
import { RuntimeError } from './errors.ts';
import type { JobRetry } from './job-retry.ts';
import type { Worker } from './workers.ts';

export type WorkspacePin = {
  project?: string; projectScope?: string; location?: WorkspaceChoice; workspaceRevision?: number;
};

export function selectedModel(agent: AgentState, expected?: string) {
  const id = agent.model ? agent.model.provider + '/' + agent.model.modelId : '';
  if (expected !== undefined && id !== expected) {
    throw new RuntimeError(409, 'The model changed. Review the selected model and try again.', 'submission_conflict');
  }
  return id;
}

export function checkWorkspaceRevision(meta: WorkspacePin, expected?: number) {
  if (expected !== undefined && expected !== (meta.workspaceRevision ?? 0)) {
    throw new RuntimeError(409, 'The workspace changed. Review the current workspace and try again.', 'workspace_revision_conflict');
  }
}

/** Refuses what the owner sent while a client showed web access off, if another client has turned it on since. */
export function checkOffline(meta: Metadata, expected?: boolean) {
  if (expected && !meta.offline) {
    throw new RuntimeError(409, 'Web access is on in this chat again. Review it and try again.', 'submission_conflict');
  }
}

// Only the binding crosses a workspace change. Approval grants belong to the interactive chat.
export function workspacePin({ location, project, projectScope, workspaceRevision }: WorkspacePin): WorkspacePin {
  return { ...(location && { location }), ...(project && { project }),
    ...(projectScope && { projectScope }), ...(workspaceRevision && { workspaceRevision }) };
}

// Initial chats hide tools that require a saved ID. Release just that group's
// declarations, keeping workspace grants and tools discovered through MCP.
export function revealControls(agent: AgentState, tools: readonly { name: string }[]) {
  const filter = agent.modelTools;
  if (!filter || Array.isArray(filter) || !filter.remove) return;
  const hidden = filter.remove;
  if (tools.every(tool => hidden.includes(tool.name))) {
    filter.remove = hidden.filter(name => !tools.some(tool => tool.name === name));
  }
}

export type Steer = { id: SubmissionId; text: string; followUp?: true; lost?: true; interrupted?: true };

export type InteractiveRun = {
  /** Up to eight placed user inputs, excluding Resume messages that carry no text from the user. */
  inputs: SubmissionId[];
  /** First input of a continuation, whether Resume or a reply to a question. */
  continuationId?: SubmissionId;
  /** Live and queued inputs whose client can display question forms. */
  questionInputs?: SubmissionId[];
  /** First input of the current attempt, including a steer that started a new run. */
  questionRun?: SubmissionId;
  /** Check the latest tool result for a normal typed reply only after ask_user ran. */
  asked?: true;
  /** Original prompt excerpt while the assistant waits for preferences. */
  titlePrompt?: string;
  /** Recover the caption without reopening a large file-bearing entry after compaction. */
  attachment?: { id: SubmissionId; caption?: string; names?: string };
};

/** `timeLimit` marks a deadline abort until the conversation's next run. */
export type Metadata = WorkspacePin & {
  branchedFrom?: ConversationSnapshot['branchedFrom'];
  /** Only interactive runs accept guidance from the web composer. */
  interactive?: false | InteractiveRun;
  /** The routine prompt or Telegram message that an automated run answers, also after Resume. */
  request?: SubmissionId;
  /** An earlier workspace for a scheduled run, retained for recovery and resume. Never inherits YOLO. */
  routineWorkspace?: WorkspacePin;
  switchedSinceRun?: true;
  /** A question that still waits for its answer, although a scheduled or Telegram prompt has followed it. */
  question?: EntryId;
  /** Last browser timezone supplied with an accepted message. Absent until a message includes one. */
  timezone?: string;
  /** The timezone of the routine that the current run carries out or works for. */
  routineZone?: string;
  delegations?: Worker[];
  /** Only specialists retain references for the supervisor. The entries own the files. */
  published?: WebArtifactRef[];
  delegationWait?: { tasks: { task: TaskId; until: number }[]; start: number; until: number };
  title: string; archived: boolean; createdAt: number; deadline: number; yoloScope?: string; timeLimit?: true;
  /** The chat goes without the extensions and tools marked `online`. Delegated tasks take it over with each assignment. */
  offline?: true;
  pinnedAt?: number;
  /** Completed interactive exchanges, capped at five. Absent for fixed titles. */
  autoTitleTurns?: number;
  /** A bounded workspace operation currently using its own timeout. */
  toolTime?: { startedAt: number; limitMs: number };
  /** One final window for a reply already streaming when the deadline arrives. */
  replyGraceMs?: number;
  /** The run whose last provider request was reserved for a text response. */
  closeoutRun?: TaskId;
  /** A failed summary that is worth repeating, because the model or its thinking level has changed since. */
  retrySummary?: TaskId;
  /** The newest message about a routine that could not start, and the last entry before it that is not one. */
  startFailure?: { entry: EntryId; after: EntryId | 0 };
  /** The message that the latest reply answers. Steering, Resume and answers to its questions belong to the same reply. */
  reply?: SubmissionId;
  /** The latest plan. An unfinished one stays for the reply that resumes the work. */
  plan?: ChatPlan;
  /** What the owner handed over with the message `reply`, and how it ended. `notices` counts how often Pilot sent the model back to work. */
  job?: { reply: SubmissionId; check: string; limitMs: number; yoloScope?: string; notices?: number; result?: 'passed' | 'open' | 'waiting'; retry?: JobRetry;
    /** How long it may still work once the background command it waits for has ended. */
    left?: number;
    /** It had passed when its reply went on with something else. */
    over?: true;
    /** When it started, and what the chat had cost by then. */
    started?: { at: number; cost: number };
    /** What the job may cost, and what the chat has cost once it has used that up. */
    budget?: { dollars: number; until: number; spent?: true };
    cost?: number; ms?: number };
  /** How often a background job has continued the chat since the last message. */
  wakes?: number;
  /** Accepted steering that no request has included yet. `lost`: its run failed first and another has started since, or its workspace was switched off. */
  steers?: Steer[];
};
export const Chat = defineDoc<Metadata>({
  kind: 'pilot.chat', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ title: 'New conversation', archived: false, createdAt: 0, deadline: 0 }),
  checkpointWhen: () => true
});

export function keepSteers(meta: Metadata, keep: (steer: Steer) => boolean) {
  const steers = meta.steers?.filter(keep);
  if (steers?.length) meta.steers = steers;
  else delete meta.steers;
}

// Pi forks can inherit our tools and hooks without belonging to Pilot. tx.doc would create a chat.
export async function requireToolChat(api: ToolExecutionApi, ctx: Context) {
  if (!await api.snapshot(Chat, api.conversationId, ctx)) throw new Error('This tool requires a Pilot chat.');
}

export const delegationTask = 'pilot.delegated-task';
export async function delegateParentId(tx: Tx, id: ConversationId) {
  const owner = (await tx.conversation(id))?.owner;
  if (owner && (await tx.task(owner.taskId))?.kind === delegationTask) return owner.conversationId;
}

// A later occurrence can replace lastRun, or the owner can delete the routine before its reply is read or delivered.
// The submission also identifies an input withdrawn before its first generation.
const RoutineFlags = defineDocFamily<{ expired?: true; toolError?: true }, null>({
  kind: 'pilot.routine-deadline', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});

export function routineFlags(tx: Tx, chat: ConversationId, submission: SubmissionId) {
  return tx.doc(RoutineFlags, chat, 'submission:' + submission, null);
}

/**
 * A scheduled prompt that could not start. The chat shows it, but the model never sees it. `after` is the last entry
 * before it that is not such a failure, or 0 if there is none. However many failures pile up, one read gets past them.
 */
export const RoutineFailure = defineEntry<{ name: string; error: string; scheduledAt: number; after: EntryId | 0 }>('pilot.routine-failure');
/** The delegated task that a report is about. */
export type TaskRef = Pick<Delegation, 'conversationId' | 'title' | 'status'>;
/** News that no reply tells: a delegated task has ended after the reply that started it, or Telegram did not get a message. The model never sees it. */
export const Report = defineEntry<{ text: string; failed?: true; delegation?: TaskRef }>('pilot.report');
/** The owner undid the file changes of the last reply. The chat shows `text`, and the model reads more about it. */
export const UndoneReply = defineEntry<{ text: string }>('pilot.undone-reply');
/**
 * Whether an entry can land between a reply and what the owner does with it. A background summary or a delegated task can
 * finish after a reply, a routine can fail to start while a question or a stopped reply waits, and the owner can undo its changes.
 */
export function isAside(entry: EntryRecord) {
  return CompactionEntry.is(entry) || RoutineFailure.is(entry) || Report.is(entry) || UndoneReply.is(entry);
}
/** The chat's newest entry in a range that is not an aside, and that `wanted` accepts. It loads one at a time, since a prompt can hold images. */
export async function latestEntry(tx: Tx, conversationId: ConversationId, { minEntryId, maxEntryId, wanted = () => true }:
  { minEntryId?: EntryId; maxEntryId?: EntryId; wanted?: (entry: EntryRecord) => boolean } = {}) {
  const upTo = async (maxEntryId: number) => (await tx.scanEntries({ conversationId, minEntryId, maxEntryId: maxEntryId as EntryId }, 1)).items[0];
  const latest = maxEntryId ?? await tx.latestEntryId(conversationId);
  let entry = latest && (maxEntryId ? await upTo(maxEntryId) : await tx.entry(latest));
  while (entry && (isAside(entry) || !wanted(entry))) {
    if (RoutineFailure.is(entry)) entry = entry.data.after ? await tx.entry(entry.data.after) : undefined;
    else entry = await upTo(entry.id - 1);
  }
  return entry && entry.id >= (minEntryId ?? 0) ? entry : undefined;
}
/** The newest entries in a range, up to `count` and oldest first, as if every routine had started. */
export async function entriesWithoutFailures(tx: Tx, query: { conversationId: ConversationId; minEntryId?: EntryId; maxEntryId?: EntryId }, count: number) {
  const found: EntryRecord[] = [];
  let { maxEntryId } = query;
  while (found.length < count) {
    const { items, next } = await tx.scanEntries({ ...query, maxEntryId }, count - found.length);
    found.push(...items.filter(entry => !RoutineFailure.is(entry)));
    const last = items.at(-1);
    if (!last || !next) break;
    // Get past the rest of a row of failures in one step.
    maxEntryId = (RoutineFailure.is(last) ? last.data.after : last.id - 1) as EntryId;
    if (maxEntryId < (query.minEntryId ?? 1)) break;
  }
  return found.reverse();
}
