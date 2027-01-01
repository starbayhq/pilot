import type { Context } from '@earendil-works/pi-ai';
import type { ConversationSnapshot, PilotRuntime } from '@starbayhq/pilot-core';

// Pi can append a system message announcing new tools after the tool result.
export function lastMessage(ctx: Context) {
  return ctx.messages.findLast(message => message.role !== 'system');
}

export async function waitForAbort(signal?: AbortSignal) {
  if (signal && !signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
}

export async function waitForChat(runtime: PilotRuntime, id: string, ready: (state: ConversationSnapshot) => boolean,
  signal = AbortSignal.timeout(10_000)) {
  for await (const state of runtime.watch(id, signal)) if (ready(state)) return state;
  throw new Error(`Chat ${id} ended before reaching the expected state.`, { cause: signal.reason });
}

export function settled(runtime: PilotRuntime, id: string, timeout: number | AbortSignal = 10_000) {
  return waitForChat(runtime, id, state => state.status !== 'running', typeof timeout === 'number' ? AbortSignal.timeout(timeout) : timeout);
}

export async function approvalOrIdle(runtime: PilotRuntime, id: string, signal?: AbortSignal) {
  const state = await waitForChat(runtime, id, s => s.status !== 'running' || s.liveTools.some(t => t.approval), signal);
  if (state.status === 'running') return state.liveTools.find(t => t.approval)!.approval;
  if (state.status !== 'idle') throw new Error(state.error ?? `Chat ${id} ${state.status}.`);
}
