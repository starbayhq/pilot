import { modelFailureReasons, routineStatus, timeLimitError, type ChatCompaction, type ChatPlan, type ConversationSnapshot, type Delegation, type ModelFailureReason, type RetrySchedule, type RoutineRun } from '@starbayhq/pilot-core/contracts';

function waitLabel(retry: RetrySchedule, now: number) {
  // A client clock behind the host still shows the scheduled window, not the skew.
  const seconds = Math.ceil((retry.at - Math.max(now, retry.from)) / 1000);
  if (seconds <= 0) return 'now';
  return `in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

export function describeRetry(retry: RetrySchedule, attempt: number, action: string, now: number) {
  return `${action} ${waitLabel(retry, now)} (attempt ${attempt + 1}). ${modelFailureReasons[retry.reason]}`;
}

export function describeCompaction(task: ChatCompaction, now = Date.now()) {
  const background = !task.blocking && task.trigger !== 'manual';
  if (task.retry) return describeRetry(task.retry, task.attempt, background ? 'Retrying the background summary' : 'Retrying the summary', now);
  const activity = background ? 'Summarizing earlier messages in the background' : 'Summarizing earlier messages';
  return activity + (task.attempt > 1 ? ` (attempt ${task.attempt})…` : '…');
}

// Account connection errors already include a next step.
const nextSteps: Partial<Record<ModelFailureReason, string>> = {
  rate_limit: 'Try again later or choose another model.',
  quota: 'Check your plan with the provider or choose another model.',
  authentication: 'Check its API key or sign-in, or choose another model.',
  conversation_state: 'Choose another model or start a new chat.',
  tool_rejected: 'Turn off the MCP server that you added last in Settings, or choose another model.',
  request_rejected: 'Choose another model or change your message.',
  model_unavailable: 'Choose another model in Runtime.',
  unavailable: 'Try again later or choose another model.',
  context_limit: 'Choose a model with a larger context window or start a new chat.',
  interrupted: 'Try again.',
  compaction: 'Try again or choose another model.',
  incomplete_summary: 'Try again or choose another model.',
  unknown: 'Try again or choose another model.'
};
const runErrors: Record<string, string> = {
  'turn limit': 'This response reached its turn limit.',
  [timeLimitError]: 'This response reached its time limit.',
  interrupted: 'Pilot stopped during this response. Try again.',
  'restart limit': 'Pilot stopped repeatedly during this response. Check the server before you try again.',
  'no model': 'The model for this response is unavailable. Choose another model.'
};
/** A failed run's error as the chat shows it. */
export function describeRunError(error: string, reason?: ModelFailureReason) {
  if (error === 'model error' && reason) return [modelFailureReasons[reason], nextSteps[reason]].filter(Boolean).join(' ');
  return runErrors[error] ?? error;
}

// The runtime's own names for a call that is queued, parked or cut off say little to a reader.
const toolStates = new Map([['call', 'awaiting result'], ['pending', 'waiting'], ['sleeping', 'waiting']]);
export function describeToolStatus(status: string) {
  return toolStates.get(status) ?? status;
}

/** Where a plan stands, for one line. A finished plan is news only while the reply goes on. */
export function describePlan({ steps }: ChatPlan, running: boolean) {
  const at = steps.findIndex(step => step.status === 'in_progress'), next = at < 0 ? steps.findIndex(step => step.status === 'pending') : at;
  if (next < 0) return running ? { place: `All ${steps.length} steps done`, step: '' } : undefined;
  return { place: `${running ? 'Step' : 'Stopped at step'} ${next + 1} of ${steps.length}`, step: steps[next].step };
}

/** What a screen reader hears when the open chat changes state. */
export function describeChatStatus(chat?: Pick<ConversationSnapshot, 'status' | 'messages' | 'pendingQuestionId' | 'retry' | 'compactions'>) {
  if (!chat) return 'Opening chat…';
  // The visible countdown changes every second, so it stays silent.
  const retry = chat.retry ?? chat.compactions?.find(task => task.blocking && task.retry)?.retry;
  if (retry) return 'Trying again. ' + modelFailureReasons[retry.reason];
  if (chat.status === 'running') return 'Replying…';
  if (chat.pendingQuestionId) return 'Waiting for your answer';
  if (chat.status === 'failed') return 'Response failed';
  const last = chat.messages.at(-1);
  if (last?.role !== 'assistant') return 'Ready';
  if (last.outputLimited) return 'Reply cut short at the output limit';
  if (!last.text.trim() && !last.calls?.length && !last.sources?.length) return 'No reply from the model';
  return 'Reply finished';
}

export function describeStoppedResponse(tasks: Delegation[] = []) {
  const parts = ['Response stopped'];
  for (const status of ['running', 'waiting', 'stopping'] as const) {
    const count = tasks.filter(task => task.status === status).length;
    if (count) parts.push(`${count} delegated task${count === 1 ? '' : 's'} ${status === 'waiting' ? 'waiting for approval' : status}`);
  }
  return parts.join(' · ');
}

/** A routine's last run as its list shows it. A run that waits for a workspace decision asks for one. */
export function describeRoutineRun(run: Pick<RoutineRun, 'status' | 'reason' | 'failureReason' | 'toolError'>) {
  if (run.status === 'waiting') return 'Waiting for approval';
  if (run.failureReason) return 'failed · ' + modelFailureReasons[run.failureReason];
  return run.reason ? run.status + ' · ' + run.reason.replaceAll('_', ' ') : routineStatus(run);
}
