import type { Context } from '@earendil-works/chord/context';
import {
  LiveDoc, defineExtension, type ConversationId, type SubmissionId, type TaskId, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { Chat, delegateParentId, latestEntry } from './chat.ts';
import { deliveryTask, type DeliveryTarget } from './message-delivery.ts';
import { openQuestions } from './questions.ts';
import { openPrompts, takeAlert, type Ended } from './unread.ts';
import { WorkspaceDecision } from './workspace-approval.ts';

/**
 * `ended` tells how a prompt went that the owner has not looked at since. Otherwise the chat waits: with `tool` for an
 * approval, and without it for an answer. Arguments and replies stay out because they can hold secrets.
 */
export type OwnerAlert = { conversationId: string; title: string; ended?: Ended; tool?: string; workspace?: string };
export type OwnerNotifier = DeliveryTarget<OwnerAlert>;

type Waiting = { destination: string; task: TaskId; approval?: Pick<OwnerAlert, 'tool' | 'workspace'> & { key: string } };
type Result = { destination: string; prompt?: SubmissionId };
const alertDelayMs = 60_000;

/**
 * Tell the owner about a request that still waits after a minute, at most once, and about a result that nobody has seen a
 * minute after it arrived.
 */
export function createOwnerAlerts(notifier: OwnerNotifier | undefined) {
  async function stillWaits(tx: Tx, id: ConversationId, { task, approval }: Waiting) {
    // A question ends its run. Nothing follows it in the chat until the user answers.
    if (!approval) return !(await tx.doc(LiveDoc, id)).run && (await latestEntry(tx, id))?.byTaskId === task;
    const call = await tx.task(task);
    return !!call && !call.abortRequested && call.state.status === 'sleeping'
      && !!call.state.signals?.some(item => item.signal === WorkspaceDecision.name && item.key === approval.key);
  }
  const Alert = deliveryTask('pilot.waiting-alert', notifier, (_input: Waiting) => undefined,
    async (tx, input, { id }): Promise<OwnerAlert | undefined> => {
      const parentId = await delegateParentId(tx, id);
      // The parent chat shows the requests of its specialists.
      const shown = await tx.doc(Chat, parentId ?? id);
      if (shown.archived || shown.delegations?.some(task => task.child === id && task.stopping) || !await stillWaits(tx, id, input)) return;
      return { conversationId: String(parentId ?? id), title: shown.title,
        ...(input.approval && { tool: input.approval.tool, workspace: input.approval.workspace }) };
    }, alertDelayMs);
  const Outcome = deliveryTask('pilot.result-alert', notifier, ({ prompt }: Result) => prompt,
    async (tx, _input, { id, retry }): Promise<OwnerAlert | undefined> => {
      // The other alert covers a reply that ends with a question.
      if ((await openQuestions(tx)).includes(id)) return;
      const ended = await takeAlert(tx, id, retry);
      if (ended) return { conversationId: String(id), title: (await tx.doc(Chat, id)).title, ended };
    }, alertDelayMs);
  /** Expect a result: from `prompt`, or from a routine that has just failed to start. */
  async function expect(tx: Tx, id: ConversationId, prompt?: SubmissionId) {
    if (notifier?.destination) await Outcome.enqueue(tx, id, { destination: notifier.destination, ...(prompt && { prompt }) });
  }
  return {
    extension: defineExtension({ name: 'pilot.waiting-alerts', tasks: [Alert.task, Outcome.task] }),
    expect,
    /** Cover the prompts from before the owner could be told. */
    async expectOpen(tx: Tx) {
      for (const { id, prompt } of await openPrompts(tx)) await expect(tx, id, prompt);
    },
    /** The key names one request of this tool call, so a call that runs again after a crash finds the same alert. */
    async watch(api: ToolExecutionApi, key: string, ctx: Context, approval?: Waiting['approval']) {
      if (!notifier?.destination) return;
      const input: Waiting = { destination: notifier.destination, task: api.taskId, ...(approval && { approval }) };
      await api.createTask(Alert.task, input, { key: 'alert-' + key, ownership: { kind: 'conversation' }, background: true }, ctx);
    }
  };
}
