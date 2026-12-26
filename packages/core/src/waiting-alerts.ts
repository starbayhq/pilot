import type { Context } from '@earendil-works/chord/context';
import {
  LiveDoc, defineExtension, type ConversationId, type TaskId, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { Chat, delegateParentId, latestEntry } from './chat.ts';
import { deliveryTask, type DeliveryTarget } from './message-delivery.ts';
import { WorkspaceDecision } from './workspace-approval.ts';

/** `tool` waits for approval. Without it, the chat waits for an answer. Arguments stay out because they can hold secrets. */
export type WaitingAlert = { conversationId: string; title: string; tool?: string; workspace?: string };
export type WaitingNotifier = DeliveryTarget<WaitingAlert>;

type Waiting = { destination: string; task: TaskId; approval?: Pick<WaitingAlert, 'tool' | 'workspace'> & { key: string } };
const alertDelayMs = 60_000;

/** Tell the owner about a request that still waits after a minute, at most once. */
export function createWaitingAlerts(notifier: WaitingNotifier | undefined) {
  async function stillWaits(tx: Tx, id: ConversationId, { task, approval }: Waiting) {
    // A question ends its run. Nothing follows it in the chat until the user answers.
    if (!approval) return !(await tx.doc(LiveDoc, id)).run && (await latestEntry(tx, id))?.byTaskId === task;
    const call = await tx.task(task);
    return !!call && !call.abortRequested && call.state.status === 'sleeping'
      && !!call.state.signals?.some(item => item.signal === WorkspaceDecision.name && item.key === approval.key);
  }
  const Alert = deliveryTask('pilot.waiting-alert', notifier, (_input: Waiting) => undefined,
    async (tx, input, _receipt, _run, _readyAt, id): Promise<WaitingAlert | undefined> => {
      const parentId = await delegateParentId(tx, id);
      // The parent chat shows the requests of its specialists.
      const shown = await tx.doc(Chat, parentId ?? id);
      if (shown.archived || shown.delegations?.some(task => task.child === id && task.stopping) || !await stillWaits(tx, id, input)) return;
      return { conversationId: String(parentId ?? id), title: shown.title,
        ...(input.approval && { tool: input.approval.tool, workspace: input.approval.workspace }) };
    }, alertDelayMs);
  return {
    extension: defineExtension({ name: 'pilot.waiting-alerts', tasks: [Alert.task] }),
    /** The key names one request of this tool call, so a call that runs again after a crash finds the same alert. */
    async watch(api: ToolExecutionApi, key: string, ctx: Context, approval?: Waiting['approval']) {
      if (!notifier) return;
      const input: Waiting = { destination: notifier.destination, task: api.taskId, ...(approval && { approval }) };
      await api.createTask(Alert.task, input, { key: 'alert-' + key, ownership: { kind: 'conversation' }, background: true }, ctx);
    }
  };
}
