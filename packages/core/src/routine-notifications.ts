import { LiveDoc, defineDocFamily, type ConversationId, type SubmissionId, type SubmissionRecord, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { timeLimitError } from './contracts.ts';
import { deliveryTask, readAnswer, type DeliveryTarget } from './message-delivery.ts';
import { addResult, closeResult } from './unread.ts';

export type RoutineNotification = {
  name: string; timezone: string; scheduledAt: number; startedAt?: number; finishedAt: number;
  status: 'completed' | 'failed' | 'stopped'; toolError?: true; detail: string;
};

export type RoutineNotifier = DeliveryTarget<RoutineNotification>;

type Occurrence = {
  destination: string; name: string; timezone: string; scheduledAt: number; dispatchedAt: number;
} & ({ error: string } | { submission: SubmissionId; run?: TaskId });

// A later occurrence can replace lastRun, or the operator can delete the routine before delivery.
// The submission also identifies an input withdrawn before its first generation.
const RoutineFlags = defineDocFamily<{ expired?: true; toolError?: true }, null>({
  kind: 'pilot.routine-deadline', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});

export function routineFlags(tx: Tx, chat: ConversationId, submission: SubmissionId) {
  return tx.doc(RoutineFlags, chat, 'submission:' + submission, null);
}

async function notification(
  tx: Tx, occurrence: Occurrence, receipt: SubmissionRecord | undefined, lastRun: TaskId | undefined, readyAt: number
): Promise<RoutineNotification> {
  const { name, timezone, scheduledAt, dispatchedAt } = occurrence;
  const base = { name, timezone, scheduledAt };
  if ('error' in occurrence) return { ...base, finishedAt: dispatchedAt, status: 'failed', detail: occurrence.error };
  const run = occurrence.run && await tx.task(occurrence.run);
  const answer = await readAnswer(tx, receipt);
  const { conversationId, entry } = answer.receipt;
  let finalId = lastRun ?? run?.id;
  if ('text' in answer) finalId = answer.task ?? finalId;
  else {
    const { runFailure } = await tx.doc(LiveDoc, conversationId);
    if (runFailure?.inputs.includes(occurrence.submission)) finalId = runFailure.taskId;
  }
  const final = finalId === undefined || finalId === run?.id ? run : await tx.task(finalId);
  const finishedAt = final?.endedAt ?? (occurrence.run === undefined ? readyAt : undefined);
  if (finishedAt === undefined) throw new Error('Missing terminal routine run.');
  // Pi timestamps a queued input when it is placed. A withdrawal has no entry and never started.
  const startedAt = run ? run.startedAt : entry && (await tx.entry(entry))?.model?.[0]?.timestamp;
  const timing = { ...base, ...(startedAt !== undefined && { startedAt }), finishedAt };
  if ('text' in answer) {
    const toolError = !answer.cutoff && (await routineFlags(tx, conversationId, occurrence.submission)).toolError;
    return { ...timing, status: answer.cutoff ? 'failed' : 'completed', ...(toolError && { toolError }), detail: answer.text };
  }
  if (answer.reason === 'aborted') {
    const { expired } = await routineFlags(tx, conversationId, occurrence.submission);
    return expired
      ? { ...timing, status: 'failed', detail: timeLimitError }
      : { ...timing, status: 'stopped', detail: '' };
  }
  return { ...timing, status: 'failed', detail: answer.failure ?? answer.reason.replaceAll('_', ' ') };
}

export function routineNotificationTask(notifier?: RoutineNotifier) {
  return deliveryTask('pilot.routine-notification', notifier,
    (input: Occurrence) => 'submission' in input ? input.submission : undefined, notification,
    async (tx, id, { name }) => {
      await closeResult(tx, id);
      await addResult(tx, id, `Pilot could not confirm delivery of “${name}” to Telegram. Check the channel.`, true);
    });
}
