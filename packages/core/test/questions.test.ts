import { expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { configure, defineExtension, defineTool, Harness, hook, ToolTask, type ConversationId } from '@earendil-works/pi-durable';
import type { Message, ToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { eventually, runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false, routinesEnabled: false, maxConcurrentRuns: 1 });
const questions = [
  { question: 'Export format?', options: [{ label: 'PDF', description: 'For print' }, { label: 'CSV', description: '' }] },
  { question: 'Who is the audience?', options: [] }
];
const ask = (items: ToolCall['arguments'][string] = questions) => fauxToolCall('ask_user', { questions: items });
const calls = (...tools: ReturnType<typeof ask>[]) => fauxAssistantMessage(tools, { stopReason: 'toolUse' });
const web = { allowQuestions: true };

it('ends the turn after one request, releases the slot and preserves the question on restart', async () => {
  const requests: Message[][] = [];
  const runtime = await open({ mockResponse: ({ messages }) => {
    requests.push([...messages]);
    return requests.length === 1 ? calls(ask()) : fauxAssistantMessage('OK');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Send a report', 'first', web);
  const state = await settled(runtime, id);
  expect(requests).toHaveLength(1);
  expect(getCurrentTools(requests[0]).map(t => t.name)).toEqual(['ask_user']);
  expect(state).toMatchObject({ status: 'idle', liveTools: [] });
  expect(state.messages.at(-1)).toMatchObject({ questions });
  await runtime.submit((await runtime.create()).id, 'Other chat', 'second');
  await runtime.close();
  const restored = await open({ dataDir: roots[0], mockResponse: () => fauxAssistantMessage('OK') });
  expect((await restored.get(id)).messages).toEqual(state.messages);
});

it('lists the chats whose question is still open, also after a restart', async () => {
  let runtime = await open({ mockResponse: ({ messages }) =>
    messages.filter(m => m.role === 'user').length === 1 ? calls(ask()) : fauxAssistantMessage('OK') });
  const ids: string[] = [];
  for (const title of ['Answered', 'Archived', 'Open']) {
    const { id } = await runtime.create({ title });
    await runtime.submit(id, 'Send a report', title, web);
    await settled(runtime, id);
    ids.push(id);
  }
  const [answered, archived, waiting] = ids;
  const asking = async () => (await runtime.activity()).asking.map(row => row.id);
  expect(await asking()).toEqual(ids);
  await runtime.submit(answered, 'PDF, for the board', 'reply', web);
  await settled(runtime, answered);
  await runtime.configure(archived, { archived: true });
  expect(await asking()).toEqual([waiting]);
  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  expect(await asking()).toEqual([waiting]);
  await runtime.close();
  runtime = await open({ dataDir: roots[0], questionsEnabled: false });
  expect(await asking()).toEqual([]);
});

it('refuses questions until the last follow-up without changing the tools, and refuses a follow-up once the tool has asked', async () => {
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const offered: boolean[] = [];
  let late: unknown;
  const extension = defineExtension({ name: 'test.ask', hooks: [hook(ToolTask, {
    async afterTool(call, result) {
      if (call.name === 'ask_user' && !result.isError) {
        const steerId = (await runtime.get(id)).steering!.inputId;
        late = await runtime.submit(id, 'Too late', 'late', { steerId, followUp: true }).catch(error => error);
      }
    }
  })] });
  const runtime = await open({ extensions: [extension], mockResponse: async ({ messages }) => {
    offered.push(getCurrentTools(messages).some(t => t.name === 'ask_user'));
    started.resolve();
    await release.promise;
    return offered.length === 2 ? fauxAssistantMessage('First answer') : calls(ask());
  } });
  const { id } = await runtime.create();
  const { id: steerId } = await runtime.submit(id, 'Report', 'one', web);
  await started.promise;
  try { await runtime.submit(id, 'Export', 'two', { ...web, steerId, followUp: true }); }
  finally { release.resolve(); }
  const state = await settled(runtime, id);
  expect(offered).toEqual([true, true, true]);
  expect(state.messages.filter(m => m.questions)).toEqual([expect.objectContaining({ id: state.pendingQuestionId })]);
  expect(late).toMatchObject({ status: 409, code: 'submission_conflict' });
});

it('keeps a question open while routines and Telegram messages follow it, until the owner answers', async () => {
  const release = Promise.withResolvers<void>();
  const runtime = await open({ routinesEnabled: true, directMessenger: { name: 'Telegram', destination: 'test', send: async () => {} }, mockResponse: async ({ messages }) => {
    const text = JSON.stringify(messages.findLast(message => message.role === 'user')!.content);
    if (text.includes('Order a shirt')) return calls(ask());
    if (text.includes('Check')) {
      await release.promise;
      return fauxAssistantMessage('Half', { stopReason: 'error', errorMessage: 'invalid_request_error' });
    }
    return fauxAssistantMessage('OK');
  } });
  const asking = async () => (await runtime.activity()).asking.map(row => row.id);
  await runtime.receiveDirectMessage('1', 'Hi');
  const [{ id }] = await runtime.list();
  await settled(runtime, id);
  await runtime.submit(id, 'Order a shirt', 'one', web);
  const questionId = (await settled(runtime, id)).pendingQuestionId!;
  const schedule = { kind: 'cron' as const, expression: '0 7 1 1 *', timezone: 'UTC' };
  const routine = await runtime.routines.create(id, { name: 'Morning', prompt: 'Check the trains.', schedule });
  await runtime.routines.run(id, routine.id);
  expect(await runtime.get(id)).not.toHaveProperty('pendingQuestionId');
  await expect(runtime.answer(id, { questionId, answers: [1, 'Finance'] })).rejects.toMatchObject({ status: 409 });
  expect(await asking()).toEqual([id]);
  release.resolve();
  expect(await settled(runtime, id)).toMatchObject({ status: 'failed', pendingQuestionId: questionId });
  // Enough messages to push the question out of the window.
  for (let update = 2; update < 30; update++) {
    await runtime.receiveDirectMessage(String(update), 'Hello');
    await settled(runtime, id);
  }
  expect(await runtime.get(id)).toMatchObject({ pendingQuestionId: questionId, pendingQuestion: { id: questionId, questions } });
  expect(await asking()).toEqual([id]);
  await runtime.answer(id, { questionId, answers: [2, 'Finance'] });
  expect(await settled(runtime, id)).not.toHaveProperty('pendingQuestionId');
  expect(await asking()).toEqual([]);
});

it.each([
  ['multiple calls', calls(ask(), ask())],
  ['overlong', calls(ask([{ question: 'X'.repeat(241) }]))]
] as const)('rejects %s and lets the model recover', async (_, invalid) => {
  let first = true;
  const runtime = await open({ mockResponse: () => {
    if (!first) return fauxAssistantMessage('Fallback');
    first = false;
    return invalid;
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'First', 'one', web);
  const { messages } = await settled(runtime, id);
  expect(messages.at(-1)?.text).toBe('Fallback');
  expect(messages.some(m => m.questions)).toBe(false);
  expect(messages.find(m => m.name === 'ask_user')?.failed).toBe(true);
});

it('binds one reply to the current result, with the original settings and no generated instructions', async () => {
  const requests: Message[][] = [];
  const runtime = await open({ mockResponse: ({ messages }) => {
    requests.push([...messages]);
    return requests.length < 3 ? calls(ask()) : fauxAssistantMessage('Done');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Export', 'one', web);
  const questionId = (await settled(runtime, id)).messages.at(-1)!.id;
  const reply = { questionId, answers: [2, 'Finance'] };
  const send = () => runtime.answer(id, reply);
  await expect(runtime.answer((await runtime.create()).id, reply)).rejects.toMatchObject({ status: 409 });
  await expect(runtime.answer(id, reply, { expectedModel: 'different' })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.answer(id, reply, { workspaceRevision: 1 })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.submit(id, 'Other', 'question:' + questionId)).rejects.toMatchObject({ status: 400 });
  for (const answers of [[2], [3, 'Other'], [1, 2], [2, ' ']]) {
    await expect(runtime.answer(id, { questionId, answers })).rejects.toBeDefined();
  }
  const [first, second] = await Promise.all([send(), send()]);
  expect(second).toEqual(first);
  const next = await settled(runtime, id);
  expect(next.messages.find(m => m.id === first.messageId)?.text).toBe('1. CSV\n2. Finance');
  const input = JSON.stringify(requests[1].filter(m => m.role === 'user'));
  expect(input).not.toContain('CSV');
  expect(input).toContain('Finance');
  expect(getCurrentTools(requests[1]).map(t => t.name)).toEqual(['ask_user']);
  const newer = next.messages.at(-1)!;
  expect(newer.questions).toEqual(questions);
  expect(newer.id).not.toBe(questionId);
  await expect(runtime.answer(id, { questionId, answers: [1, 'Finance'] })).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'I changed my mind', 'two');
  await settled(runtime, id);
  await expect(runtime.answer(id, { ...reply, questionId: newer.id })).rejects.toMatchObject({ status: 409 });
  expect(requests).toHaveLength(3);
  await runtime.close();
  const restored = await open({ dataDir: roots[0], mockResponse: () => { throw new Error('Unexpected retry.'); } });
  expect(await restored.answer(id, reply)).toEqual(first);
});

it('keeps the task and assistant descriptions after compaction', async () => {
  using opened = vi.spyOn(Harness, 'open');
  const requests: Message[][] = [];
  let summaries = 0;
  const extension = defineExtension({ name: 'test.export', tools: [defineTool({
    name: 'preview', description: 'Build preview', replay: 'safe', parameters: obj({}),
    async execute() { return { output: [{ type: 'text', text: 'Ready' }] }; }
  })] });
  const runtime = await open({ extensions: [extension], mockResponse: ({ messages }) => {
    if (getCurrentSystemPrompt(messages).includes('context summarization assistant')) {
      summaries++;
      return fauxAssistantMessage('Discussing an export.');
    }
    requests.push([...messages]);
    if (requests.length === 1) return calls(ask());
    return requests.length === 2 ? calls(fauxToolCall('preview', {})) : fauxAssistantMessage('Done');
  } });
  const { id } = await runtime.create();
  const task = 'Prepare an export. Do not publish it.';
  await runtime.submit(id, task, 'one', web);
  const questionId = (await settled(runtime, id)).messages.at(-1)!.id;
  const harness: Harness = await opened.mock.results[0].value;
  await harness.commit(tx => configure(tx, Number(id) as ConversationId, {
    compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 }
  }), BACKGROUND_CONTEXT);
  await runtime.answer(id, { questionId, answers: [1, 'Finance'] });
  await settled(runtime, id);
  expect(summaries).toBe(2);
  expect(requests).toHaveLength(3);
  for (const messages of requests.slice(1)) {
    const user = JSON.stringify(messages.filter(m => m.role === 'user'));
    expect(user).toContain('Finance');
    expect(user).toContain(task);
    expect(user).not.toContain('For print');
    expect(JSON.stringify(messages.filter(m => m.role === 'assistant'))).toContain('For print');
  }
});

it('preserves a queued client’s question setting when resuming its own reply', async () => {
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const visible: boolean[] = [];
  const runtime = await open({ mockResponse: async ({ messages }) => {
    visible.push(getCurrentTools(messages).some(t => t.name === 'ask_user'));
    if (visible.length === 1) {
      start.resolve();
      await release.promise;
      return fauxAssistantMessage('First');
    }
    return visible.length === 2 ? fauxAssistantMessage('Partial', { stopReason: 'length' }) : fauxAssistantMessage('Done');
  } });
  const { id } = await runtime.create();
  const first = await runtime.submit(id, 'First', 'first', { allowQuestions: false });
  await start.promise;
  try { await runtime.submit(id, 'Next', 'next', { steerId: first.id, allowQuestions: true }); }
  finally { release.resolve(); }
  const run = await eventually(async () => {
    const { resumableRunId } = await runtime.get(id);
    expect(resumableRunId).toBeDefined();
    return resumableRunId!;
  });
  await runtime.resume(id, run);
  await settled(runtime, id);
  expect(visible).toEqual([false, true, true]);
});
