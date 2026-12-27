import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GenerationTask, defineExtension, defineTool, hook } from '@earendil-works/pi-durable';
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
// Each user message asks for one command, one question or two delegated tasks.
const mockResponse: RuntimeOptions['mockResponse'] = ctx => {
  const { messages } = ctx;
  const text = JSON.stringify(messages.findLast(message => message.role === 'user')!.content);
  if (lastMessage(ctx)?.role === 'toolResult' || text.includes('Thanks')) return fauxAssistantMessage('Done.');
  if (text.includes('Ask')) return call('ask_user', { questions: [{ question: 'Which format?', options: [] }] });
  if (text.includes('Delegate') && getCurrentTools(messages).some(tool => tool.name === 'delegate')) {
    return fauxAssistantMessage(['Deploy it.', 'Test it.'].map(task => fauxToolCall('delegate', { task })), { stopReason: 'toolUse' });
  }
  return call('bash', { command: 'deploy --token private-value' });
};
const options = { extensions: [deploy], mockResponse, workspaceApproval: { scope: 'a', extensions: [deploy.name] } };
const notifier = () => ({ destination: 'telegram:dm:1:2', send: vi.fn<OwnerNotifier['send']>().mockResolvedValue(undefined) });
const alerts = (target: Pick<ReturnType<typeof notifier>, 'send'>) => target.send.mock.calls.map(([alert]) => alert);

let now = 0;
const timers = new Set<{ at: number; delayMs: number; callback(): void }>();
beforeEach(() => {
  now = Date.parse('2027-01-01T00:00Z');
  timers.clear();
  const arm = schedule.wallClockTimer;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, delayMs, background) => {
    if (delayMs < 1000) return arm(callback, delayMs, background);
    const timer = { at: now + delayMs, delayMs, callback };
    timers.add(timer);
    return () => timers.delete(timer);
  });
});
afterEach(() => { vi.restoreAllMocks(); });
function advance(ms: number) {
  now += ms;
  for (const timer of timers) if (timer.at <= now && timers.delete(timer)) timer.callback();
}
/** Let time pass until the next check, which Pilot makes every 15 seconds. */
async function look(ms = 15_000) {
  advance(ms);
  await eventually(() => expect([...timers].some(timer => timer.delayMs === 15_000 && timer.at === now + 15_000)).toBe(true));
}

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
  await look(59_000);
  expect(alerts(ownerNotifier)).toEqual([]);
  await look();
  expect(alerts(ownerNotifier)).toEqual([{ conversationId: id, title: 'Release', tool: 'bash' }]);
  await look(3_600_000);
  expect(alerts(ownerNotifier)).toHaveLength(1);
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  await settled(runtime, id);
  // The next request in the chat is another one.
  await runtime.submit(id, 'Deploy again', 'two');
  await requested(runtime, id);
  await look(60_000);
  expect(alerts(ownerNotifier)).toHaveLength(2);
});

it.each(['approve', 'deny', 'stop'])('sends nothing about a request after an early %s', async decision => {
  const ownerNotifier = notifier();
  const runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy', 'one');
  const request = await requested(runtime, id);
  if (decision === 'stop') await runtime.stop(id);
  else await runtime.approveWorkspace(id, request.taskId, decision === 'approve', request.park);
  await settled(runtime, id);
  await look();
  await look(60_000);
  expect(alerts(ownerNotifier)).toEqual(decision === 'stop' ? [] : [expect.objectContaining({ ended: 'finished' })]);
});

it('keeps count of the minute and of what it has said across restarts, and starts over with another account', async () => {
  let ownerNotifier = notifier();
  let runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy', 'one');
  await requested(runtime, id);
  async function restart(target = notifier()) {
    await runtime.close();
    timers.clear();
    ownerNotifier = target;
    runtime = await open({ ...options, ownerNotifier, dataDir: roots[0] });
    await requested(runtime, id);
  }
  await look(40_000);
  await restart();
  expect(alerts(ownerNotifier)).toEqual([]);
  await look(20_000);
  expect(alerts(ownerNotifier)).toHaveLength(1);
  await restart();
  await look(60_000);
  expect(alerts(ownerNotifier)).toEqual([]);
  const replaced = { ...notifier(), destination: 'telegram:dm:1:3' };
  await restart(replaced);
  // The account goes away while Pilot reads what to tell it, and the next one comes while a message is on its way.
  advance(15_000);
  replaced.destination = '';
  await look(0);
  expect(alerts(ownerNotifier)).toEqual([]);
  replaced.destination = 'telegram:dm:1:3';
  replaced.send.mockImplementationOnce(async () => {
    await runtime.connectAlerts('telegram:dm:1:4');
    replaced.destination = 'telegram:dm:1:4';
  });
  await look();
  expect(alerts(ownerNotifier)).toHaveLength(2);
});

it.each(['the last one', 'the last one of a steered reply', 'another reply'])('names the parent chat of each specialist that waits, and says that the chat finished after %s', async after => {
  const ownerNotifier = notifier();
  const steer = after.includes('steered') && Promise.withResolvers<string>();
  const runtime = await open({ ...options, ownerNotifier, mockResponse: async (...request) => {
    if (steer && lastMessage(request[0])?.role === 'user') await runtime.submit(id, 'Thanks', 'steer', { steerId: await steer.promise }).catch(() => {});
    return mockResponse(...request);
  } });
  const { id } = await runtime.create({ title: 'Parent' });
  const { id: prompt } = await runtime.submit(id, 'Delegate it', 'one');
  if (steer) steer.resolve(prompt);
  const tasks = async () => (await runtime.get(id)).delegations ?? [];
  await eventually(async () => expect((await tasks()).map(task => task.approvals?.length)).toEqual([1, 1]));
  await settled(runtime, id);
  await look();
  await look(60_000);
  const waiting = { conversationId: id, title: 'Parent', entry: expect.any(Number), tool: 'bash' };
  if (after === 'another reply') await runtime.submit(id, 'Thanks', 'two');
  else for (const task of [0, 1]) {
    expect(alerts(ownerNotifier)).toEqual([waiting, waiting]);
    const { conversationId, approvals } = (await tasks())[task];
    const { taskId, park } = approvals![0].approval!;
    await runtime.approveWorkspace(conversationId, taskId, true, park);
    await eventually(async () => expect((await tasks())[task].status).toBe('completed'));
    await look();
    await look(60_000);
  }
  await settled(runtime, id);
  await look();
  await look(60_000);
  expect(alerts(ownerNotifier)).toEqual([waiting, waiting, { conversationId: id, title: 'Parent', entry: expect.any(Number), ended: 'finished' }]);
});

it.each(['open', 'answered', 'disabled'])('tells the owner only about an open, enabled question (%s)', async state => {
  const ownerNotifier = notifier();
  let runtime = await open({ ...options, ownerNotifier });
  const { id } = await runtime.create({ title: 'Export' });
  await runtime.submit(id, 'Ask me', 'one', { allowQuestions: true });
  await settled(runtime, id);
  await look();
  if (state === 'disabled') {
    await runtime.close();
    timers.clear();
    runtime = await open({ ...options, ownerNotifier, questionsEnabled: false, dataDir: roots[0] });
  } else if (state === 'answered') {
    await runtime.answer(id, { questionId: (await runtime.get(id)).messages.at(-1)!.id, answers: ['PDF'] });
    // The chat goes on to a command and is idle again before the minute is over.
    const request = await requested(runtime, id);
    await runtime.approveWorkspace(id, request.taskId, true, request.park);
    await settled(runtime, id);
    await runtime.read([{ id, messageId: (await runtime.get(id)).messages.at(-1)!.id }]);
  }
  await look(60_000);
  await look(60_000);
  expect(alerts(ownerNotifier)).toEqual(state === 'open' ? [{ conversationId: id, title: 'Export', entry: expect.any(Number) }] : []);
});

const daily = { name: 'Check', prompt: 'Check it.', schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' } } as const;

it('tells about a question after a slow hook, and about a routine that could not start beside it', async () => {
  const hooked = Promise.withResolvers<void>();
  const slow = defineExtension({ name: 'test.after', hooks: [hook(GenerationTask, { async afterRun() { await hooked.promise; } })] });
  const ownerNotifier = notifier();
  const runtime = await open({ ...options, extensions: [deploy, slow], ownerNotifier, routinesEnabled: true });
  const { id } = await runtime.create({ title: 'Export' });
  await runtime.routines.create(id, daily);
  await runtime.submit(id, 'Ask me', 'one', { allowQuestions: true });
  await eventually(async () => expect((await runtime.get(id)).messages.at(-1)?.questions).toBeDefined());
  await look(90_000);
  expect(alerts(ownerNotifier)).toEqual([]);
  hooked.resolve();
  await settled(runtime, id);
  await look();
  const asked = { conversationId: id, title: 'Export', entry: parseInt((await runtime.get(id)).messages.at(-1)!.id, 10) };
  expect(alerts(ownerNotifier)).toEqual([asked]);
  using _calendar = vi.spyOn(schedule, 'dueOccurrence').mockImplementationOnce(() => { throw new Error('Broken calendar.'); });
  await look(9 * 3_600_000);
  await eventually(async () => expect((await runtime.activity()).unread[0].failures).toHaveLength(1));
  await look();
  await look(60_000);
  expect(alerts(ownerNotifier)).toEqual([asked, { ...asked, ended: 'failed' }]);
});

it('tells the owner once about a reply that nobody has seen for a minute, and again after a failure or a visit', async () => {
  let answer: () => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>> = () => fauxAssistantMessage('Private notes.');
  const ownerNotifier = notifier();
  const runtime = await open({ mockResponse: () => answer(), ownerNotifier, routinesEnabled: true });
  const { id } = await runtime.create({ title: 'Release' });
  const seen = async () => runtime.read([{ id, messageId: (await runtime.get(id)).messages.at(-1)!.id }]);
  /** Let the reply end and be noticed. */
  const ended = async () => { await settled(runtime, id); await look(); };
  await runtime.submit(id, 'Write it', 'one');
  await ended();
  await look(45_000);
  await seen();
  // The minute of a new reply starts with that reply.
  await runtime.submit(id, 'Write it again', 'two');
  await ended();
  await look(45_000);
  expect(alerts(ownerNotifier)).toEqual([]);
  await look();
  const finished = { conversationId: id, title: 'Release', ended: 'finished', entry: expect.any(Number) };
  expect(alerts(ownerNotifier)).toEqual([finished]);

  // The owner has not opened the chat, so only a failure is news.
  const routine = await runtime.routines.create(id, daily);
  async function run() {
    ownerNotifier.send.mockClear();
    await runtime.routines.run(id, routine.id);
    await ended();
    await look(60_000);
    return alerts(ownerNotifier);
  }
  expect(await run()).toEqual([]);
  answer = () => { throw new Error('Invalid request.'); };
  expect(await run()).toEqual([{ ...finished, ended: 'failed' }]);
  expect(await run()).toEqual([]);
  await seen();
  answer = () => fauxAssistantMessage('All good.');
  expect(await run()).toEqual([finished]);
  await seen();

  // A chat that works again keeps its message until it is idle, but not a minute longer.
  ownerNotifier.send.mockClear();
  await runtime.submit(id, 'Write more', 'three');
  await ended();
  const busy = Promise.withResolvers<void>();
  answer = async () => { await busy.promise; return fauxAssistantMessage('All good.'); };
  await runtime.routines.run(id, routine.id);
  await look(60_000);
  expect(alerts(ownerNotifier)).toEqual([]);
  busy.resolve();
  await ended();
  expect(alerts(ownerNotifier)).toEqual([finished]);

  // Another account hears about the result of the last hour, although an older one waits in the same chat.
  await look(7_200_000);
  expect(await run()).toEqual([]);
  await runtime.connectAlerts('telegram:dm:1:3');
  ownerNotifier.destination = 'telegram:dm:1:3';
  await look();
  await look(60_000);
  // It leads to the older one, since the end of the chat would count as having read both.
  const { unread: [{ replies }] } = await runtime.activity();
  expect(replies).toHaveLength(3);
  expect(alerts(ownerNotifier)).toEqual([{ ...finished, entry: parseInt(replies![0], 10) }]);
});

it('keeps trying until a message is through, also after a crash or with a new token, and lets others pass a refused one', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let ownerNotifier = notifier();
  const settings = { mockResponse: () => fauxAssistantMessage('Done.'), routinesEnabled: true };
  let runtime = await open({ ...settings, ownerNotifier });
  const chats: string[] = [];
  for (const title of ['First', 'Second']) {
    const { id } = await runtime.create({ title });
    await runtime.submit(id, 'Write it', title);
    await settled(runtime, id);
    chats.push(title);
  }
  const { id: report } = await runtime.create({ title: 'Report' });
  await runtime.routines.run(report, (await runtime.routines.create(report, daily)).id);
  await settled(runtime, report);
  const titles = () => alerts(ownerNotifier).map(alert => alert.title);
  await look();
  ownerNotifier.send.mockResolvedValueOnce({ retryAfterMs: 100_000 });
  await look(60_000);
  expect(titles()).toEqual(['First']);
  await look(90_000);
  expect(titles()).toEqual(['First']);
  // The service answers again but refuses this message. Pilot stops before it can note the other.
  ownerNotifier.send.mockRejectedValueOnce(Object.assign(new Error('Refused.'), { code: 'telegram_400' }))
    .mockImplementationOnce(async () => { void runtime.close(); });
  advance(15_000);
  await eventually(() => expect(titles()).toEqual(['First', ...chats]));
  await runtime.close();
  timers.clear();
  ownerNotifier = notifier();
  ownerNotifier.send.mockRejectedValue(Object.assign(new Error('Refused.'), { code: 'telegram_401' }));
  // A channel for routines gets only what they do from now on.
  const routineNotifier = { destination: '@channel', send: vi.fn<RoutineNotifier['send']>() };
  runtime = await open({ ...settings, ownerNotifier, routineNotifier, dataDir: roots[0] });
  await look();
  chats.push('Report');
  expect(titles()).toEqual(chats);
  // A new result can replace a refused one between checks, during a two-minute retry pause.
  await look(30_000);
  await look(60_000);
  ownerNotifier.send.mockClear();
  await runtime.submit(report, 'Update it', 'again');
  await settled(runtime, report);
  await look();
  await look(60_000);
  expect(titles()).toEqual(['Report']);
  // The owner replaces the token and connects the same account.
  ownerNotifier.send.mockReset().mockResolvedValue(undefined);
  await runtime.connectAlerts(ownerNotifier.destination);
  await look();
  expect(titles()).toEqual(chats);
  await look(3_600_000);
  expect(titles()).toEqual(chats);
  expect(routineNotifier.send).not.toHaveBeenCalled();
});

it('tells a new account what waits for approval and what else has come in the last hour, and leaves routines to their channel', async () => {
  const reply = Promise.withResolvers<void>();
  const ownerNotifier = { ...notifier(), destination: undefined as string | undefined };
  const routineNotifier = { destination: '@channel', send: vi.fn<RoutineNotifier['send']>().mockResolvedValue(undefined) };
  const runtime = await open({ ...options, ownerNotifier, routineNotifier, routinesEnabled: true, mockResponse: async (ctx, ...rest) => {
    const text = JSON.stringify(ctx.messages.findLast(message => message.role === 'user')!.content);
    if (text.includes('slowly')) await reply.promise;
    return /Deploy|Ask/.test(text) ? mockResponse(ctx, ...rest) : fauxAssistantMessage('Done.');
  } });
  const start = async (title: string, text: string) => {
    const { id } = await runtime.create({ title });
    await runtime.submit(id, text, title, { allowQuestions: text === 'Ask me' });
    return id;
  };
  await settled(runtime, await start('Before', 'Write it'));
  await requested(runtime, await start('Waiting', 'Deploy'));
  await look();
  await look(3_600_000);
  const during = await start('During', 'Write it slowly');
  // The reply ends while the owner is still busy with the bot.
  reply.resolve();
  await settled(runtime, during);
  await runtime.connectAlerts('telegram:dm:1:2');
  ownerNotifier.destination = 'telegram:dm:1:2';
  const report = await start('Report', 'Ask me');
  await settled(runtime, report);
  await look();
  await look(60_000);
  await runtime.routines.run(report, (await runtime.routines.create(report, { ...daily, prompt: 'Deploy' })).id);
  const request = await requested(runtime, report);
  for (const archived of [true, false]) await runtime.configureSummary(report, { archived });
  await runtime.approveWorkspace(report, request.taskId, true, request.park);
  await settled(runtime, report);
  await look();
  await look(60_000);
  expect(alerts(ownerNotifier).map(({ title, tool, ended }) => [title, tool ?? ended ?? 'asks']))
    .toEqual([['Waiting', 'bash'], ['Report', 'asks'], ['During', 'finished']]);
  await eventually(() => expect(routineNotifier.send).toHaveBeenCalledOnce());
});
