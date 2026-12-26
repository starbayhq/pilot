import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { OwnerNotifier, PilotRuntime, RoutineNotifier, RuntimeOptions } from '../src/index.ts';
import * as schedule from '../src/routine-schedule.ts';
import { lastMessage } from '../../../tests/faux.ts';
import { runtimeFixture } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ routinesEnabled: false });
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, 5000);
const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const deploy = defineExtension({ name: 'test.workspace', tools: [defineTool({
  name: 'bash', description: 'Run a command.', parameters: obj({ command: str() }), replay: 'unsafe',
  async execute() { return { output: [{ type: 'text', text: 'Ran.' }] }; }
})] });
// Each user message asks for one command, one question or one delegated task.
const mockResponse: RuntimeOptions['mockResponse'] = ctx => {
  const { messages } = ctx;
  if (lastMessage(ctx)?.role === 'toolResult') return fauxAssistantMessage('Done.');
  const text = JSON.stringify(messages.findLast(message => message.role === 'user')!.content);
  if (text.includes('Ask')) return call('ask_user', { questions: [{ question: 'Which format?', options: [] }] });
  if (text.includes('Delegate') && getCurrentTools(messages).some(tool => tool.name === 'delegate')) return call('delegate', { task: 'Deploy it.' });
  return call('bash', { command: 'deploy --token private-value' });
};
const options = { extensions: [deploy], mockResponse, workspaceApproval: { scope: 'a', extensions: [deploy.name] } };
const notifier = () => ({ destination: 'telegram:dm:1:2', send: vi.fn<OwnerNotifier['send']>().mockResolvedValue(undefined) });
const alerts = (target: Pick<ReturnType<typeof notifier>, 'send'>) => target.send.mock.calls.map(([alert]) => alert);
/** The alerts about a chat that waits for the owner. */
const sent = (target: ReturnType<typeof notifier>) => alerts(target).filter(alert => !alert.ended);

let now = 0;
const timers = new Set<{ at: number; callback(): void }>();
beforeEach(() => {
  now = Date.parse('2027-01-01T00:00Z');
  timers.clear();
  const arm = schedule.wallClockTimer;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, delayMs, background) => {
    if (delayMs < 1000) return arm(callback, delayMs, background);
    const timer = { at: now + delayMs, callback };
    timers.add(timer);
    return () => timers.delete(timer);
  });
});
afterEach(() => { vi.restoreAllMocks(); });
function advance(ms: number) {
  now += ms;
  for (const timer of timers) if (timer.at <= now && timers.delete(timer)) timer.callback();
}
// The alert is asleep once its timer is armed, a minute from the request.
const armed = () => eventually(() => expect([...timers].some(timer => timer.at === now + 60_000)).toBe(true));
// Long enough for a due alert to be sent, on a real clock.
const quiet = () => new Promise(resolve => setTimeout(resolve, 150));

const requested = (runtime: PilotRuntime, id: string) => eventually(async () => {
  const { liveTools, delegations } = await runtime.get(id);
  const request = [...liveTools, ...delegations?.[0]?.approvals ?? []].find(tool => tool.approval)?.approval;
  expect(request).toBeDefined();
  return request!;
});
const settled = (runtime: PilotRuntime, id: string) => eventually(async () => expect((await runtime.get(id)).status).not.toBe('running'));

it('tells the owner once about an approval that still waits after a minute, without its arguments', async () => {
  const ownerNotifier = notifier();
  const runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create({ title: 'Release' });
  await runtime.submit(id, 'Deploy', 'one', { allowQuestions: true });
  const request = await requested(runtime, id);
  await armed();
  advance(59_000);
  await quiet();
  expect(sent(ownerNotifier)).toEqual([]);
  advance(1000);
  await eventually(() => expect(sent(ownerNotifier)).toEqual([{ conversationId: id, title: 'Release', tool: 'bash' }]));
  advance(3_600_000);
  await quiet();
  expect(sent(ownerNotifier)).toHaveLength(1);
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  await settled(runtime, id);
  // The next request in the chat is another one.
  await runtime.submit(id, 'Deploy again', 'two');
  await requested(runtime, id);
  await armed();
  advance(60_000);
  await eventually(() => expect(sent(ownerNotifier)).toHaveLength(2));
});

it.each(['approve', 'deny', 'stop'])('sends nothing after an early %s', async decision => {
  const ownerNotifier = notifier();
  const runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy', 'one');
  const request = await requested(runtime, id);
  await armed();
  if (decision === 'stop') await runtime.stop(id);
  else await runtime.approveWorkspace(id, request.taskId, decision === 'approve', request.park);
  await settled(runtime, id);
  advance(60_000);
  await quiet();
  expect(sent(ownerNotifier)).toEqual([]);
});

it('keeps the remaining wait across a restart, and never repeats an alert or sends it to another owner', async () => {
  let ownerNotifier = notifier();
  let runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy', 'one');
  await requested(runtime, id);
  await armed();
  async function restart(target = notifier()) {
    await runtime.close();
    timers.clear();
    ownerNotifier = target;
    runtime = await open({ ...options, ownerNotifier, dataDir: roots[0] });
    await requested(runtime, id);
  }
  advance(40_000);
  await restart();
  await quiet();
  expect(sent(ownerNotifier)).toEqual([]);
  advance(20_000);
  await eventually(() => expect(sent(ownerNotifier)).toHaveLength(1));
  await restart();
  advance(60_000);
  await quiet();
  expect(sent(ownerNotifier)).toEqual([]);

  const other = (await runtime.create()).id;
  await runtime.submit(other, 'Deploy', 'two');
  await requested(runtime, other);
  await armed();
  await restart({ ...notifier(), destination: 'telegram:dm:1:3' });
  advance(60_000);
  await quiet();
  expect(sent(ownerNotifier)).toEqual([]);
});

it('names the parent chat of a specialist that waits', async () => {
  const ownerNotifier = notifier();
  const runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create({ title: 'Parent' });
  await runtime.submit(id, 'Delegate it', 'one');
  await requested(runtime, id);
  await armed();
  advance(60_000);
  await eventually(() => expect(sent(ownerNotifier)).toEqual([{ conversationId: id, title: 'Parent', tool: 'bash' }]));
});

it.each([false, true])('tells the owner about a question only while it has no answer (answered: %s)', async answered => {
  const ownerNotifier = notifier();
  const runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create({ title: 'Export' });
  await runtime.submit(id, 'Ask me', 'one', { allowQuestions: true });
  await settled(runtime, id);
  await armed();
  if (answered) {
    await runtime.answer(id, { questionId: (await runtime.get(id)).messages.at(-1)!.id, answers: ['PDF'] });
    // The chat goes on to a command and is idle again before the minute is over.
    const request = await requested(runtime, id);
    await runtime.approveWorkspace(id, request.taskId, true, request.park);
    await settled(runtime, id);
  }
  advance(60_000);
  await quiet();
  if (!answered) await eventually(() => expect(sent(ownerNotifier)).toHaveLength(1));
  expect(sent(ownerNotifier)).toEqual(answered ? [] : [{ conversationId: id, title: 'Export' }]);
});

const daily = { name: 'Check', prompt: 'Check it.', schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' } } as const;
const ended = async (runtime: PilotRuntime, id: string) => {
  await settled(runtime, id);
  await armed();
};

it('tells the owner once about a reply that nobody has seen for a minute, and again after a failure or a visit', async () => {
  let answer = () => fauxAssistantMessage('Private notes.');
  const ownerNotifier = notifier();
  const runtime = await open({ mockResponse: () => answer(), ownerNotifier, routinesEnabled: true });
  const { id } = await runtime.create({ title: 'Release' });
  const seen = async () => runtime.read([{ id, messageId: (await runtime.get(id)).messages.at(-1)!.id }]);
  await runtime.submit(id, 'Write it', 'one');
  await ended(runtime, id);
  await seen();
  advance(60_000);
  await quiet();
  expect(alerts(ownerNotifier)).toEqual([]);

  await runtime.submit(id, 'Write it again', 'two');
  await ended(runtime, id);
  advance(59_000);
  await quiet();
  expect(alerts(ownerNotifier)).toEqual([]);
  // A refused message goes out later, although the chat counts as told by then.
  ownerNotifier.send.mockResolvedValueOnce({ retryAfterMs: 5000 });
  advance(1000);
  await eventually(() => expect([...timers].some(timer => timer.at === now + 5000)).toBe(true));
  advance(5000);
  const finished = { conversationId: id, title: 'Release', ended: 'finished' };
  await eventually(() => expect(alerts(ownerNotifier)).toEqual([finished, finished]));

  // The owner has not opened the chat, so only a failure is news.
  const routine = await runtime.routines.create(id, daily);
  async function run() {
    ownerNotifier.send.mockClear();
    await runtime.routines.run(id, routine.id);
    await ended(runtime, id);
    advance(60_000);
    await quiet();
    return alerts(ownerNotifier);
  }
  expect(await run()).toEqual([]);
  answer = () => { throw new Error('Invalid request.'); };
  expect(await run()).toEqual([{ ...finished, ended: 'failed' }]);
  expect(await run()).toEqual([]);
  await seen();
  answer = () => fauxAssistantMessage('All good.');
  expect(await run()).toEqual([finished]);
});

it('covers a prompt that runs already when the owner connects, and leaves routines to their channel', async () => {
  const reply = Promise.withResolvers<void>();
  const ownerNotifier = { ...notifier(), destination: undefined as string | undefined };
  const routineNotifier = { destination: '@channel', send: vi.fn<RoutineNotifier['send']>().mockResolvedValue(undefined) };
  const runtime = await open({ mockResponse: async () => { await reply.promise; return fauxAssistantMessage('Done.'); },
    ownerNotifier, routineNotifier, routinesEnabled: true });
  const { id } = await runtime.create({ title: 'Release' });
  await runtime.submit(id, 'Write it', 'one');
  ownerNotifier.destination = 'telegram:dm:1:2';
  await runtime.alertOpenPrompts();
  const other = (await runtime.create({ title: 'Report' })).id;
  await runtime.routines.run(other, (await runtime.routines.create(other, daily)).id);
  reply.resolve();
  await settled(runtime, other);
  await ended(runtime, id);
  advance(60_000);
  await eventually(() => expect(alerts(ownerNotifier)).toEqual([{ conversationId: id, title: 'Release', ended: 'finished' }]));
  await quiet();
  expect(ownerNotifier.send).toHaveBeenCalledOnce();
  expect(routineNotifier.send).toHaveBeenCalledOnce();
});
