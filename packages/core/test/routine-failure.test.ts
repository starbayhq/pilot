import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { Context } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { expect, it, vi } from 'vitest';
import type { PilotRuntime, RuntimeOptions } from '../src/index.ts';
import { onceIn, runtimeFixture } from './runtime-fixture.ts';

const { open } = runtimeFixture({ delegationEnabled: false });
const unavailable = 'The original routine workspace is unavailable.';

/** A runtime whose only workspace can go offline, as an SSH machine does. */
async function workspace(options: Partial<RuntimeOptions> = {}) {
  const machine = { online: true };
  const tools = defineExtension({ name: 'test.workspace', tools: [] });
  const runtime = await open({ ...options, extensions: [tools], workspaceApproval: { scope: 'machine', extensions: [tools.name], locations: {
    settings: () => ({ revision: 1, enabled: ['local'], defaultLocation: 'local', defaultYolo: false, locations: [{ id: 'local' }] }),
    binding: id => id === 'local' && machine.online ? { scope: 'machine' } : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); }
  } } });
  return { runtime, machine };
}
async function settled(runtime: PilotRuntime, id: string) {
  for await (const state of runtime.watch(id, AbortSignal.timeout(4000))) if (state.status !== 'running') return state;
  throw new Error('Still running.');
}
/** Let a one-off routine come due, and wait for the run or the failure it leaves. */
async function due(runtime: PilotRuntime, id: string, name: string) {
  const known = (await runtime.routines.list(id)).find(item => item.name === name);
  const schedule = onceIn(150);
  const { id: routine } = known ? await runtime.routines.edit(id, known.id, { name, prompt: 'Check the trains.', schedule })
    : await runtime.routines.create(id, { name, prompt: 'Check the trains.', schedule });
  return vi.waitUntil(async () => {
    const item = (await runtime.routines.list(id)).find(item => item.id === routine);
    return item?.state === 'finished' && item.lastRun?.status !== 'running' && item.lastRun;
  }, { timeout: 4000 });
}

it('says in the chat why a routine could not start, without telling the model', async () => {
  const requests: Context[] = [];
  const { runtime, machine } = await workspace({ mockResponse: ctx => { requests.push(structuredClone(ctx)); return fauxAssistantMessage('OK'); } });
  const { id } = await runtime.create({ location: 'local' });
  machine.online = false;
  const run = await due(runtime, id, 'Morning');
  const { messages, status } = await runtime.get(id);
  expect(messages).toEqual([{ id: expect.stringMatching(/^\d+\.0$/), role: 'system', failed: true, timestamp: run.scheduledAt,
    text: 'Routine “Morning” could not start. ' + unavailable }]);
  expect(status).toBe('idle');
  expect(run).toMatchObject({ status: 'failed', reason: unavailable, messageId: messages[0].id });
  machine.online = true;
  await runtime.submit(id, 'Hello', 'hello');
  await settled(runtime, id);
  expect(JSON.stringify(requests)).not.toContain('could not start');
});

it('keeps an open question and an unfinished reply when a routine cannot start', async () => {
  const mockResponse = vi.fn()
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('ask_user', { questions: [{ question: 'Which format?', options: [] }] }), { stopReason: 'toolUse' }))
    .mockReturnValueOnce(fauxAssistantMessage('Half', { stopReason: 'error', errorMessage: 'invalid_request_error' }))
    .mockReturnValueOnce(fauxAssistantMessage('Whole.'));
  const { runtime, machine } = await workspace({ mockResponse });
  const { id } = await runtime.create({ location: 'local' });
  await runtime.submit(id, 'Plan it', 'plan', { allowQuestions: true });
  const asked = await settled(runtime, id);
  machine.online = false;
  await due(runtime, id, 'Morning');
  expect(await runtime.get(id)).toMatchObject({ pendingQuestionId: asked.pendingQuestionId });
  expect((await runtime.activity()).asking).toMatchObject([{ id }]);
  await runtime.answer(id, { questionId: asked.pendingQuestionId!, answers: ['PDF'] });
  const failed = await settled(runtime, id);
  expect(failed.status).toBe('failed');

  await due(runtime, id, 'Morning');
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', resumableRunId: failed.resumableRunId });
  await runtime.resume(id, failed.resumableRunId!);
  expect((await settled(runtime, id)).messages.at(-1)).toMatchObject({ text: 'Whole.' });
  // Resume quotes the text that the failed reply had reached.
  expect(JSON.stringify(mockResponse.mock.calls.at(-1)![0].messages)).toContain('Half');
});
