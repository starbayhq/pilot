import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AssistantEntry, LiveDoc, SubmissionSettled, defineTask, type ConversationId, type EntryId, type SubmissionId, type SubmissionRecord, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { isCitationUrl, modelFailureReasons } from './contracts.ts';
import { modelFailure } from './model-failure.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { isEmptyReply } from './view.ts';

export interface DeliveryTarget<Message> {
  /** The service, such as “Telegram”. */
  readonly name?: string;
  /** Nothing while nobody is connected. */
  readonly destination: string | undefined;
  /** Return a delay only when the service is known not to have accepted the message. */
  send(message: Message, signal: AbortSignal): Promise<void | { retryAfterMs: number }>;
}

// Pi settles length-limited replies as done, but skips every proposed tool call in that message.
export async function readAssistant(tx: Tx, answer: EntryId) {
  const entry = await tx.entry(AssistantEntry, answer);
  const assistant = entry?.model?.find(message => message.role === 'assistant');
  const cutoff = assistant?.stopReason === 'length' ? 'Response cut short at the model’s output limit.'
    + (assistant.content.some(block => block.type === 'toolCall') ? ' Pilot skipped the tool calls in this message.' : '')
    : assistant && isEmptyReply(assistant) ? 'The response finished without an answer.' : undefined;
  return { assistant, task: entry?.byTaskId, cutoff };
}

type Answer = { text: string; task?: TaskId; cutoff?: string; sources?: boolean } | { reason: string; failure?: string };
export async function readAnswer(tx: Tx, receipt?: SubmissionRecord): Promise<Answer & { receipt: SubmissionRecord }> {
  if (receipt?.status === 'unanswered') {
    const failure = receipt.reason === 'model_error' ? modelFailureReasons[modelFailure(receipt.detail).reason] : undefined;
    return { receipt, reason: receipt.reason, failure };
  }
  if (receipt?.type !== 'input' || receipt.status !== 'done') throw new Error('Missing terminal submission receipt.');
  const { assistant, task, cutoff } = await readAssistant(tx, receipt.answer);
  const text = assistant ? contentText(assistant.content).trim() : '';
  const sources = readSearchMetadata(assistant).sources?.some(source => isCitationUrl(source.url));
  return { receipt, sources, text: cutoff ? [cutoff, text].filter(Boolean).join('\n') : text, task, cutoff };
}

const first = { phase: 'send', attempt: 0 } as const;
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
type Phase = { phase: 'send'; attempt: number; run?: TaskId; readyAt?: number };

export function deliveryTask<Input extends { destination: string }, Message extends object>(
  name: string, target: DeliveryTarget<Message> | undefined, submissionOf: (input: Input) => SubmissionId | undefined,
  prepare: (tx: Tx, input: Input, receipt: SubmissionRecord | undefined, lastRun: TaskId | undefined, readyAt: number) => Promise<Message>,
  /** The message did not get through, or nobody knows whether it did. */
  lost: (tx: Tx, conversationId: ConversationId, input: Input) => Promise<void>
) {
  const Delivery = defineTask<Input, Phase, null>({
    name, version: 1, initial: () => first,
    phases: {
      send: async (task, runtime, ctx) => {
        const giveUp = async (tx: Tx): Promise<undefined> => { await lost(tx, task.conversationId, task.input); };
        const cancel = async (tx: Tx) => { await giveUp(tx); return done; };
        const checkpoint = task.state.checkpoint;
        const key = 'send-' + checkpoint.attempt;
        if (task.memos?.[key]) {
          await runtime.commit(giveUp, ctx);
          throw Object.assign(new Error('Message delivery is unconfirmed.'), { code: 'delivery_unconfirmed' });
        }
        let message: Message | undefined;
        const readyAt = checkpoint.readyAt ?? runtime.now();
        await runtime.commit(async tx => {
          const submission = submissionOf(task.input);
          let receipt: SubmissionRecord | undefined;
          if (submission !== undefined) {
            const { run } = await tx.doc(LiveDoc, task.conversationId);
            const active = run?.inputs.includes(submission);
            if (!active) receipt = await tx.submission(submission);
            // A retained follow-up can delay placement, and Stop can withdraw the input without ever starting it.
            if (receipt?.status === 'queued') return { status: 'sleeping', signals: [SubmissionSettled.key('reply')], checkpoint };
            // Tool rounds can change the owner. Pi settles the answer before its final afterRun hooks.
            if (run && (active || (run.afterRun && receipt?.answer && (await tx.entry(receipt.answer))?.byTaskId === run.taskId))) {
              return { status: 'waiting', on: [run.taskId], policy: 'allSettled', checkpoint: { ...checkpoint, run: run.taskId } };
            }
          }
          // Another account can connect at any moment, and then nobody gets the message.
          if (target?.destination !== task.input.destination) return cancel(tx);
          message = await prepare(tx, task.input, receipt, checkpoint.run, readyAt);
        }, ctx);
        if (message === undefined || !target) return;
        // A messenger may have no idempotency key. A crash after this marker must not repeat a possibly accepted POST.
        await runtime.memo(key, true, ctx);
        // Nothing may come between this and `send`.
        if (target.destination !== task.input.destination) return runtime.commit(cancel, ctx);
        let retry: Awaited<ReturnType<typeof target.send>>;
        try {
          retry = await target.send(message, runtime.signal);
          if (retry && checkpoint.attempt >= 6) throw Object.assign(new Error('Message delivery retries exhausted.'), { code: 'delivery_retries_exhausted' });
        } catch (error) {
          // After a restart, the marker says that this message is unconfirmed.
          if (!runtime.signal.aborted) await runtime.commit(giveUp, ctx);
          throw error;
        }
        if (!retry) return runtime.commit(() => done, ctx);
        const delay = Math.max(retry.retryAfterMs, 5000 * 2 ** checkpoint.attempt);
        await runtime.sleepUntil(runtime.now() + delay, { ...checkpoint, readyAt, attempt: checkpoint.attempt + 1 }, ctx);
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });
  return {
    task: Delivery,
    async enqueue(tx: Tx, conversationId: ConversationId, input: Input) {
      const task = await tx.createTask(Delivery, input, { conversationId, ownership: { kind: 'conversation' }, background: true });
      const id = submissionOf(input);
      if (id !== undefined) tx.notifyQueuedInput(id, task, 'reply');
    }
  };
}
