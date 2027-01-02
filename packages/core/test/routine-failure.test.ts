import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { Context } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { expect, it, vi } from 'vitest';
import type { PilotRuntime, RuntimeOptions } from '../src/index.ts';
import * as routineSchedule from '../src/routine-schedule.ts';
import { transcriptPageSize } from '../src/view.ts';
import { onceIn, runtimeFixture, settled } from './runtime-fixture.ts';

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
/** Let a one-off routine come due, and wait for the run or the failure it leaves. */
async function due(runtime: PilotRuntime, id: string, name: string) {
  const known = (await runtime.routines.list(id)).find(item => item.name === name);
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const schedule = onceIn(10);
  const { id: routine } = known ? await runtime.routines.edit(id, known.id, { name, prompt: 'Check the trains.', schedule })
    : await runtime.routines.create(id, { name, prompt: 'Check the trains.', schedule });
  clock.mockRestore();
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

const unread = async (runtime: PilotRuntime) =>
  (await runtime.activity()).unread.map(({ messageId, failures }) => ({ messageId, ...(failures && { failures }) }));
const tail = async (runtime: PilotRuntime, id: string) => (await runtime.get(id)).messages.at(-1)!.id;
const lines = async (runtime: PilotRuntime, id: string) => (await runtime.get(id)).messages.filter(message => message.role === 'system').length;

it('lists the chat as failed, and repeats a failure only after the owner has seen it', async () => {
  const { runtime, machine } = await workspace({ mockResponse: () => fauxAssistantMessage('OK') });
  const { id } = await runtime.create({ title: 'Trains', location: 'local' });
  machine.online = false;
  const first = await due(runtime, id, 'Morning');
  expect(await runtime.activity()).toMatchObject({ unread: [{ id, title: 'Trains', messageId: first.messageId, failures: [first.messageId] }] });

  const again = await due(runtime, id, 'Morning');
  expect(again.scheduledAt).toBeGreaterThan(first.scheduledAt);
  expect(again.messageId).toBe(first.messageId);
  expect((await runtime.routines.list(id))[0].previousRuns).toEqual([first]);
  const evening = await due(runtime, id, 'Evening');
  // Another device had a place between the two on screen, and one below them.
  await runtime.read([{ id, messageId: parseInt(first.messageId!, 10) + 1 + '.0' }, { id, messageId: '999999.0' }]);
  expect((await due(runtime, id, 'Morning')).messageId).toBe(first.messageId);
  expect(await lines(runtime, id)).toBe(2);
  await runtime.read([{ id, messageId: first.messageId! }]);
  expect((await due(runtime, id, 'Evening')).messageId).toBe(evening.messageId);
  const second = await due(runtime, id, 'Morning');
  expect(await lines(runtime, id)).toBe(3);
  expect(await unread(runtime)).toEqual([{ messageId: second.messageId, failures: [evening.messageId, second.messageId] }]);

  await runtime.read([evening, second].map(({ messageId }) => ({ id, messageId: messageId! })));
  expect(await unread(runtime)).toEqual([]);
  await due(runtime, id, 'Evening');
  expect((await due(runtime, id, 'Morning')).messageId).toBe(await tail(runtime, id));
  expect(await lines(runtime, id)).toBe(5);
  await runtime.configureSummary(id, { archived: true });
  expect(await unread(runtime)).toEqual([]);
});

it('keeps a failure from the middle of a reply, also if the owner stops that reply', async () => {
  let release = Promise.withResolvers<void>();
  const { runtime } = await workspace({ mockResponse: async (_ctx, options) => {
    await Promise.race([release.promise, new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal!.reason)))]);
    return fauxAssistantMessage('Done.');
  } });
  const { id } = await runtime.create({ title: 'Trains', location: 'local' });
  for (const stopped of [false, true]) {
    release = Promise.withResolvers<void>();
    await runtime.submit(id, 'Work', 'work-' + stopped);
    using _calendar = vi.spyOn(routineSchedule, 'dueOccurrence').mockImplementationOnce(() => { throw new Error('Broken calendar.'); });
    const failure = await due(runtime, id, 'Morning');
    expect(failure).toMatchObject({ status: 'failed', reason: 'Pilot could not send this prompt.' });
    expect(await unread(runtime)).toEqual([{ messageId: failure.messageId, failures: [failure.messageId] }]);
    if (stopped) await runtime.stop(id); else release.resolve();
    const { messages } = await settled(runtime, id);
    expect(messages.slice(-3).map(message => message.role)).toEqual(stopped ? ['assistant', 'user', 'system'] : ['user', 'system', 'assistant']);
    expect(await unread(runtime)).toEqual([{ messageId: stopped ? failure.messageId : messages.at(-1)!.id, failures: [failure.messageId] }]);
  }
});

/** Let `count` one-off routines fail at once, so that they fill the end of the chat. */
async function pileUp(runtime: PilotRuntime, machine: { online: boolean }, id: string, count = transcriptPageSize + 1) {
  machine.online = false;
  // All of them have to be saved before the first is due, also on a busy machine.
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const schedule = onceIn(10);
  const known = await runtime.routines.list(id);
  await Promise.all(Array.from({ length: count }, (_, i) => known[i] ? runtime.routines.edit(id, known[i].id, { name: known[i].name, prompt: 'Check.', schedule })
    : runtime.routines.create(id, { name: 'Routine ' + i, prompt: 'Check.', schedule })));
  clock.mockRestore();
  await vi.waitUntil(async () => (await runtime.routines.list(id)).every(item => item.state === 'finished'), { timeout: 8000 });
  machine.online = true;
  const state = await runtime.get(id);
  expect(state.messages.slice(-count).every(message => message.role === 'system')).toBe(true);
  return state;
}

it('keeps questions and Resume behind more failures than a page of the chat holds', async () => {
  const mockResponse = vi.fn()
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('ask_user', { questions: [{ question: 'Which format?', options: [] }] }), { stopReason: 'toolUse' }))
    .mockReturnValueOnce(fauxAssistantMessage('Half', { stopReason: 'error', errorMessage: 'invalid_request_error' }))
    .mockReturnValueOnce(fauxAssistantMessage('Cut', { stopReason: 'length' }));
  const { runtime, machine } = await workspace({ mockResponse });
  const { id } = await runtime.create({ location: 'local' });
  await runtime.submit(id, 'Plan it', 'plan', { allowQuestions: true });
  const asked = await settled(runtime, id);
  expect(asked).not.toHaveProperty('pendingQuestion');
  expect(await pileUp(runtime, machine, id)).toMatchObject({ pendingQuestionId: asked.pendingQuestionId,
    pendingQuestion: { id: asked.pendingQuestionId, questions: [{ question: 'Which format?' }] } });
  expect((await runtime.activity()).asking).toMatchObject([{ id }]);

  await runtime.answer(id, { questionId: asked.pendingQuestionId!, answers: ['PDF'] });
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', resumableRunId: expect.any(String) });
  expect(failed).not.toHaveProperty('unanswered');
  const later = await pileUp(runtime, machine, id);
  expect(later).toMatchObject({ status: 'failed', resumableRunId: failed.resumableRunId });
  expect(later).not.toHaveProperty('unanswered');

  await runtime.resume(id, failed.resumableRunId!);
  const cut = await settled(runtime, id);
  // Resume quotes the text that the failed reply had reached.
  expect(JSON.stringify(mockResponse.mock.calls.at(-1)![0].messages)).toContain('Half');
  expect(cut.messages.find(message => message.text.startsWith('Try again'))).toBeUndefined();
  expect(await pileUp(runtime, machine, id)).toMatchObject({ status: 'idle', resumableRunId: cut.resumableRunId });
}, 30_000);
