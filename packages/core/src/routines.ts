/// <reference lib="esnext.temporal" />
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import { copyJson } from '@earendil-works/chord/json';
import {
  AgentDoc, LiveDoc, defineDoc, defineExtension, defineSignal, defineTask, defineTool, type Conversation, type ConversationHandle, type ConversationId, type EntryId, type Harness, type SubmissionId,
  type TaskId, type TaskInspection, type ToolExecutionApi, type ToolRegistration, type Tx
} from '@earendil-works/pi-durable';
import { bool, lit, num, obj, oneOf, opt, str, union, type Static } from '@earendil-works/pi-schema';
import {
  listedRoutine, workspaceName, messageLimit, requiresInteractiveSession, sameRoutineCondition, sameSchedule, serviceNamePattern, timeLimitError,
  type Routine, type RoutineCheck, type RoutineCondition, type RoutineGroup, type RoutineInput, type RoutineReview, type RoutineRun
} from './contracts.ts';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { readAssistant } from './message-delivery.ts';
import { modelFailure } from './model-failure.ts';
import { dueOccurrence, nextOccurrence } from './routine-schedule.ts';
import { routineNotificationTask, type RoutineNotifier } from './routine-notifications.ts';
import { Chat, RoutineFailure, checkOffline, checkWorkspaceRevision, requireToolChat, revealControls, routineFlags, selectedModel, workspacePin, type WorkspacePin } from './chat.ts';
import { addFailure, postResult } from './unread.ts';
import { topLevelPages } from './view.ts';
import { waitingForUser, type GuardedTool } from './workspace-approval.ts';

type StoredRun = { scheduledAt: number; submissionId?: SubmissionId; error?: string; entry?: EntryId };
type StoredRoutine = Omit<Routine, 'lastRun' | 'previousRuns'> & {
  workspace?: WorkspacePin;
  /** Only this revision and pending time can use the activation date to recover a changed timezone. */
  activeSince?: { from: number; next: number; revision: number };
  /** Keep the next cron match across clock changes. Older hosts may edit the schedule without clearing it. */
  pausedRun?: { at: number; revision: number };
  /** Only scheduled runs and checks advance this. Null before the first slot, absent in old stores. */
  lastSlot?: { at: number; wall: number; revision: number } | null;
  serviceState?: Exclude<RoutineCheck['status'], 'unavailable'>;
  /** `entry` shows the error in the chat. */
  lastRun: StoredRun | null;
  previous?: StoredRun[];
  /** The last failure, also after a run that started. The owner may not have seen it yet. */
  lastFailure?: { error: string; entry: EntryId };
};
type RoutineState = { items: StoredRoutine[]; alarm?: { id: TaskId; at: number } };
type Occurrence = { routineId: string; revision: number; dueAt: number };
type ObservedCheck = Occurrence & { observation: RoutineCheck };
type AlarmCheckpoint = { phase: 'wait' } | { phase: 'dispatch'; check?: ObservedCheck; busyRetries?: number };
export type RoutineServiceCheck = (condition: RoutineCondition, signal: AbortSignal) => Promise<RoutineCheck['status']>;
// A change stores a delta, so a dispatch records its receipt without writing every prompt again.
const Routines = defineDoc<RoutineState>({
  kind: 'pilot.routines', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
});
// The result and the mutation commit together. Recovery returns the original result even if the
// routine has since run, changed, or been deleted, rather than applying the tool a second time.
const ToolResult = defineDoc<{ text?: string }>({
  kind: 'pilot.routine-tool-result', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => true
});
const Changed = defineSignal({ name: 'pilot.routines-changed', version: 1, schema: obj({}) });
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
const retryMs = 5000;
// Split only the first five seconds of a full host into shorter waits for simultaneous reports.
const busyDelays = [125, 375, 1500, 3000];
const routineLimit = 50;
const timezone = str({ minLength: 1, maxLength: 128 });
const definitionFields = {
  name: str({ minLength: 1, maxLength: 160 }),
  prompt: str({ minLength: 1, maxLength: messageLimit }),
  schedule: union([
    obj({ kind: lit('once'), localTime: str({ minLength: 1, maxLength: 32 }), timezone }),
    obj({ kind: lit('cron'), expression: str({ minLength: 1, maxLength: 128 }), timezone })
  ])
};
const serviceCondition = obj({
  kind: lit('service'), name: str({ pattern: serviceNamePattern.source }), scope: opt(oneOf(['system', 'user']))
});
const reference = { id: str({ format: 'uuid' }), revision: num({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 }) };
const patchFields = { ...reference, name: opt(definitionFields.name), prompt: opt(definitionFields.prompt), schedule: opt(definitionFields.schedule) };
const withCondition = obj({ ...patchFields, condition: opt(union([serviceCondition, lit(false)])) });
/** What the client showed when the owner made a change. */
type Expected = { expectedModel?: string; offline?: boolean; expectedNextRunAt?: number };
type Change = (state: RoutineState, archived: boolean, workspace: WorkspacePin, fromTool: boolean) => StoredRoutine | undefined;
const output = (text: string) => ({ output: [{ type: 'text' as const, text }] });

// Tool results must stay valid JSON under Pi's 50 KiB limit, even with escaped Unicode.
function toolRoutine({ prompt, ...routine }: Routine) {
  let nextRunLocal = null;
  if (routine.nextRunAt !== null) {
    const when = Temporal.Instant.fromEpochMilliseconds(routine.nextRunAt);
    try { nextRunLocal = when.toZonedDateTimeISO(routine.schedule.timezone).toString(); }
    catch (error) {
      // The host may have lost the saved timezone. Keep the exact instant and the original schedule.
      if (!(error instanceof RangeError)) throw error;
      nextRunLocal = when.toString();
    }
  }
  const text = prompt.length <= 256 ? { prompt } : { promptPreview: prompt.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '') };
  return { ...routine, ...text, nextRunLocal };
}

function earliest(state: RoutineState) {
  let first: StoredRoutine | undefined;
  for (const item of state.items) {
    if (item.nextRunAt !== null && item.nextRunAt < (first?.nextRunAt ?? Infinity)) first = item;
  }
  return first;
}
function matchesOccurrence(item: StoredRoutine, occurrence?: Occurrence | ObservedCheck) {
  // A rename or prompt edit keeps an observation already saved while the chat was busy. Changing the service clears it.
  return occurrence?.routineId === item.id && occurrence.dueAt === item.nextRunAt
    && (occurrence.revision === item.revision || ('observation' in occurrence && isDeepStrictEqual(item.lastCheck, occurrence.observation)));
}
function find(state: RoutineState, id: string, revision?: number) {
  // UUIDs compare without regard to case.
  const key = id.toLowerCase();
  const item = state.items.find(item => item.id === key);
  if (!item) throw new RuntimeError(404, 'Routine not found in this chat.');
  if (revision !== undefined && revision !== item.revision) {
    throw new RuntimeError(409, 'This routine changed since you opened it. Reload it and try again.', 'routine_revision_conflict');
  }
  return item;
}
/** A change of a routine's definition or state, which an editor that loaded an earlier revision must not overwrite. */
function revise(item: StoredRoutine) {
  if (item.activeSince?.revision === item.revision) item.activeSince.revision++;
  if (item.pausedRun?.revision === item.revision) item.pausedRun.revision++;
  if (item.lastSlot?.revision === item.revision) item.lastSlot.revision++;
  item.revision++;
}
function advance(item: StoredRoutine, occurrence?: ReturnType<typeof dueOccurrence>) {
  item.nextRunAt = occurrence?.nextRunAt ?? null;
  if (occurrence && item.nextRunAt !== null) {
    const at = occurrence.scheduledAt;
    const offset = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(item.schedule.timezone).offsetNanoseconds;
    item.activeSince = { from: at, next: item.nextRunAt, revision: item.revision };
    item.lastSlot = { at, wall: at + offset / 1e6, revision: item.revision };
  }
}
function pause(item: StoredRoutine) {
  if (item.state !== 'active') return;
  discardStaleTiming(item);
  item.state = 'paused';
  revise(item);
  if (item.schedule.kind === 'cron' && item.nextRunAt !== null) {
    item.pausedRun = { at: item.nextRunAt, revision: item.revision };
  }
  item.nextRunAt = null;
}
// An older host can advance the alarm without editing the routine, or resume it at the same time.
function discardStaleTiming(item: StoredRoutine) {
  const saved = item.activeSince;
  // An edit while paused records only the pending time. An older host may have since run it.
  const timing = saved ?? item.pausedRun;
  if ((timing && timing.revision !== item.revision) || (saved && saved.next !== (item.nextRunAt ?? item.pausedRun?.at))) {
    delete item.activeSince;
    delete item.lastSlot;
  }
}
function nextAfterPause({ schedule, pausedRun, revision, activeSince, lastSlot, lastRun, previous, lastCheck }: StoredRoutine, now: number) {
  if (schedule.kind !== 'cron' || pausedRun?.revision !== revision) return nextOccurrence(schedule, now);
  const local = (at: number) => Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(schedule.timezone);
  const used = lastSlot === null || lastSlot?.revision === revision ? lastSlot : undefined;
  if (used) now = Math.max(now, used.at);
  else if (used === undefined && activeSince === undefined) {
    // After a dated resume, a scheduled run would have set lastSlot. Run now leaves the pending slot intact.
    const seen = Math.max(lastCheck?.checkedAt ?? now, lastRun?.scheduledAt ?? now, ...(previous ?? []).map(run => run.scheduledAt));
    now = Math.max(now, Math.min(seen, pausedRun.at - 1));
  }
  const future = (from: number) => dueOccurrence(schedule, from, now, used?.wall).nextRunAt;
  const next = future(now);
  if (next === pausedRun.at) return next;
  const change = local(now + 1).getTimeZoneTransition('previous');
  if (!change || (pausedRun.at >= change.epochMilliseconds && pausedRun.at <= now)) return next;
  const before = change.epochMilliseconds - 1;
  const repeat = (local(before).offsetNanoseconds - change.offsetNanoseconds) / 1e6;
  if (now > before + Math.abs(repeat)) return next;
  if (repeat > 0) {
    // A pause can span any number of missed runs. Only a slot in the first copy matters here.
    const usedFirst = used === undefined ? pausedRun.at > nextOccurrence(schedule, before - repeat) : used && used.at > before - repeat;
    if (!usedFirst) return next;
  }
  // Search under the current rules, keeping the transition but discarding all elapsed matches.
  return future(before);
}
async function skipRepeatedRun(item: StoredRoutine, next: number, receipt: (key: string) => Promise<unknown>) {
  if (item.schedule.kind !== 'cron' || item.lastSlot !== undefined || !item.lastRun) return next;
  // Older pauses discarded the pending time. A scheduled receipt for the first copy
  // survives Run now, even after it leaves the short run history.
  const local = Temporal.Instant.fromEpochMilliseconds(next).toZonedDateTimeISO(item.schedule.timezone);
  const first = local.toPlainDateTime().toZonedDateTime(local.timeZoneId, { disambiguation: 'earlier' }).epochMilliseconds;
  if (first === next || !await receipt(`routine:${item.id}:${first}`)) return next;
  // Let the calendar keep the second copy for schedules that cover every hour.
  return dueOccurrence(item.schedule, first, next - 1).nextRunAt!;
}
function validate(input: RoutineInput): RoutineInput {
  const name = input.name.trim();
  if (!name || name.length > 160) throw new RuntimeError(400, 'Use a routine name of 1 to 160 characters.');
  if (!input.prompt.trim() || input.prompt.length > messageLimit) throw new RuntimeError(400, `Supply a prompt of 1 to ${messageLimit} characters.`);
  const condition = input.condition;
  if (condition !== undefined) {
    if (input.schedule.kind !== 'cron') throw new RuntimeError(400, 'Service checks require a recurring schedule.');
    if (!condition || condition.kind !== 'service' || typeof condition.name !== 'string' || !serviceNamePattern.test(condition.name)
        || (condition.scope !== undefined && condition.scope !== 'system' && condition.scope !== 'user')) {
      throw new RuntimeError(400, 'Choose one local service name and a system or user scope.');
    }
  }
  return { name, prompt: input.prompt, schedule: input.schedule,
    ...(condition && { condition: { kind: condition.kind, name: condition.name, scope: condition.scope ?? 'system' } }) };
}
function recordRun(item: StoredRoutine, run: StoredRun) {
  // Keep only references. A manual and a scheduled run can share a timestamp.
  if (item.lastRun) item.previous = [item.lastRun, ...(item.previous ?? []).slice(0, 3)].map(entry => ({ ...entry }));
  item.lastRun = run;
}
// An extra receipt in a long list displaces one cached result instead of clearing the entire list.
const receiptSlots = 512;
type CompletedRuns = { id: SubmissionId; run: RoutineRun }[];
async function presentRun(tx: Tx, id: ConversationId, last: StoredRun, completed?: CompletedRuns, fromTool?: boolean): Promise<RoutineRun> {
  const cached = last.submissionId !== undefined && completed?.[last.submissionId % receiptSlots];
  if (cached && cached.id === last.submissionId) return { ...cached.run };
  const receipt = last.submissionId === undefined ? undefined : await tx.submission(last.submissionId);
  let reason = receipt?.status === 'unanswered' ? receipt.reason : last.error;
  let status: RoutineRun['status'];
  if (!receipt) status = 'failed';
  else if (receipt.status === 'done') {
    reason = receipt.answer && (await readAssistant(tx, receipt.answer)).cutoff;
    status = reason ? 'failed' : 'completed';
  } else if (receipt.status === 'unanswered') {
    if (reason === 'aborted' && (await routineFlags(tx, id, receipt.id)).expired) reason = timeLimitError;
    status = reason === 'aborted' ? 'stopped' : 'failed';
  } else {
    // A chat admits one input at a time. Only its unsettled receipt needs a live approval check.
    const { run, tools } = await tx.doc(LiveDoc, id);
    status = run?.inputs.includes(receipt.id) && await waitingForUser(tx, id, tools) ? 'waiting' : 'running';
  }
  const entry = receipt?.answer ?? receipt?.entry ?? last.entry;
  const toolError = receipt && status === 'completed' && (await routineFlags(tx, id, receipt.id)).toolError;
  const failure = receipt?.status === 'unanswered' && receipt.reason === 'model_error' && modelFailure(receipt.detail).reason;
  const lastRun = {
    scheduledAt: last.scheduledAt, status, ...(reason && { reason }), ...(entry && { messageId: entry + '.0' }),
    ...(!fromTool && receipt?.answer && receipt.entry && { promptId: receipt.entry + '.0' }),
    ...(failure && { failureReason: failure }), ...(toolError && { toolError })
  };
  // Terminal receipts and answers are immutable. Keep only the status summary for repeated polls.
  if (completed && receipt?.status === 'done') completed[receipt.id % receiptSlots] = { id: receipt.id, run: { ...lastRun } };
  return lastRun;
}
async function present(tx: Tx, id: ConversationId, item: StoredRoutine,
  { completed, fromTool, listedOnly }: { completed?: CompletedRuns; fromTool?: boolean; listedOnly?: boolean } = {}): Promise<Routine> {
  const { serviceState: _baseline, lastFailure: _failure, pausedRun: _paused, lastSlot: _slot, activeSince: _since,
    workspace, lastRun, previous, ...definition } = item;
  const routine: Routine = { ...definition, schedule: { ...item.schedule }, lastRun: lastRun && await presentRun(tx, id, lastRun, completed, fromTool),
    ...(workspace?.location && { workspaceName: workspaceName(workspace.location, workspace.project) }),
    ...(item.condition && { condition: { ...item.condition } }), ...(item.lastCheck && { lastCheck: { ...item.lastCheck } }) };
  if (!fromTool && previous && (!listedOnly || listedRoutine(routine))) {
    routine.previousRuns = await Promise.all(previous.map(run => presentRun(tx, id, run, completed)));
  }
  return routine;
}

/** Whether a chat has a routines document. Reading one never creates it, while `tx.doc()` does. */
export async function hasRoutines(harness: Harness, id: ConversationId) {
  return (await harness.snapshot(Routines, id, context)) !== undefined;
}
export function routineReader(harness: Harness) {
  const completed: CompletedRuns = [];
  async function list(id: ConversationId, listedOnly = false) {
    // A snapshot leaves chats without a routines document untouched.
    const state = await harness.snapshot(Routines, id, context);
    if (!state?.items.length) return [];
    const routines = await harness.commit(tx => Promise.all(state.items.map(item => present(tx, id, item, { completed, listedOnly }))), context);
    return listedOnly ? routines.filter(listedRoutine) : routines;
  }
  async function listAll(signal?: AbortSignal, listedOnly = false) {
    const groups: RoutineGroup[] = [];
    for await (const page of topLevelPages(harness, signal)) {
      for (const { id } of page) {
        const routines = await list(id, listedOnly);
        const meta = routines.length ? await harness.snapshot(Chat, id, context) : undefined;
        if (meta) groups.push({ conversationId: String(id), title: meta.title, archived: meta.archived, routines });
      }
    }
    return groups;
  }
  async function preview(id: ConversationId, routine: string, revision: number, schedule: RoutineInput['schedule']) {
    const item = find(await harness.snapshot(Routines, id, context) ?? { items: [] }, routine, revision);
    const serverNow = Date.now();
    if (sameSchedule(item.schedule, schedule)) {
      // The stored occurrence stays due until dispatch, even when the chat or host is busy.
      if (item.nextRunAt !== null) return { serverNow, nextRunAt: item.nextRunAt, stored: true };
      // Only a dispatched one-off can have no next occurrence. Resuming a past one-off throws.
      if (item.state === 'paused') {
        const paused = { ...item };
        discardStaleTiming(paused);
        const nextRunAt = await skipRepeatedRun(paused, nextAfterPause(paused, serverNow)!,
          key => harness.commit(tx => tx.submissionByRequest(id, key), context));
        return { serverNow, nextRunAt };
      }
    }
    return { serverNow, nextRunAt: nextOccurrence(schedule, serverNow) };
  }
  return { list, listAll, preview };
}

/** `byOwner` marks a run outside the schedule, so that it never counts as the occurrence of the same time. */
export type AdmitRoutine = (tx: Tx, item: Pick<StoredRoutine, 'id' | 'name' | 'prompt' | 'workspace'> & { timezone: string; requestId?: string }, scheduledAt: number, byOwner?: boolean) => Promise<SubmissionId | undefined>;
export function createRoutines(options: {
  enabled?: boolean;
  notifier?: RoutineNotifier;
  checkService?: RoutineServiceCheck;
  writable: (id: string) => Promise<Conversation>;
  checkModel: (id: string) => void;
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  prepare: (conv: ConversationHandle) => AdmitRoutine | null;
}) {
  const Notify = routineNotificationTask(options.notifier);
  // One background alarm per chat. Editing or pausing wakes the superseded alarm, even if the
  // host dies during the change. An already-woken invocation checks its identity in the dispatch commit.
  const Alarm = defineTask<{ at: number; checkpoint?: AlarmCheckpoint }, AlarmCheckpoint, null>({
    name: 'pilot.routine-alarm', version: 1, initial: input => input.checkpoint ?? { phase: 'wait' },
    phases: {
      wait: (task, runtime, ctx) => runtime.commit(() => ({
        status: 'sleeping', until: task.input.at, signals: [Changed.key('changed')], checkpoint: { phase: 'dispatch' }
      }), ctx),
      async dispatch(task, runtime, ctx) {
        const snapshot = await runtime.snapshot(Routines, task.conversationId, ctx);
        const candidate = snapshot?.alarm?.id === task.id && earliest(snapshot);
        let check = task.state.checkpoint.check;
        // The diagnostic can take seconds. Let chat admissions and routine edits proceed while it runs.
        if (candidate && candidate.condition && candidate.nextRunAt !== null
            && candidate.nextRunAt <= runtime.now() && !matchesOccurrence(candidate, check)) {
          let status: RoutineCheck['status'] = 'unavailable';
          try { status = await options.checkService?.(candidate.condition, runtime.signal) ?? 'unavailable'; }
          catch { /* Record an unavailable observation unless the task was cancelled. */ }
          runtime.signal.throwIfAborted();
          check = { routineId: candidate.id, revision: candidate.revision, dueAt: candidate.nextRunAt,
            observation: { status, checkedAt: runtime.now() } };
        }
        await options.exclusive(async () => {
          // Only a top-level chat has routines, and it keeps its ownership.
          const conv = (await runtime.conversation(task.conversationId, ctx))!;
          const admit = options.prepare(conv);
          let attempted: Occurrence | undefined;
          const attempt = (failure?: unknown) => runtime.commit(async tx => {
            const state = await tx.doc(Routines, conv.id);
            if (state.alarm?.id !== task.id) return done;
            const now = runtime.now();
            // Keep an observed change while waiting for admission or the next start, without advancing its baseline.
            const checkpoint = { phase: 'dispatch', ...(check && { check }) } as const;
            const retry = { status: 'sleeping', until: now + retryMs, checkpoint } as const;
            if (!admit) return retry;
            const item = earliest(state);
            const due = item?.nextRunAt;
            if (item && due != null && due <= now) {
              let lastRun: StoredRoutine['lastRun'] = null;
              if (failure === undefined) {
                attempted = { routineId: item.id, revision: item.revision, dueAt: due };
                const occurrence = dueOccurrence(item.schedule, due, now);
                const { scheduledAt } = occurrence;
                let prompt = item.prompt;
                let shouldRun = true;
                if (item.condition) {
                  // An edit can leave the alarm time unchanged while replacing the condition or due routine.
                  if (!check || !matchesOccurrence(item, check)) return retry;
                  item.lastCheck = check.observation;
                  const { status, checkedAt } = check.observation;
                  shouldRun = status !== 'unavailable' && item.serviceState !== undefined && item.serviceState !== status;
                  if (shouldRun) {
                    prompt += `\n\nThe ${item.condition.scope ?? 'system'} service ${item.condition.name} on the Pilot host changed from ${item.serviceState} to ${status}. This change was observed at ${new Date(checkedAt).toISOString()}.`;
                  }
                }
                if (shouldRun) {
                  try {
                    const submissionId = await admit(tx, { id: item.id, name: item.name, prompt, workspace: item.workspace, timezone: item.schedule.timezone }, scheduledAt);
                    if (submissionId !== undefined) lastRun = { scheduledAt, submissionId };
                  } catch (error) {
                    if (error instanceof AdmissionBusy) {
                      if (error.status === 429) {
                        const step = task.state.checkpoint.busyRetries ?? 0;
                        return { ...retry, until: now + (busyDelays[step] ?? retryMs),
                          checkpoint: { ...checkpoint, busyRetries: Math.min(step + 1, busyDelays.length) } };
                      }
                      return error.runTask === undefined ? retry : { status: 'waiting', on: [error.runTask], policy: 'any', checkpoint } as const;
                    }
                    if (!(error instanceof RuntimeError)) throw error;
                    lastRun = { scheduledAt, error: error.message };
                  }
                }
                const observed = item.lastCheck?.status;
                if (item.condition && observed && observed !== 'unavailable') item.serviceState = observed;
                advance(item, occurrence);
                if (item.nextRunAt === null) { item.state = 'finished'; revise(item); }
              } else if (matchesOccurrence(item, attempted)) {
                // Recover from the saved due time too. Starting fresh at 'now' can repeat a run when clocks go back.
                let occurrence;
                try { occurrence = dueOccurrence(item.schedule, due, now); } catch { /* Pause a broken calendar below. */ }
                lastRun = { scheduledAt: occurrence?.scheduledAt ?? due,
                  error: failure instanceof RuntimeError ? failure.message : 'Pilot could not send this prompt.' };
                advance(item, occurrence);
                if (item.nextRunAt === null) { item.state = item.schedule.kind === 'once' ? 'finished' : 'paused'; revise(item); }
              }
              if (lastRun) {
                const { error } = lastRun;
                if (error) {
                  lastRun.entry = await showFailure(tx, conv.id, item, lastRun.scheduledAt, error);
                  item.lastFailure = { error, entry: lastRun.entry };
                }
                recordRun(item, lastRun);
                await notify(tx, conv.id, item, lastRun, now);
              }
            }
            // Admission, its receipt, the next alarm and retiring this task are a single Pi commit.
            delete state.alarm;
            await rearm(tx, conv.id, state);
            return done;
          }, ctx);
          try { await attempt(); }
          catch (error) {
            // Closing leaves the task for the next start.
            if (runtime.signal.aborted) throw error;
            // An edit or pause can keep the alarm ID. Fail only the attempted occurrence and rearm any replacement.
            runtime.report(error);
            await attempt(error);
          }
        });
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });

  /**
   * Say in the chat why a scheduled prompt did not start, and list the chat as failed. A routine that keeps failing for
   * the same reason adds one message, and the next one only after the owner has seen it.
   */
  async function showFailure(tx: Tx, id: ConversationId, { name, lastFailure }: StoredRoutine, scheduledAt: number, error: string) {
    return addFailure(tx, id, lastFailure?.error === error ? lastFailure.entry : undefined, !!options.notifier, async after =>
      (await tx.appendEntry(RoutineFailure, id, { data: { name, error, scheduledAt, after } })).id);
  }
  async function notify(tx: Tx, id: ConversationId, item: StoredRoutine, lastRun: NonNullable<StoredRoutine['lastRun']>, now: number) {
    const destination = options.notifier?.destination;
    if (!destination) return;
    const { submissionId } = lastRun;
    const run = submissionId && (await tx.doc(LiveDoc, id)).run;
    const occurrence = run && submissionId
      ? { submission: submissionId, ...(run.inputs.includes(submissionId) && { run: run.taskId }) }
      : lastRun.error ? { error: lastRun.error } : undefined;
    if (occurrence) {
      await Notify.enqueue(tx, id, {
        destination, name: item.name, timezone: item.schedule.timezone,
        scheduledAt: lastRun.scheduledAt, dispatchedAt: now, ...occurrence
      });
      if (submissionId) await postResult(tx, id, submissionId);
    }
  }
  function arm(tx: Tx, conversationId: ConversationId, at: number, checkpoint?: AlarmCheckpoint) {
    return tx.createTask(Alarm, { at, ...(checkpoint && { checkpoint }) }, { conversationId, ownership: { kind: 'conversation' }, background: true });
  }
  async function rearm(tx: Tx, conversationId: ConversationId, state: RoutineState) {
    // A faulted alarm never wakes. Replace it, even when the time is unchanged.
    if (state.alarm && (await tx.task(state.alarm.id))?.state.status === 'terminal') delete state.alarm;
    const at = earliest(state)?.nextRunAt ?? undefined;
    if (at === state.alarm?.at) return;
    if (state.alarm) await tx.signal(state.alarm.id, Changed, 'changed', {});
    if (at === undefined) delete state.alarm;
    else state.alarm = { id: await arm(tx, conversationId, at), at };
  }
  /** Apply a change to the chat's routines, or to a copy that shows its result without saving it. */
  async function applyTo(state: RoutineState, tx: Tx, id: ConversationId, apply: Change, fromTool: boolean, expected: Expected = {}) {
    const chat = await tx.doc(Chat, id);
    const previous = new Map(state.items.map(({ id, revision, state, schedule }) => [id, { revision, state, schedule }]));
    const item = apply(state, chat.archived, fromTool && chat.routineWorkspace ? chat.routineWorkspace : chat, fromTool);
    const before = item && previous.get(item.id);
    // A replay returns the original routine even after a model, workspace or web access change.
    if (item && before?.revision !== item.revision) {
      checkOffline(chat, expected.offline);
      if (item.nextRunAt !== null && item.schedule.kind === 'cron' && (before?.state !== 'active' || !sameSchedule(before.schedule, item.schedule))) {
        if (before?.state === 'paused') item.nextRunAt = await skipRepeatedRun(item, item.nextRunAt, key => tx.submissionByRequest(id, key));
        find(state, item.id).activeSince = { from: Math.min(Date.now(), item.nextRunAt - 1), next: item.nextRunAt, revision: item.revision };
      }
      if (item.state === 'active' && expected.expectedNextRunAt !== undefined && item.nextRunAt !== expected.expectedNextRunAt) {
        throw new RuntimeError(409, 'The next time changed. Check it before saving again.', 'routine_schedule_conflict');
      }
    }
    if (item?.state === 'active') {
      const agent = await tx.doc(AgentDoc, id);
      // A connection can disappear while the routine editor is open. Keep existing receipts replayable.
      if (before?.state !== 'active') options.checkModel(selectedModel(agent, before ? undefined : expected.expectedModel));
      if (requiresInteractiveSession(agent.model?.provider)) throw new RuntimeError(409, 'Choose another model to schedule prompts.');
    }
    return item;
  }
  async function changeIn(tx: Tx, id: ConversationId, apply: Change, fromTool = false, expected?: Expected) {
    const state = await tx.doc(Routines, id);
    const count = state.items.length;
    const item = await applyTo(state, tx, id, apply, fromTool, expected);
    if (!count && item?.state === 'active') revealControls(await tx.doc(AgentDoc, id), controls);
    const result = item && await present(tx, id, item, { fromTool });
    await rearm(tx, id, state);
    return result;
  }
  async function change(chat: string, apply: Change, expected?: Expected) {
    const conv = await options.writable(chat);
    return conv.commit(tx => changeIn(tx, conv.id, apply, false, expected), context);
  }
  function checkActive(archived: boolean) {
    if (archived) throw new RuntimeError(409, 'Restore this chat before scheduling a prompt.');
  }
  function createChange(input: RoutineInput, id: string = randomUUID(), workspaceRevision?: number): Change {
    const definition = validate(input);
    const key = id.toLowerCase();
    const sameDefinition = (item: StoredRoutine) => item.name === definition.name && item.prompt === definition.prompt
      && sameSchedule(item.schedule, definition.schedule) && sameRoutineCondition(item.condition, definition.condition);
    return (state, archived, workspace, fromTool) => {
      const existing = state.items.find(item => item.id === key);
      if (existing) {
        if (sameDefinition(existing)) return existing;
        throw new RuntimeError(409, 'This routine ID is already in use.', 'routine_id_conflict');
      }
      checkWorkspaceRevision(workspace, workspaceRevision);
      if (definition.condition && !options.checkService) throw new RuntimeError(400, 'Local service checks are unavailable on this host.');
      checkActive(archived);
      const pin = workspace.location ? workspacePin(workspace) : undefined;
      if (fromTool) {
        const match = state.items.find(item => item.state === 'active' && sameDefinition(item) && isDeepStrictEqual(item.workspace, pin));
        if (match) return match;
      }
      // The chat shows how a one-off went, so one that was sent leaves room for the next routine.
      state.items = state.items.filter(item => item.state !== 'finished' || item.lastRun?.submissionId === undefined);
      if (state.items.length >= routineLimit) throw new RuntimeError(409, `A chat can have ${routineLimit} routines. Delete one to add another.`);
      const item: StoredRoutine = {
        ...(pin && { workspace: pin }),
        ...definition, id: key, revision: 1, state: 'active', nextRunAt: nextOccurrence(definition.schedule, Date.now()), lastRun: null, lastSlot: null
      };
      state.items.push(item);
      return item;
    };
  }
  function editChange(id: string, revision: number | undefined, update: (current: RoutineInput) => RoutineInput): Change {
    return (state, archived) => {
      const item = find(state, id, revision);
      const definition = validate(update(item));
      if (!sameSchedule(item.schedule, definition.schedule)) {
        const at = nextOccurrence(definition.schedule, Date.now());
        if (item.state === 'paused' && definition.schedule.kind === 'cron') item.pausedRun = { at, revision: item.revision };
        else delete item.pausedRun;
        delete item.activeSince;
        item.lastSlot = null;
        if (item.state !== 'paused') { checkActive(archived); item.state = 'active'; item.nextRunAt = at; }
      }
      if (!sameRoutineCondition(item.condition, definition.condition)) {
        if (definition.condition && !options.checkService) throw new RuntimeError(400, 'Local service checks are unavailable on this host.');
        delete item.serviceState;
        delete item.lastCheck;
        if (!definition.condition) delete item.condition;
      }
      Object.assign(item, definition);
      // The last run of a finished one-off used the text from before this edit, which the chat does not show.
      if (item.state === 'finished') { item.lastRun = null; delete item.previous; }
      revise(item);
      return item;
    };
  }
  function pauseChange(id: string, paused: boolean, revision?: number): Change {
    return (state, archived) => {
      const item = find(state, id, revision);
      if (paused) pause(item);
      else if (item.state === 'paused') {
        checkActive(archived);
        // A saved one-off names a valid time, so only its passing can stop it from resuming.
        discardStaleTiming(item);
        try { item.nextRunAt = nextAfterPause(item, Date.now()); }
        catch (error) { throw item.schedule.kind === 'once' ? new RuntimeError(409, 'This one-off time has passed. Edit its time to schedule it again.') : error; }
        delete item.pausedRun;
        item.state = 'active';
        revise(item);
      }
      return item;
    };
  }
  function removeChange(id: string, revision?: number): Change {
    return state => {
      const { id: removed } = find(state, id, revision);
      state.items = state.items.filter(item => item.id !== removed);
      return undefined;
    };
  }
  async function authorize(tx: Tx, id: ConversationId) {
    if (options.enabled === false) throw new Error('Routine tools are disabled.');
    const conversation = await tx.conversation(id);
    if (!conversation) throw new RuntimeError(404, 'Conversation not found.');
    if (conversation.owner) throw new RuntimeError(409, 'Use the parent conversation to manage routines.');
  }
  async function mutate(api: ToolExecutionApi, ctx: Context, apply: Change, removed?: string) {
    await requireToolChat(api, ctx);
    return api.commit(async tx => {
      await authorize(tx, api.conversationId);
      const receipt = await tx.doc(ToolResult, api.taskId);
      if (receipt.text !== undefined) return output(receipt.text);
      const result = await changeIn(tx, api.conversationId, apply, true);
      receipt.text = JSON.stringify(result ? toolRoutine(result) : { ok: true, id: removed });
      return output(receipt.text);
    }, ctx);
  }
  /**
   * What a tool call would schedule, for the user to approve. Undefined when it adds or changes no prompt that will run,
   * and no name that is sent to the routine channel.
   */
  async function review(api: ToolExecutionApi, ctx: Context, apply: Change): Promise<RoutineReview | undefined> {
    await requireToolChat(api, ctx);
    // Opening the document would create it in a chat without routines.
    const exists = await api.snapshot(Routines, api.conversationId, ctx) !== undefined;
    return api.commit(async tx => {
      await authorize(tx, api.conversationId);
      const receipt = await tx.doc(ToolResult, api.taskId);
      if (receipt.text !== undefined) return;
      const saved = exists ? (await tx.doc(Routines, api.conversationId)).items : [];
      const item = await applyTo({ items: saved.map(item => copyJson(item) as StoredRoutine) }, tx, api.conversationId, apply, true);
      const before = item && saved.find(({ id }) => id === item.id);
      if (!item || (before && (before.name === item.name || !options.notifier?.destination) && before.prompt === item.prompt && sameSchedule(before.schedule, item.schedule)
          && sameRoutineCondition(before.condition, item.condition) && (before.state === 'active' || item.state !== 'active'))) {
        // Save the result of reusing a routine with the decision not to ask. If the owner pauses or removes that routine
        // before the call runs, the call must not add another one. Every other change names a revision.
        if (item && before?.revision === item.revision) {
          const routine = await present(tx, api.conversationId, item, { fromTool: true });
          receipt.text = JSON.stringify(toolRoutine(routine));
        }
        return;
      }
      const { name, prompt, schedule, condition, workspace } = item;
      return { name, prompt, schedule, state: item.state, ...(condition && { condition }),
        ...(workspace?.location && { workspaceName: workspaceName(workspace.location, workspace.project) }) };
    }, ctx);
  }
  // A scheduled prompt runs later with nobody watching, so text that steers the model must not be able to add one.
  function schedulingTool<T extends object>(tool: Omit<ToolRegistration<T>, 'execute'>, change: (args: Static<T>) => Change): GuardedTool {
    return {
      ...defineTool({ ...tool, execute: (args, api, ctx) => mutate(api, ctx, change(args)) } as ToolRegistration<T>),
      approval: { scope: 'pilot.routines', review: (args, api, ctx) => review(api, ctx, change(args)) }
    };
  }
  const updateParameters: typeof withCondition = options.checkService ? withCondition : obj(patchFields);
  const extension = defineExtension({ name: 'pilot.routines', tasks: [Alarm, Notify.task], tools: [
    schedulingTool({ name: 'create_routine', replay: 'safe', callers: ['model'],
      // Update always has create alongside it. Describe the shared formats once and validate both calls in full.
      description: 'Schedule a self-contained prompt in this chat even with the browser closed. The user approves its schedule and prompt first. Runs with the current model in the workspace selected now. Switching workspaces resets automatic approvals. Reuses an identical active routine in this workspace revision. Confirm only on success using nextRunLocal.'
        + ' Use an IANA timezone (e.g. Asia/Kolkata). For once, set a future unambiguous localTime (YYYY-MM-DDTHH:mm, no offset). For cron, use five numeric fields (minute hour day-of-month month day-of-week, e.g. 0 7 * * * for 7 AM daily).'
        + (options.checkService ? ' Service conditions require cron. Watch a host systemd service or launchd label (default scope system). Run on active/inactive changes after the first stable check.' : ''),
      parameters: options.checkService ? obj({ ...definitionFields, condition: opt(serviceCondition) }) : obj(definitionFields) },
    input => createChange(input)),
    defineTool({ name: 'list_routines', replay: 'safe', callers: ['model'],
      description: 'List routines in this chat. For a full prompt pass readPrompt with id and revision. Pass next back as arguments to continue either result.',
      parameters: obj({ after: opt(reference.id), readPrompt: opt(obj({
        ...reference, offset: opt(num({ minimum: 0, maximum: messageLimit, multipleOf: 1 }))
      })) }),
      async execute({ readPrompt, after }, api, ctx) {
        const state = await api.snapshot(Routines, api.conversationId, ctx) ?? { items: [] };
        return api.commit(async tx => {
          await authorize(tx, api.conversationId);
          if (readPrompt) {
            const { id, revision, offset = 0 } = readPrompt;
            const { prompt } = find(state, id, revision);
            const remaining = offset ? Array.from(prompt).slice(offset) : undefined;
            const full = JSON.stringify({ text: remaining?.join('') ?? prompt });
            if (Buffer.byteLength(full) <= 50 * 1024) return output(full);
            // Each code point takes at most six JSON bytes, leaving 2 KiB for the cursor.
            const text = (remaining ?? Array.from(prompt)).slice(0, 8192).join('');
            const next = { readPrompt: { id, revision, offset: offset + 8192 } };
            return output(JSON.stringify({ text, next }));
          }
          const { items } = state;
          const start = after ? items.indexOf(find(state, after)) + 1 : 0;
          const end = start + 8;
          const page = await Promise.all(items.slice(start, end).map(item => present(tx, api.conversationId, item, { fromTool: true })));
          const next = end < items.length ? { after: items[end - 1].id } : undefined;
          return output(JSON.stringify({ routines: page.map(toolRoutine), next }));
        }, ctx);
      } }),
    schedulingTool({ name: 'update_routine', replay: 'safe', callers: ['model'],
      description: 'Use id and revision from list_routines. Send only changes in create_routine format. The user approves a new prompt or schedule. Never copy promptPreview into prompt. Paused stays paused.'
        + (options.checkService ? ' Set condition to false to remove the service check.' : ''),
      parameters: updateParameters },
    ({ id, revision, condition, ...changes }) => editChange(id, revision, current => {
      if (condition === undefined && !Object.keys(changes).length) throw new RuntimeError(400, 'Specify a routine change.');
      return { ...current, ...changes, condition: condition === false ? undefined : condition ?? current.condition };
    })),
    schedulingTool({ name: 'pause_routine', replay: 'safe', callers: ['model'],
      description: 'Set true to pause or false to resume at the next occurrence. The user approves a resume. Reschedule expired one-offs with update_routine.',
      parameters: obj({ ...reference, paused: bool() }) },
    ({ id, revision, paused }) => pauseChange(id, paused, revision)),
    defineTool({ name: 'delete_routine', replay: 'safe', callers: ['model'],
      description: 'Delete on user request. Stops future runs only.',
      parameters: obj(reference), execute: ({ id, revision }, api, ctx) => mutate(api, ctx, removeChange(id, revision), id) })
  ] });
  const controls = (extension.tools ?? []).filter(tool => tool.name !== 'create_routine' && tool.name !== 'list_routines');
  return {
    extension, controls,
    // At the restart limit Pi faults the task on resume, before either phase can run.
    // Replace only the current alarm and retain any service change waiting for admission.
    async recover(harness: Harness, tasks: readonly TaskInspection[], restartLimit: number) {
      for (const { record } of tasks) {
        if (record.kind !== Alarm.definition.name || record.version !== Alarm.definition.version) continue;
        // Archiving a chat pauses its routines, but a crash can come in between.
        const chat = await harness.snapshot(Chat, record.conversationId, context);
        if (chat?.archived) {
          await harness.commit(tx => this.archive(tx, record.conversationId), context);
          continue;
        }
        await harness.commit(async tx => {
          const state = await tx.doc(Routines, record.conversationId);
          const { alarm } = state;
          if (alarm?.id !== record.id) return;
          const shared = state.items.filter(item => item.nextRunAt === alarm.at).length > 1;
          // Node's timezone rules may have changed since the alarm was armed. Keep overdue slots for catch-up.
          for (const item of state.items) {
            const at = item.nextRunAt;
            if (at === null || item.schedule.kind !== 'cron') continue;
            try {
              discardStaleTiming(item);
              const saved = { ...item, pausedRun: { at, revision: item.revision } };
              let since = item.activeSince?.from;
              if (since === undefined) {
                const following = nextAfterPause(saved, at - 1)!;
                if (following === at) continue;
                // Older stores date the shared alarm, which can be replaced independently of this routine.
                // Keep the nearer match to the pending slot, looking back at most a day for an offset change.
                const from = at - Math.min(following - at, 86_400_000);
                const { scheduledAt } = dueOccurrence(item.schedule, from, at);
                // A sole alarm can postdate the earlier match even for a new routine. Without
                // its own alarm, only distrust that match after an old edit or resume.
                const armed = !shared && at === alarm.at ? record.startedAt : undefined;
                const uncertain = item.lastSlot === undefined && (armed !== undefined
                  ? scheduledAt <= armed
                  : item.revision > 1 && scheduledAt <= Date.now());
                since = Math.max(chat?.createdAt ?? -Infinity, (scheduledAt > from && !uncertain ? scheduledAt : at) - 1);
                // A manual run after the revised time did not consume the pending slot.
                saved.lastSlot ??= null;
              }
              const next = nextAfterPause(saved, since)!;
              if (next !== at) {
                item.nextRunAt = next;
                if (item.activeSince) item.activeSince.next = next;
              }
            } catch { /* Dispatch handles broken calendars. */ }
          }
          if (earliest(state)?.nextRunAt !== alarm.at) await rearm(tx, record.conversationId, state);
          else if ((record.restarts ?? 0) >= restartLimit && record.state.status === 'pending' && !record.abortRequested) {
            alarm.id = await arm(tx, record.conversationId, alarm.at, record.state.checkpoint as AlarmCheckpoint);
          }
        }, context);
      }
    },
    async requirePaused(tx: Tx, id: ConversationId, plan: string) {
      if (earliest(await tx.doc(Routines, id))) throw new RuntimeError(409, `Pause this chat’s routines before switching to ${plan}.`);
    },
    /** Pause the routines of an archived chat. Only for a chat with routines (`hasRoutines()`): this creates the document. */
    async archive(tx: Tx, id: ConversationId) {
      const state = await tx.doc(Routines, id);
      for (const item of state.items) pause(item);
      await rearm(tx, id, state);
    },
    async create(chat: string, input: RoutineInput, id?: string, workspaceRevision?: number, expected?: Expected) {
      return (await change(chat, createChange(input, id, workspaceRevision), expected))!;
    },
    /** Replace a routine's definition. With `revision`, only the routine at that revision: an editor's copy that is not current is refused. */
    async edit(chat: string, id: string, input: RoutineInput, revision?: number, expected?: Expected) {
      return (await change(chat, editChange(id, revision, () => input), expected))!;
    },
    async setPaused(chat: string, id: string, paused: boolean, revision?: number, expected?: Expected) {
      return (await change(chat, pauseChange(id, paused, revision), expected))!;
    },
    async remove(chat: string, id: string, revision?: number) {
      await change(chat, removeChange(id, revision));
    },
    /** Send the prompt now, as a scheduled run would, whatever the routine's state. Its schedule stays as it is. */
    async run(chat: string, id: string, revision?: number, expected?: Expected & { requestId?: string }) {
      const conv = await options.writable(chat);
      const ran = await options.exclusive(() => conv.commit(async tx => {
        const admit = options.prepare(conv);
        if (!admit) throw new RuntimeError(503, 'Pilot is shutting down.');
        const item = find(await tx.doc(Routines, conv.id), id, revision);
        // Check the revision first. A retry returns the current routine, even after the run leaves its history.
        const requestId = expected?.requestId ? `routine:${item.id}:now:${expected.requestId.toLowerCase()}` : undefined;
        if (requestId && await tx.submissionByRequest(conv.id, requestId)) return copyJson(item) as StoredRoutine;
        checkOffline(await tx.doc(Chat, conv.id), expected?.offline);
        const { condition, name, workspace, schedule: { timezone } } = item;
        const prompt = item.prompt + (condition ? `\n\nThe owner started this run. Pilot did not observe a change of the ${condition.scope ?? 'system'} service ${condition.name}.` : '');
        const now = Date.now();
        const submissionId = await admit(tx, { id: item.id, name, prompt, workspace, timezone, requestId }, now, true);
        if (submissionId !== undefined) {
          const run = { scheduledAt: now, submissionId };
          recordRun(item, run);
          await notify(tx, conv.id, item, run, now);
        }
        return copyJson(item) as StoredRoutine;
      }, context));
      // Pi can read the new submission only in a later commit. Another device may have changed or deleted the routine by then.
      return conv.commit(tx => present(tx, conv.id, ran), context);
    }
  };
}
