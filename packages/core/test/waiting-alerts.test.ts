import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { PilotRuntime, RuntimeOptions, WaitingNotifier } from '../src/index.ts';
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
const notifier = () => ({ destination: 'telegram:dm:1:2', send: vi.fn<WaitingNotifier['send']>().mockResolvedValue(undefined) });
const sent = (target: ReturnType<typeof notifier>) => target.send.mock.calls.map(([alert]) => alert);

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
  const waitingNotifier = notifier();
  const runtime = await open({ ...options, waitingNotifier });
  const { id } = await runtime.create({ title: 'Release' });
  await runtime.submit(id, 'Deploy', 'one', { allowQuestions: true });
  const request = await requested(runtime, id);
  await armed();
  advance(59_000);
  await quiet();
  expect(sent(waitingNotifier)).toEqual([]);
  advance(1000);
  await eventually(() => expect(sent(waitingNotifier)).toEqual([{ conversationId: id, title: 'Release', tool: 'bash' }]));
  advance(3_600_000);
  await quiet();
  expect(waitingNotifier.send).toHaveBeenCalledOnce();
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  await settled(runtime, id);
  // The next request in the chat is another one.
  await runtime.submit(id, 'Deploy again', 'two');
  await requested(runtime, id);
  await armed();
  advance(60_000);
  await eventually(() => expect(waitingNotifier.send).toHaveBeenCalledTimes(2));
});

it.each(['approve', 'deny', 'stop'])('sends nothing after an early %s', async decision => {
  const waitingNotifier = notifier();
  const runtime = await open({ ...options, waitingNotifier });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy', 'one');
  const request = await requested(runtime, id);
  await armed();
  if (decision === 'stop') await runtime.stop(id);
  else await runtime.approveWorkspace(id, request.taskId, decision === 'approve', request.park);
  await settled(runtime, id);
  advance(60_000);
  await quiet();
  expect(waitingNotifier.send).not.toHaveBeenCalled();
});

it('keeps the remaining wait across a restart, and never repeats an alert or sends it to another owner', async () => {
  let waitingNotifier = notifier();
  let runtime = await open({ ...options, waitingNotifier });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy', 'one');
  await requested(runtime, id);
  await armed();
  async function restart(target = notifier()) {
    await runtime.close();
    timers.clear();
    waitingNotifier = target;
    runtime = await open({ ...options, waitingNotifier, dataDir: roots[0] });
    await requested(runtime, id);
  }
  advance(40_000);
  await restart();
  await quiet();
  expect(waitingNotifier.send).not.toHaveBeenCalled();
  advance(20_000);
  await eventually(() => expect(waitingNotifier.send).toHaveBeenCalledOnce());
  await restart();
  advance(60_000);
  await quiet();
  expect(waitingNotifier.send).not.toHaveBeenCalled();

  const other = (await runtime.create()).id;
  await runtime.submit(other, 'Deploy', 'two');
  await requested(runtime, other);
  await armed();
  await restart({ ...notifier(), destination: 'telegram:dm:1:3' });
  advance(60_000);
  await quiet();
  expect(waitingNotifier.send).not.toHaveBeenCalled();
});

it('names the parent chat of a specialist that waits', async () => {
  const waitingNotifier = notifier();
  const runtime = await open({ ...options, waitingNotifier });
  const { id } = await runtime.create({ title: 'Parent' });
  await runtime.submit(id, 'Delegate it', 'one');
  await requested(runtime, id);
  await armed();
  advance(60_000);
  await eventually(() => expect(sent(waitingNotifier)).toEqual([{ conversationId: id, title: 'Parent', tool: 'bash' }]));
});

it.each([false, true])('tells the owner about a question only while it has no answer (answered: %s)', async answered => {
  const waitingNotifier = notifier();
  const runtime = await open({ ...options, waitingNotifier });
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
  if (!answered) await eventually(() => expect(waitingNotifier.send).toHaveBeenCalled());
  expect(sent(waitingNotifier)).toEqual(answered ? [] : [{ conversationId: id, title: 'Export' }]);
});
