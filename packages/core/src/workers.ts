import type { Context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  LiveDoc, SubmissionSettled, defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  type Conversation, type ConversationId, type SubmissionId, type TaskId, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { Chat, delegationTask, requireToolChat, type Metadata } from './chat.ts';
import { readAssistant } from './message-delivery.ts';
import { RuntimeError } from './errors.ts';
import { excerpt } from './history-excerpt.ts';
import { autoApproved } from './jobs.ts';
import { citationNote } from './search-metadata.ts';
import { graphemeSlice, messageLimit, modelFailureReasons, timeLimitError, type Delegation, type WebArtifactRef } from './contracts.ts';
import { modelFailure } from './model-failure.ts';
import { addResult, closeResult } from './unread.ts';
import { awaitingApproval } from './workspace-approval.ts';

export type Worker = {
  child: ConversationId; owner: TaskId; generation: TaskId; title: string;
  status: 'running' | 'completed' | 'failed' | 'stopped'; prompt?: string; submission?: SubmissionId;
  waiters?: TaskId[]; stopping?: true; error?: string; artifacts?: WebArtifactRef[];
  /** The first prompt of the run that gave this assignment and can still collect its result. */
  askedBy?: SubmissionId;
  /** Resume and an answer to a question can continue an earlier reply. */
  reply?: SubmissionId;
  /** The model that the user asked for. Without it, the task uses the one of the chat. */
  model?: string;
};
const Changed = defineSignal({ name: 'pilot.delegation-change', version: 1, schema: obj({}) });
const Slots = defineDoc<{ owners: TaskId[] }>({
  kind: 'pilot.delegation-slots', version: 1, scope: 'session', initial: () => ({ owners: [] }), checkpointWhen: () => true
});
const Assignment = defineDoc<{ child?: ConversationId }>({
  kind: 'pilot.delegation-assignment', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => true
});
const handle = str({ pattern: '^[1-9][0-9]*$' });
const assignment = str({ minLength: 1, maxLength: messageLimit });

export function createWorkers(options: {
  maxWorkers: number; now(): number;
  authorize(tx: Tx, parent: ConversationId): Promise<void>;
  prepare(tx: Tx, parentId: ConversationId, parent: Metadata, child: ConversationId, title: string, model?: string): Promise<void>;
  /** The ID of the connected model that this names. */
  findModel(name: string): string;
  beginBudget(tx: Tx, child: ConversationId, parent: Metadata, parentId: ConversationId, model?: string): Promise<void>;
  finishWait(parent: ConversationId): Promise<unknown>;
}) {
  const key = (w: Worker) => String(w.generation);
  function record(parent: Metadata | undefined, owner: TaskId) {
    const worker = parent?.delegations?.find(item => item.owner === owner);
    if (!worker) throw new Error('Delegated task record is missing.');
    return worker;
  }
  async function finish(tx: Tx, parent: ConversationId, w: Worker, status: Worker['status'], error?: string) {
    w.status = status;
    delete w.prompt; delete w.stopping;
    if (error) w.error = error;
    // The specialist records references in publication order, including earlier assignments.
    const { published } = await tx.doc(Chat, w.child);
    if (published) w.artifacts = published;
    const slots = await tx.doc(Slots);
    slots.owners = slots.owners.filter(id => id !== w.owner);
    // Pi reads nothing more once this commit has written something, as a signal does even for a wait that has just run out.
    await closeResult(tx, parent);
    const { run } = await tx.doc(LiveDoc, parent);
    // A reply that is being stopped collects nothing more.
    const collecting = run && !(await tx.task(run.taskId))?.abortRequested;
    const waiters = await Promise.all((w.waiters ?? []).map(waiter => tx.signal(waiter, Changed, key(w), {})));
    delete w.waiters;
    // Once that reply is over, nobody collects the result unless a later one waits for it. The chat says that there is one.
    if (status !== 'stopped' && !(collecting && (waiters.includes('delivered') || run.inputs.includes(w.askedBy!)))) {
      await addResult(tx, parent, `Delegated task “${w.title}” ${status === 'failed' ? 'failed' : 'finished'}.`, status === 'failed',
        { conversationId: String(w.child), title: w.title, status });
    }
    return { status: 'sleeping', signals: [Changed.key('next-' + key(w))], checkpoint: { phase: 'start' } } as const;
  }
  // Conversation ownership lets children survive a stopped parent response or a disconnected browser.
  // Each supervisor owns exactly one child, and durable request IDs deduplicate admission after a crash.
  const Supervisor = defineTask<null, { phase: 'start' | 'collect' }, null>({
    name: delegationTask, version: 1, initial: () => ({ phase: 'start' }),
    phases: {
      start: async (task, runtime, ctx) => {
        const stored = record(await runtime.snapshot(Chat, task.conversationId, ctx), task.id);
        const child = await runtime.conversation(stored.child, ctx);
        await runtime.commit(async tx => {
          const parent = await tx.doc(Chat, task.conversationId);
          const w = record(parent, task.id);
          if (w.stopping) return finish(tx, task.conversationId, w, 'stopped');
          try {
            await options.authorize(tx, task.conversationId);
            if (!child || !w.prompt) throw new Error('Delegated task assignment is unavailable.');
            await options.beginBudget(tx, w.child, parent, task.conversationId, w.model);
            w.submission = await child.admit(tx, { type: 'input', content: w.prompt, requestId: 'delegate:' + key(w),
              whenBusy: 'reject', notify: { taskId: task.id, key: key(w) } });
          } catch (error) {
            return finish(tx, task.conversationId, w, 'failed', error instanceof Error ? error.message : 'Delegated task admission failed.');
          }
          delete w.prompt;
          return { status: 'sleeping', signals: [SubmissionSettled.key(key(w)), Changed.key('cancel-' + key(w))], checkpoint: { phase: 'collect' } };
        }, ctx);
      },
      collect: async (task, runtime, ctx) => {
        const stored = record(await runtime.snapshot(Chat, task.conversationId, ctx), task.id);
        // The durable cancellation marker and signal are committed together. A crash at any
        // point repeats the abort before collecting, including HTTP cancellations without a caller to retry.
        if (stored.stopping) await (await runtime.conversation(stored.child, ctx))?.abort(ctx);
        return runtime.commit(async tx => {
          const w = record(await tx.doc(Chat, task.conversationId), task.id);
          const receipt = w.submission && await tx.submission(w.submission);
          if (receipt?.answer && (await readAssistant(tx, receipt.answer)).cutoff) return finish(tx, task.conversationId, w, 'failed');
          const reason = receipt?.status !== 'unanswered' ? undefined
            : receipt.reason === 'model_error' ? modelFailureReasons[modelFailure(receipt.detail).reason] : receipt.reason;
          return finish(tx, task.conversationId, w, receipt?.status === 'done' ? 'completed' : w.stopping ? 'stopped' : 'failed',
            reason === 'aborted' && !w.stopping && (await tx.doc(Chat, w.child)).timeLimit ? timeLimitError : reason);
        }, ctx);
      }
    },
    abort: (task, runtime, ctx) => runtime.commit(async tx => {
      const w = record(await tx.doc(Chat, task.conversationId), task.id);
      await finish(tx, task.conversationId, w, 'stopped');
      return { status: 'terminal', outcome: { status: 'aborted' } };
    }, ctx)
  });
  function owned(parent: Metadata, id: string) {
    const w = parent.delegations?.find(item => String(item.child) === id);
    if (!w) throw new RuntimeError(404, 'Choose a delegated task from this chat.');
    return w;
  }
  async function describe(tx: Tx, w: Worker) {
    let detail = w.error === 'turn_limit' ? 'The task reached its turn limit. Check completed actions before retrying.' : w.error ?? '';
    let status: Delegation['status'] = w.stopping ? 'stopping' : w.status;
    if (status === 'running') {
      const live = await tx.doc(LiveDoc, w.child);
      if (awaitingApproval(live.tools)) status = 'waiting';
      detail = (live.tools ?? []).filter(t => t.status !== 'done').map(t =>
        t.name + ' (' + t.status + ')' + (t.output ? '\n' + t.output.slice(-1024) : '')).join('\n');
    } else if ((w.status === 'completed' || w.status === 'failed') && w.submission) {
      const rec = await tx.submission(w.submission);
      if (rec?.answer) {
        const { assistant, cutoff } = await readAssistant(tx, rec.answer);
        const answer = assistant ? contentText(assistant.content) : '';
        // About 50 KiB in any script.
        detail = excerpt(answer, Math.floor(50 * 1024 * answer.length / (Buffer.byteLength(answer) || 1)));
        // Pi keeps the beginning of long tool results in summary prompts.
        const links = assistant && citationNote(assistant, detail);
        if (links) detail = links.trimStart() + '\n' + detail;
        if (cutoff) {
          w.status = status = 'failed';
          detail = [cutoff, detail].filter(Boolean).join('\n');
        }
      }
    }
    if (w.artifacts?.length) detail = 'Published artifacts: ' + w.artifacts.map(ref => `${ref.id} (${ref.title})`).join(', ') + '\n' + detail;
    const state = status === 'waiting' ? 'waiting for approval' : status;
    return { output: [{ type: 'text' as const, text: `Task ${w.child} ${state}.${detail ? '\n' + detail : ''}` }],
      details: { conversationId: w.child, title: w.title, status, ...(w.model && { model: w.model }), ...(w.artifacts?.length && { artifacts: w.artifacts.map(ref => ({ ...ref })) }) } };
  }
  async function assign(api: ToolExecutionApi, ctx: Context, prompt: string, id?: string, name?: string) {
    if (!prompt.trim() || prompt.length > messageLimit) throw new Error('Supply a task of 1 to ' + messageLimit + ' characters.');
    await requireToolChat(api, ctx);
    return api.commit(async tx => {
      const receipt = await tx.doc(Assignment, api.taskId);
      const parent = await tx.doc(Chat, api.conversationId);
      if (receipt.child) return describe(tx, owned(parent, String(receipt.child)));
      await options.authorize(tx, api.conversationId);
      const existing = id === undefined ? undefined : owned(parent, id);
      if (existing?.status === 'running') throw new Error('Wait for the task before continuing its conversation.');
      const slots = await tx.doc(Slots);
      // Check the durable owner records before refusing a slot abandoned by an aborted supervisor.
      if (slots.owners.length >= options.maxWorkers) {
        const owners = await Promise.all(slots.owners.map(id => tx.task(id)));
        slots.owners = owners.flatMap(owner => owner && owner.state.status !== 'terminal' ? [owner.id] : []);
      }
      if (slots.owners.length >= options.maxWorkers) throw new Error('All delegated task slots are busy. Wait for a task to finish.');
      let w: Worker;
      const title = graphemeSlice(prompt.trim(), 0, 160);
      const askedBy = (await tx.doc(LiveDoc, api.conversationId)).run?.inputs[0];
      if (existing) {
        const child = await tx.doc(Chat, existing.child);
        if (child.workspaceRevision !== (parent.routineWorkspace ?? parent).workspaceRevision) {
          throw new Error('This task belongs to an earlier workspace. Start a new delegated task.');
        }
        const next = 'next-' + key(existing);
        if (await tx.signal(existing.owner, Changed, next, {}) !== 'delivered') throw new Error('This delegated task can no longer accept a follow-up.');
        // A new assignment takes the current grant. A routine pinned to an earlier workspace has none.
        const approved = !parent.routineWorkspace && autoApproved(parent);
        if (approved) child.yoloScope = approved;
        else delete child.yoloScope;
        child.title = existing.title = title;
        existing.generation = api.taskId; existing.prompt = prompt; existing.status = 'running';
        existing.askedBy = askedBy; existing.reply = parent.reply;
        delete existing.submission; delete existing.error; delete existing.artifacts;
        w = existing;
      } else {
        const model = name?.trim() ? options.findModel(name) : undefined;
        const owner = await tx.createTask(Supervisor, null, { conversationId: api.conversationId, ownership: { kind: 'conversation' }, background: true });
        const { id: child } = await tx.createConversation({ ownership: { kind: 'task', taskId: owner } });
        await options.prepare(tx, api.conversationId, parent, child, title, model);
        w = { owner, child, title, generation: api.taskId, status: 'running', prompt, askedBy, reply: parent.reply, ...(model && { model }) };
        if (!parent.delegations) parent.delegations = [];
        parent.delegations.push(w);
      }
      slots.owners.push(w.owner);
      receipt.child = w.child;
      return { output: [{ type: 'text' as const, text: `Task ${w.child} started. Continue other work; use wait_delegate to collect its result.` }],
        details: { conversationId: w.child, title: w.title, status: w.status, ...(w.model && { model: w.model }) } };
    }, ctx);
  }
  async function markCancelled(tx: Tx, w: Worker) {
    if (w.status === 'running') {
      w.stopping = true;
      await tx.signal(w.owner, Changed, 'cancel-' + key(w), {});
    }
  }
  // Room for both ends of a long answer in any script. Pi would drop the end, where the conclusion usually is.
  const outputLimits = { maxBytes: 256 * 1024, maxLines: 52_000 };
  const extension = defineExtension({ name: 'pilot.delegate', tasks: [Supervisor], tools: [
    defineTool({ name: 'delegate', replay: 'safe', callers: ['model'],
      description: `Launch an independent task in parallel and return its ID immediately. Up to ${options.maxWorkers} run at a time across all chats. Include context and expected result. The child shares your model and workspace, lacks your transcript and cannot schedule or delegate. Split edits by file.`,
      parameters: obj({ task: assignment, model: opt(str({ maxLength: 200, description: 'Only if the user asks for another model: its name or a part of it.' })) }),
      execute: ({ task, model }, api, ctx) => assign(api, ctx, task, undefined, model) }),
    defineTool({ name: 'continue_delegate', replay: 'safe', callers: ['model'],
      description: 'Follow up on a finished task in its chat and workspace. Include any new context.',
      parameters: obj({ id: handle, task: assignment }), execute: ({ id, task }, api, ctx) => assign(api, ctx, task, id) }),
    defineTool({ name: 'delegation_status', replay: 'safe', callers: ['model'], outputLimits,
      description: 'Check task state, tools, recent output or final answer.',
      parameters: obj({ id: handle }), execute: ({ id }, api, ctx) => api.commit(async tx => describe(tx, owned(await tx.doc(Chat, api.conversationId), id)), ctx) }),
    defineTool({ name: 'wait_delegate', replay: 'safe', callers: ['model'], outputLimits,
      description: 'Wait for completion instead of polling. Timeout (default 300s) leaves the task running.',
      parameters: obj({ id: handle, seconds: opt(int({ minimum: 1, maximum: 300 })) }),
      async execute({ id, seconds = 300 }, api, ctx) {
        const result = await api.commit(async tx => {
          const parent = await tx.doc(Chat, api.conversationId);
          const w = owned(parent, id);
          if (api.wake || w.status !== 'running') {
            w.waiters = w.waiters?.filter(id => id !== api.taskId);
            const wait = parent.delegationWait;
            if (wait?.tasks.some(item => item.task === api.taskId)) {
              const now = options.now();
              parent.deadline += Math.max(0, Math.min(wait.until, now) - wait.start);
              wait.tasks = wait.tasks.filter(item => item.task !== api.taskId);
              if (!wait.tasks.length) delete parent.delegationWait;
              else { wait.start = now; wait.until = Math.max(...wait.tasks.map(item => item.until)); }
            }
            return describe(tx, w);
          }
          const start = options.now(), until = start + seconds * 1000;
          if (!w.waiters) w.waiters = [];
          w.waiters.push(api.taskId);
          if (!parent.delegationWait) parent.delegationWait = { tasks: [], start, until };
          const wait = parent.delegationWait;
          wait.tasks.push({ task: api.taskId, until });
          wait.until = Math.max(wait.until, until);
          return { kind: 'sleep' as const, signals: [Changed.key(key(w))], until: api.now() + seconds * 1000 };
        }, ctx);
        if (!('kind' in result)) void options.finishWait(api.conversationId).catch(() => {});
        return result;
      }
    }),
    defineTool({ name: 'cancel_delegate', replay: 'safe', callers: ['model'],
      description: 'Cancel the current assignment. Its transcript and any running workspace services remain.',
      parameters: obj({ id: handle }),
      async execute({ id }, api, ctx) {
        await api.commit(async tx => markCancelled(tx, owned(await tx.doc(Chat, api.conversationId), id)), ctx);
        return { output: [{ type: 'text', text: 'Task cancellation acknowledged.' }] };
      }
    })
  ] });
  return { extension, async cancel(parent: Conversation, id: string, assignmentId: string, ctx: Context) {
    await parent.commit(async tx => {
      const w = owned(await tx.doc(Chat, parent.id), id);
      // A follow-up reuses the child. Compare the assignment the user saw in the same commit as the signal.
      if (key(w) !== assignmentId) throw new RuntimeError(409, 'This task has a new assignment. Review it before cancelling.');
      await markCancelled(tx, w);
    }, ctx);
  } };
}
