import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { Context } from '@earendil-works/pi-ai';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, configure, defineExtension, type ConversationId, type EntryId, type EntryRecord, type Tx } from '@earendil-works/pi-durable';
import { expect, it, vi } from 'vitest';
import type { PilotRuntime, RuntimeOptions } from '../src/index.ts';
import { RoutineFailure, entriesWithoutFailures } from '../src/chat.ts';
import * as routineSchedule from '../src/routine-schedule.ts';
import { transcriptPageSize } from '../src/view.ts';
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

const unread = async (runtime: PilotRuntime) =>
  (await runtime.activity()).unread.map(({ messageId, failed }) => ({ messageId, ...(failed && { failed }) }));
const tail = async (runtime: PilotRuntime, id: string) => (await runtime.get(id)).messages.at(-1)!.id;
const lines = async (runtime: PilotRuntime, id: string) => (await runtime.get(id)).messages.filter(message => message.role === 'system').length;

it('lists the chat as failed, and repeats a failure only after the owner has seen it', async () => {
  const { runtime, machine } = await workspace({ mockResponse: () => fauxAssistantMessage('OK') });
  const { id } = await runtime.create({ title: 'Trains', location: 'local' });
  machine.online = false;
  const first = await due(runtime, id, 'Morning');
  expect(await runtime.activity()).toMatchObject({ unread: [{ id, title: 'Trains', messageId: first.messageId, failed: true }] });

  const again = await due(runtime, id, 'Morning');
  expect(again.scheduledAt).toBeGreaterThan(first.scheduledAt);
  expect(again.messageId).toBe(first.messageId);
  const evening = await due(runtime, id, 'Evening');
  expect((await due(runtime, id, 'Morning')).messageId).toBe(first.messageId);
  expect(await lines(runtime, id)).toBe(2);
  // Another device had only the first failure on screen.
  await runtime.read([{ id, messageId: first.messageId! }]);
  expect((await due(runtime, id, 'Evening')).messageId).toBe(evening.messageId);
  const second = await due(runtime, id, 'Morning');
  expect(await lines(runtime, id)).toBe(3);
  expect(await unread(runtime)).toEqual([{ messageId: second.messageId, failed: true }]);

  // A failure that was read stays read when another routine fails.
  await runtime.read([{ id, messageId: await tail(runtime, id) }]);
  expect(await unread(runtime)).toEqual([]);
  await due(runtime, id, 'Evening');
  expect((await due(runtime, id, 'Morning')).messageId).toBe(await tail(runtime, id));
  expect(await lines(runtime, id)).toBe(5);
  await runtime.configureSummary(id, { archived: true });
  expect(await unread(runtime)).toEqual([]);
});

it('keeps a failure unread through the replies to other routines, and counts it as read once the owner writes', async () => {
  const { runtime, machine } = await workspace({ mockResponse: () => fauxAssistantMessage('OK') });
  const { id } = await runtime.create({ location: 'local' });
  for (const polled of [false, true]) {
    machine.online = false;
    const failure = await due(runtime, id, 'Morning');
    machine.online = true;
    expect(await due(runtime, id, 'Evening')).toMatchObject({ status: 'completed' });
    if (polled) expect(await unread(runtime)).toEqual([{ messageId: await tail(runtime, id), failed: true }]);
    machine.online = false;
    expect((await due(runtime, id, 'Morning')).messageId).toBe(failure.messageId);
    expect(await unread(runtime)).toEqual([{ messageId: await tail(runtime, id), failed: true }]);

    machine.online = true;
    await runtime.submit(id, 'Hello', 'hello-' + polled);
    await settled(runtime, id);
    if (polled) expect(await unread(runtime)).toEqual([{ messageId: await tail(runtime, id) }]);
    machine.online = false;
    expect((await due(runtime, id, 'Morning')).messageId).toBe(await tail(runtime, id));
    await runtime.read([{ id, messageId: await tail(runtime, id) }]);
  }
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
    expect(await unread(runtime)).toEqual([]);
    if (stopped) await runtime.stop(id); else release.resolve();
    const { messages } = await settled(runtime, id);
    expect(messages.slice(-3).map(message => message.role)).toEqual(stopped ? ['assistant', 'user', 'system'] : ['user', 'system', 'assistant']);
    expect(await unread(runtime)).toEqual([{ messageId: stopped ? failure.messageId : messages.at(-1)!.id, failed: true }]);
  }
});

/** Let `count` one-off routines fail at once, so that they fill the end of the chat. */
async function pileUp(runtime: PilotRuntime, machine: { online: boolean }, id: string, count = transcriptPageSize + 1) {
  machine.online = false;
  const schedule = onceIn(400);
  const known = await runtime.routines.list(id);
  await Promise.all(Array.from({ length: count }, (_, i) => known[i] ? runtime.routines.edit(id, known[i].id, { name: known[i].name, prompt: 'Check.', schedule })
    : runtime.routines.create(id, { name: 'Routine ' + i, prompt: 'Check.', schedule })));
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
  expect(cut.messages.find(message => message.text.startsWith('Try again'))).toBeUndefined();
  expect(await pileUp(runtime, machine, id)).toMatchObject({ status: 'idle', resumableRunId: cut.resumableRunId });
}, 30_000);

it('tells the same about a failed reply when failures have pushed a part of it out of the page', async () => {
  const mockResponse = vi.fn()
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('clock', {}), { stopReason: 'toolUse' }))
    .mockReturnValueOnce(fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid_request_error' }))
    .mockReturnValueOnce(fauxAssistantMessage('Whole.'));
  const { runtime, machine } = await workspace({ mockResponse });
  const { id } = await runtime.create({ location: 'local' });
  await runtime.submit(id, 'What time is it?', 'time');
  const failed = await settled(runtime, id);
  expect(failed.messages.map(message => message.role)).toContain('tool');
  expect(failed).toMatchObject({ status: 'failed', resumableRunId: expect.any(String) });
  expect(failed).not.toHaveProperty('unanswered');
  // One entry of the reply stays on the page, and it alone looks as if the model had done nothing.
  const state = await pileUp(runtime, machine, id, transcriptPageSize - 1);
  expect(state).toMatchObject({ resumableRunId: failed.resumableRunId, contextWindow: failed.contextWindow });
  expect(state).not.toHaveProperty('unanswered');
  await runtime.resume(id, failed.resumableRunId!);
  const { messages } = await settled(runtime, id);
  expect(messages.at(-1)).toMatchObject({ text: 'Whole.' });
  expect(messages.at(-2)!.text).toMatch(/^Resume/);
}, 30_000);

it('keeps the size of the context after a summary, however many routines fail', async () => {
  const opened = vi.spyOn(Harness, 'open');
  const { runtime, machine } = await workspace({ mockResponse: ({ messages }) => fauxAssistantMessage(
    getCurrentSystemPrompt(messages).includes('context summarization assistant') ? 'Short.' : 'A long answer. '.repeat(40)) });
  const harness: Harness = await opened.mock.results.at(-1)!.value;
  opened.mockRestore();
  const { id } = await runtime.create({ location: 'local' });
  await runtime.submit(id, 'First', 'first');
  await settled(runtime, id);
  await harness.commit(tx => configure(tx, Number(id) as ConversationId, { compaction: { keepRecentTokens: 1, reserveTokens: 16384, backgroundTokens: 128000 } }), BACKGROUND_CONTEXT);
  await runtime.submit(id, 'Second', 'second');
  await settled(runtime, id);
  const summarized = await vi.waitUntil(async () => {
    const state = await runtime.get(id);
    return !state.compactions && state.contextWindow.source === 'estimated' && state;
  }, { timeout: 4000 });
  expect((await pileUp(runtime, machine, id)).contextWindow).toEqual(summarized.contextWindow);
}, 30_000);

it('counts steering as reading, but not for the reply that it steers', async () => {
  const release = Promise.withResolvers<void>();
  const { runtime } = await workspace({ mockResponse: async () => { await release.promise; return fauxAssistantMessage('Done.'); } });
  const { id } = await runtime.create({ location: 'local' });
  const { id: steerId } = await runtime.submit(id, 'Work', 'work');
  using _calendar = vi.spyOn(routineSchedule, 'dueOccurrence').mockImplementationOnce(() => { throw new Error('Broken calendar.'); });
  await due(runtime, id, 'Morning');
  await runtime.submit(id, 'Use the train', 'steer', { steerId });
  release.resolve();
  await settled(runtime, id);
  expect(await unread(runtime)).toEqual([{ messageId: expect.any(String) }]);
});

it('keeps a failure read when the reply that was steered past it fails without a word', async () => {
  const { runtime } = await workspace({ runTimeoutMs: 1200, mockResponse: (_ctx, options) => new Promise((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason));
  }) });
  const { id } = await runtime.create({ location: 'local' });
  const { id: steerId } = await runtime.submit(id, 'Work', 'work');
  using _calendar = vi.spyOn(routineSchedule, 'dueOccurrence').mockImplementation(() => { throw new Error('Broken calendar.'); });
  const first = await due(runtime, id, 'Morning');
  await runtime.submit(id, 'Use the train', 'steer', { steerId });
  expect(await settled(runtime, id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  expect(await unread(runtime)).toMatchObject([{ failed: true }]);
  const second = await due(runtime, id, 'Morning');
  expect(second.messageId).not.toBe(first.messageId);
  expect(await lines(runtime, id)).toBe(2);
});

it('takes what a device showed during a reply as read, but not how that reply ended', async () => {
  let release = Promise.withResolvers<void>();
  let fail = false;
  const { runtime, machine } = await workspace({ mockResponse: async () => {
    await release.promise;
    return fail ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid_request_error' }) : fauxAssistantMessage('Done.');
  } });
  const { id } = await runtime.create({ location: 'local' });
  const schedule = { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } as const;
  const working = await runtime.routines.create(id, { name: 'Evening', prompt: 'Check the trains.', schedule });
  for (fail of [false, true]) {
    release = Promise.withResolvers<void>();
    machine.online = false;
    const failure = await due(runtime, id, 'Morning');
    machine.online = true;
    await runtime.routines.run(id, working.id);
    const { responseId } = await runtime.get(id);
    await runtime.read([{ id, messageId: failure.messageId!, responseId }]);
    release.resolve();
    const { messages } = await settled(runtime, id);
    expect(await unread(runtime)).toEqual([{ messageId: expect.any(String), ...(fail && { failed: true }) }]);
    // The same report, delayed until the reply was over, and one that had only the prompt on screen.
    await runtime.read([{ id, messageId: failure.messageId!, responseId }, { id, messageId: messages.at(-1)!.id, responseId }]);
    expect(await unread(runtime)).toHaveLength(1);
    await runtime.read([{ id, messageId: messages.at(-1)!.id }]);
    expect(await unread(runtime)).toEqual([]);
  }
});

it('repeats no unread failure, even after a hundred newer results', async () => {
  const { runtime, machine } = await workspace({ mockResponse: () => fauxAssistantMessage('OK') });
  const { id } = await runtime.create({ location: 'local' });
  machine.online = false;
  const first = await due(runtime, id, 'Morning');
  machine.online = true;
  for (let i = 0; i <= 100; i++) {
    const { id: other } = await runtime.create();
    await runtime.submit(other, 'Hello', 'hello-' + i);
    await settled(runtime, other);
  }
  expect(await unread(runtime)).toHaveLength(100);
  machine.online = false;
  expect((await due(runtime, id, 'Morning')).messageId).toBe(first.messageId);
  expect(await lines(runtime, id)).toBe(1);
}, 30_000);

it('loads no message twice to get past failures', async () => {
  // Prompts and failures take turns, and then only failures follow.
  const store: EntryRecord[] = [];
  for (let id = 1; id <= 60; id++) {
    const failed = id > 40 || id % 2 === 0;
    const after = store.findLast(entry => !RoutineFailure.is(entry))?.id ?? 0;
    store.push({ id, kind: failed ? RoutineFailure.kind : 'test.prompt', data: failed ? { after } : null } as unknown as EntryRecord);
  }
  const loaded: number[] = [];
  const tx = { scanEntries: async ({ minEntryId = 1, maxEntryId = Infinity }, limit: number) => {
    const items = store.filter(({ id }) => id >= minEntryId && id <= maxEntryId).reverse();
    loaded.push(...items.slice(0, limit).map(entry => entry.id));
    return { items: items.slice(0, limit), next: items.length > limit ? {} : undefined };
  } } as unknown as Tx;
  const conversationId = 1 as ConversationId;
  expect((await entriesWithoutFailures(tx, { conversationId }, 12)).map(entry => entry.id)).toEqual(Array.from({ length: 12 }, (_, i) => 17 + 2 * i));
  expect(new Set(loaded).size).toBe(loaded.length);
  expect((await entriesWithoutFailures(tx, { conversationId, minEntryId: 30 as EntryId, maxEntryId: 50 as EntryId }, 12)).map(entry => entry.id)).toEqual([31, 33, 35, 37, 39]);
  expect((await entriesWithoutFailures(tx, { conversationId }, 100))).toHaveLength(20);
});
