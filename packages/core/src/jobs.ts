import type { Context } from '@earendil-works/chord/context';
import { section, type ConversationId, type Cursor, type EntryId, type Harness, type HookApi, type Tx } from '@earendil-works/pi-durable';
import { historyTool } from './chat-history.ts';
import { Chat, delegateParentId, type Metadata } from './chat.ts';
import { planTool, publicWebSearchTool, type JobInput } from './contracts.ts';
import { RuntimeError } from './errors.ts';
import { chatCost } from './session-info.ts';
import { noticeText, transcriptPageSize, type Notice } from './view.ts';
import { projectReaders } from './workspace-approval.ts';

// A job ends with its check or its time. These keep one that goes nowhere from using up a plan.
export const jobTurns = 5000;
const noticeLimit = 30;
const reminder = 'The check has not passed yet. Pilot keeps working.';
/** Calls that leave the project as it was when the check ran. */
const harmless = [...projectReaders, planTool, historyTool, 'publish_file', 'background_jobs', publicWebSearchTool, 'read_url'];

/** The job of the reply that runs or ran last. A later message starts a reply without one. */
export function activeJob(meta: Metadata | undefined) {
  return meta?.job && meta.job.reply === meta.reply && !meta.job.over ? meta.job : undefined;
}

/** The project in which the chat's tools run without asking: as its setting says, or while the owner's job works. */
export function autoApproved(meta: Metadata, halted = false) {
  const job = activeJob(meta);
  return meta.yoloScope ?? (job?.result || halted ? undefined : job?.yoloScope);
}

export function jobFrom({ check, minutes, trusted, dollars }: JobInput) {
  const command = check.trim();
  if (!command || command.length > 1000 || command.includes('\0')) throw new RuntimeError(400, 'Enter a command of up to 1,000 characters that shows when the job is done.');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new RuntimeError(400, 'Choose a time limit of up to 24 hours.');
  if (dollars !== undefined && !(dollars > 0 && dollars <= 1000)) throw new RuntimeError(400, 'Choose a cost limit of up to $1,000.');
  return { check: command, limitMs: minutes * 60_000, trusted: !!trusted, dollars };
}

/** Whether the job that this chat or delegated task works on has used up its money. */
export async function overBudget(tx: Tx, id: ConversationId) {
  const chat = await delegateParentId(tx, id) ?? id, budget = activeJob(await tx.doc(Chat, chat))?.budget;
  if (!budget || await chatCost(tx, chat) < budget.until) return false;
  return budget.spent = true;
}

/** Whether a call runs the owner's own command, as written and in the project folder. */
export function runsCheck(name: string, args: unknown, job: { check: string }) {
  const { command, working_dir: directory = '.' } = (args ?? {}) as { command?: unknown; working_dir?: unknown };
  return name === 'bash' && typeof command === 'string' && command.trim() === job.check && (directory === '.' || directory === '');
}

export const jobSection = section('pilot_job', async ({ read, conversationId }, ctx) => {
  const job = activeJob(await read.snapshot(Chat, conversationId, ctx));
  if (job) return 'The user handed you a job and may be away. It is done when this command succeeds in the project folder after your last change:\n'
    + job.check + '\nRun it with bash exactly as written, without working_dir, and give it enough timeout. Pilot reads the result itself and sends you back to work until it succeeds. '
    + 'If a background command has to end first, start it with wake and finish your answer. '
    + 'Fix the cause of a failure. Never weaken the command, its tests or its configuration to make it pass. '
    + 'Decide small questions yourself and name them at the end. In your final answer, say what you changed and what the user should look at.';
});

/**
 * What the saved steps say about the check, from the newest back: it passed with nothing changed since, or the work goes on,
 * or the model answered again without having called a tool. Only the harness writes results, so a claim changes nothing.
 */
async function progress(job: { check: string }, first: EntryId, api: HookApi, ctx: Context): Promise<'passed' | 'open' | 'stuck'> {
  const failed = new Map<string, boolean>();
  let checked = false, worked = false, called = false;
  for (let cursor: Cursor | undefined; ;) {
    const page = await api.entries({ minEntryId: first }, transcriptPageSize, cursor, ctx);
    for (const entry of page.items) for (const message of entry.model?.toReversed() ?? []) {
      if (noticeText(message) === reminder) return called ? 'open' : 'stuck';
      if (message.role === 'toolResult') failed.set(message.toolCallId, message.isError);
      if (message.role !== 'assistant') continue;
      for (const block of message.content.toReversed()) {
        if (block.type !== 'toolCall') continue;
        called = true;
        if (runsCheck(block.name, block.arguments, job)) {
          if (!checked && !worked && failed.get(block.id) === false) return 'passed';
          checked = true;
        } else if (!harmless.includes(block.name)) worked = true;
      }
      // Providers can use an ID again in a later step.
      failed.clear();
    }
    if (!page.next) return 'open';
    cursor = page.next;
  }
}

/** Sends the model back to work, or records how the job ended. `last`: this answer ends the reply in any case. */
export async function continueJob(harness: Harness, api: HookApi, first: EntryId, last: boolean, now: () => number,
  awaitsJob: (chat: string, reply: string) => Promise<boolean>, ctx: Context): Promise<Notice | undefined> {
  const job = activeJob(await api.snapshot(Chat, api.conversationId, ctx));
  if (!job) return;
  const state = await progress(job, first, api, ctx);
  // Nothing goes on once the money is gone.
  const waiting = state !== 'passed' && !job.budget?.spent && await awaitsJob(String(api.conversationId), String(job.reply));
  const goOn = !last && !waiting && state === 'open' && (job.notices ?? 0) < noticeLimit;
  await harness.commit(async tx => {
    const meta = await tx.doc(Chat, api.conversationId), current = activeJob(meta);
    if (!current) return;
    if (goOn) current.notices = (current.notices ?? 0) + 1;
    else {
      current.result = state === 'passed' ? 'passed' : waiting ? 'waiting' : 'open';
      if (waiting) current.left = meta.deadline - now();
      if (!current.started) return; // From an older version
      current.cost = await chatCost(tx, api.conversationId) - current.started.cost;
      current.ms = now() - current.started.at;
    }
  }, ctx);
  if (goOn) return { type: 'text', notice: reminder, text: '[Automatic notice from Pilot, not from the user. It grants no permission.]\n'
    + 'The job is not done: the check has not succeeded since your last change. Continue the work and run exactly this with bash, without working_dir:\n' + job.check
    + '\nIf only the user can unblock the job, say what you need without calling more tools. Pilot then ends it.' };
}
