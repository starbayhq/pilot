import type { AssistantMessage } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { LiveDoc, SubmissionSettled, defineTask, type ConversationId, type LiveState, type SubmissionId, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { Chat, entriesWithoutFailures, type Metadata } from './chat.ts';
import type { ModelFailureReason } from './contracts.ts';
import { activeJob } from './jobs.ts';
import { modelFailure } from './model-failure.ts';
import { isUnanswered, transcriptPageSize } from './view.ts';

// Nobody may be there to press Resume while a job works. No provider of a plan says when its limit resets, so Pilot tries again:
// soon at first, for a short outage, and then every half hour for about a day.
const waits = [1, 5, 15, 30];
const tryLimit = 48;
const busyMs = 60_000;
const passing: readonly ModelFailureReason[] = ['quota', 'rate_limit', 'unavailable', 'interrupted', 'service_discovery', 'chatgpt_refresh', 'grok_refresh'];

/**
 * Who watches the current attempt of a job. `tries` counts the attempts in a row that got nothing. Between two attempts,
 * `at` is when the next one is due, and `left` how long the job may still work.
 */
export type JobRetry = { task: TaskId; tries: number; at?: number; left?: number };

/** Why a reply failed, if the same request can succeed later without anybody’s help. */
export function passingFailure({ run, runFailure }: LiveState) {
  if (run || runFailure?.reason !== 'model_error') return;
  const errorMessage = (runFailure.detail ?? '').replace(/^Compaction failed: /, '');
  const { reason } = modelFailure(errorMessage);
  return passing.includes(reason) || (reason === 'unknown' && isRetryableAssistantError({ stopReason: 'error', errorMessage } as AssistantMessage)) ? reason : undefined;
}
/** Whether Pilot goes on with the chat’s job by itself, so its failure is not how the job ended. */
export function awaitsRetry(meta: Metadata, live: LiveState) {
  return !meta.archived && !!activeJob(meta)?.retry && !!passingFailure(live);
}

type Phase = { phase: 'watch' } | { phase: 'try'; runId: string };
const ended = 'ended';
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;

/** `resume` resolves to false while the chat can’t take the attempt yet. */
export function createJobRetry({ now, resume }: { now: () => number; resume: (chat: ConversationId, runId: string, watcher: TaskId) => Promise<boolean> }) {
  const Retry = defineTask<{ attempt: SubmissionId }, Phase, null>({
    name: 'pilot.job-retry', version: 1, initial: () => ({ phase: 'watch' }),
    phases: {
      watch: (task, runtime, ctx) => runtime.commit(async tx => {
        const checkpoint = { phase: 'watch' } as const;
        const meta = await tx.doc(Chat, task.conversationId), live = await tx.doc(LiveDoc, task.conversationId);
        const job = activeJob(meta);
        if (job?.retry?.task !== task.id) return done;
        // Each step of a reply is a task of its own. Pi signals the end of an input only if it had to queue.
        if (live.run) return { status: 'waiting', on: [live.run.taskId], policy: 'allSettled', checkpoint };
        if ((await tx.submission(task.input.attempt))?.status === 'queued') return { status: 'sleeping', signals: [SubmissionSettled.key(ended)], checkpoint };
        const reply = await entriesWithoutFailures(tx, { conversationId: task.conversationId, minEntryId: live.runFailure?.first }, transcriptPageSize);
        const tries = isUnanswered(live, reply) ? job.retry.tries : 0, left = meta.deadline - now();
        if (!awaitsRetry(meta, live) || left <= 0 || tries >= tryLimit) {
          delete job.retry;
          return done;
        }
        const until = runtime.now() + waits[Math.min(tries, waits.length - 1)] * 60_000;
        job.retry = { task: task.id, tries: tries + 1, at: until, left };
        return { status: 'sleeping', until, signals: [], checkpoint: { phase: 'try', runId: String(live.runFailure!.taskId) } };
      }, ctx),
      async try(task, runtime, ctx) {
        let started: boolean | undefined;
        try { started = await resume(task.conversationId, task.state.checkpoint.runId, task.id); }
        catch (error) {
          // Closing leaves the task for the next start.
          if (runtime.signal.aborted) throw error;
          runtime.report(error);
        }
        await runtime.commit(async tx => {
          const retry = activeJob(await tx.doc(Chat, task.conversationId))?.retry;
          if (started || retry?.task !== task.id) return done;
          if (started === undefined) {
            delete activeJob(await tx.doc(Chat, task.conversationId))!.retry;
            return done;
          }
          retry.at = runtime.now() + busyMs;
          return { status: 'sleeping', until: retry.at, signals: [], checkpoint: task.state.checkpoint };
        }, ctx);
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });
  return {
    task: Retry,
    /** Watches an attempt that this commit has admitted. */
    async watch(tx: Tx, conversationId: ConversationId, attempt: SubmissionId, tries = 0): Promise<JobRetry> {
      const task = await tx.createTask(Retry, { attempt }, { conversationId, ownership: { kind: 'conversation' }, background: true });
      tx.notifyQueuedInput(attempt, task, ended);
      return { task, tries };
    }
  };
}
