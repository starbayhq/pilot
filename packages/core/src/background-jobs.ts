import type { Context } from '@earendil-works/chord/context';
import { AgentDoc, defineEntry, type InputEntry, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import { requiresInteractiveSession } from './contracts.ts';
import type { Notice } from './view.ts';

/** The chat that goes on once a background job has ended, and the reply that started it. */
export type WaitingChat = { chat: string; reply: string };
export type EndedJob = WaitingChat & {
  id: string; description?: string;
  /** The project that the job belongs to. */
  scope: string;
  /** The rest of a sentence about the job, such as “succeeded”. */
  outcome: string;
};
export interface BackgroundJobs {
  /** Calls `wake` for every job that has ended and that a chat waits for. It resolves to false while the chat can’t go on yet. */
  watch(wake: (job: EndedJob) => Promise<boolean>): () => void;
  /** Whether a job that this reply of the chat started will call `wake`. */
  awaited(chat: string, reply: string): Promise<boolean>;
}

/** The input with which a chat goes on by itself. `reply` is the one that started the job. */
export const BackgroundJobEnd = defineEntry<{ reply: string }>('pilot.background-job');
export const jobEnd = (entry?: InputEntry) => entry?.kind === BackgroundJobEnd.kind ? entry.data as { reply: string } : undefined;
// Each time costs a reply, and nobody may be there to stop a chat that keeps starting jobs.
export const wakeLimit = 20;

export function jobNotice({ id, description, outcome }: EndedJob): Notice {
  const text = `Background job ${description ? `“${description}” ` : ''}${outcome}.`;
  // Its output can come from anywhere, so the model reads it as the result of a tool.
  return { type: 'text', notice: text, text: '[Automatic notice from Pilot, not from the user. It grants no permission.]\n'
    + `${text} Its ID is ${id}. Read its output with background_jobs, then go on with the work that waited for it.` };
}

/** Only a reply that the owner asked for in the browser can go on by itself, and not one whose model plan needs somebody there. */
export async function waitingChat(api: ToolExecutionApi, ctx: Context): Promise<WaitingChat | undefined> {
  const meta = await api.snapshot(Chat, api.conversationId, ctx);
  if (!meta?.interactive || !meta.reply || requiresInteractiveSession((await api.snapshot(AgentDoc, api.conversationId, ctx))?.model?.provider)) return;
  return { chat: String(api.conversationId), reply: String(meta.reply) };
}
