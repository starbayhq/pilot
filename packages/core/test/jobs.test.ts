import { expect, it } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { manualClock } from '../../../tests/manual-clock.ts';
import { waitForAbort } from '../../../tests/faux.ts';
import { approval, decide, eventually, runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ routinesEnabled: false, delegationEnabled: false });
const check = 'pnpm test';
const say = (text: string) => fauxAssistantMessage(text);
const run = (command: string, more: { working_dir?: string } = {}) => fauxAssistantMessage(fauxToolCall('bash', { command, ...more }), { stopReason: 'toolUse' });
const look = () => fauxAssistantMessage(fauxToolCall('read', { path: 'notes.md' }), { stopReason: 'toolUse' });
type Reply = ReturnType<typeof fauxAssistantMessage>;

/** A project whose check passes once a "fix" ran. The model gives the next reply to each request. */
function project(...replies: Reply[]) {
  const calls: string[] = [], requests: Message[][] = [];
  let fixed = false;
  const extension = defineExtension({ name: 'pilot.bash', tools: [defineTool({
    name: 'bash', description: 'Run a command.', parameters: obj({ command: str(), working_dir: opt(str()) }), replay: 'unsafe',
    async execute({ command }, _api, ctx) {
      calls.push(command);
      if (command === 'slow') await waitForAbort(ctx.abortSignal);
      if (command === 'fix') fixed = true;
      if (command === 'break') fixed = false;
      return { isError: command === check && !fixed, output: [{ type: 'text', text: 'Output.' }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: .25 } } };
    }
  }), defineTool({
    name: 'read', description: 'Read a file.', parameters: obj({ path: str() }), replay: 'safe',
    async execute() { return { output: [{ type: 'text', text: 'Contents.' }] }; }
  })] });
  return { calls, requests, options: {
    extensions: [extension], agent: { model: 'faux/faux-1', instructions: '' }, workspaceApproval: { scope: 'app', extensions: [extension.name] },
    mockResponse: ({ messages }: { messages: readonly Message[] }) => {
      requests.push([...messages]);
      return replies[requests.length - 1] ?? say('Nothing more to do.');
    }
  } };
}
const notices = (state: { messages: { role: string; text: string }[] }) => state.messages.filter(m => m.role === 'system' && m.text.startsWith('The check has not passed yet'));

it('ends a job when its check succeeds, and runs the check without asking', async () => {
  const { calls, requests, options } = project(run('fix'), run(check), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60 } });
  expect((await approval(runtime, id)).arguments).toContain('fix');
  expect((await runtime.get(id)).job).toEqual({ check, until: expect.any(Number) });
  await decide(runtime, id, true);
  const state = await settled(runtime, id);
  expect(calls).toEqual(['fix', check]);
  expect(state).toMatchObject({ status: 'idle', job: { check, result: 'passed' } });
  expect(notices(state)).toEqual([]);
  expect(getCurrentSystemPrompt(requests[0])).toContain(check);
});

it('sends the model back to work after a claim, a failed check or a later change', async () => {
  const { calls, options } = project(
    run('break'), say('It works now.'),
    run(check), say('The test fails, but the code is right.'),
    run('fix'), run(check), run('tidy up'), say('Done.'),
    run(check, { working_dir: 'docs' }), say('It passed in docs.'),
    run(check), look(), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60 } });
  const state = await settled(runtime, id);
  expect(calls).toEqual(['break', check, 'fix', check, 'tidy up', check, check]);
  expect(notices(state)).toHaveLength(4);
  expect(state.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Fixed.' });
  expect(state.job).toMatchObject({ result: 'passed' });
});

it('ends a job as open when the model stops working on it', async () => {
  const { requests, options } = project(run('change'), say('I need a password from you.'), say('I still need the password.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Deploy it.', 'one', { job: { check, minutes: 60 } });
  const state = await settled(runtime, id);
  expect(requests).toHaveLength(3);
  expect(notices(state)).toHaveLength(1);
  expect(state).toMatchObject({ status: 'idle', job: { result: 'open' } });
});

it('records how a job ended when Pilot asks for the final answer', async () => {
  const { requests, options } = project(...Array.from({ length: 10 }, look), say('I keep reading the same file.'));
  const runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60 } });
  const state = await settled(runtime, id);
  expect(requests).toHaveLength(11);
  expect(notices(state)).toEqual([]);
  expect(state.job).toMatchObject({ result: 'open' });
});

it('ends a job at its cost limit with an answer, and gives a resumed one as much again', async () => {
  const { calls, requests, options } = project(run('look'), run('look again'), say('I ran out of money.'), run('fix'), run(check), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60, dollars: .5 } });
  const ended = await settled(runtime, id);
  expect(calls).toEqual(['look', 'look again']);
  expect(getCurrentTools(requests[2])).toEqual([]);
  expect(ended.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'I ran out of money.' });
  expect(ended.job).toMatchObject({ result: 'open', overBudget: true, cost: .5, ms: expect.any(Number) });
  await runtime.resume(id, ended.resumableRunId!);
  const state = await settled(runtime, id);
  expect(state.job).toMatchObject({ result: 'passed', cost: 1 });
  expect(state.job).not.toHaveProperty('overBudget');
});

it('goes on with a job after a restart', async () => {
  const { calls, options } = project(run('change'), say('Done.'), run('fix'), run(check), say('Fixed.'));
  let requests = 0;
  let runtime = await open({ ...options, mockResponse: async (ctx, request) => {
    if (++requests < 3) return options.mockResponse(ctx);
    await waitForAbort(request?.signal);
    return say('Cut off.');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60, trusted: true } });
  await eventually(() => expect(requests).toBe(3));
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  const state = await settled(runtime, id);
  expect(calls).toEqual(['change', 'fix', check]);
  expect(notices(state)).toHaveLength(1);
  expect(state.job).toMatchObject({ trusted: true, result: 'passed' });
});

it('lets the tasks of a trusted job work without asking, and checks again after them', async () => {
  const { calls, options } = project();
  const delegate = fauxAssistantMessage(fauxToolCall('delegate', { task: 'Make the fix.' }), { stopReason: 'toolUse' });
  const parent = [delegate, run(check), say('Fixed.')], child = [run('fix'), say('I made the fix.')];
  const runtime = await open({ ...options, delegationEnabled: true, mockResponse: ({ messages }) =>
    (getCurrentTools(messages).some(tool => tool.name === 'delegate') ? parent : child).shift() ?? say('Nothing more to do.') });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60, trusted: true } });
  const state = await settled(runtime, id);
  expect(calls).toEqual(['fix', check]);
  expect(state.job).toMatchObject({ result: 'passed' });
});

it('takes a message for after the reply into the job, and its trust away from delegated tasks once the owner stops it', async () => {
  const { calls, options } = project();
  const delegate = fauxAssistantMessage(fauxToolCall('delegate', { task: 'Make the fix.' }), { stopReason: 'toolUse' });
  const parent = [run('first'), say('Half done.'), delegate, run('slow')], stopped = Promise.withResolvers<void>();
  const runtime = await open({ ...options, delegationEnabled: true, async mockResponse({ messages }) {
    if (getCurrentTools(messages).some(tool => tool.name === 'delegate')) return parent.shift()!;
    await stopped.promise;
    return calls.includes('fix') ? say('I made the fix.') : run('fix');
  } });
  const { id } = await runtime.create();
  const { id: steerId } = await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60, trusted: true } });
  await runtime.submit(id, 'Then tidy up.', 'two', { steerId, followUp: true });
  await eventually(() => expect(calls).toEqual(['first', 'slow']));
  const { job } = await runtime.get(id);
  expect(job).toMatchObject({ trusted: true });
  expect(job).not.toHaveProperty('result');
  await runtime.stop(id);
  await settled(runtime, id);
  stopped.resolve();
  await eventually(async () => expect((await runtime.get(id)).delegations).toMatchObject([{ status: 'waiting' }]));
  expect(calls).toEqual(['first', 'slow']);
});

it('works without asking only for a trusted job and only while that job runs', async () => {
  const { calls, options } = project(run('fix'), run(check), say('Fixed.'), run('more'), say('Done.'));
  const runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60, trusted: true } });
  expect(await settled(runtime, id)).toMatchObject({ job: { trusted: true, result: 'passed' } });
  expect(calls).toEqual(['fix', check]);
  await runtime.submit(id, 'Do more.', 'two');
  await decide(runtime, id, false);
  const state = await settled(runtime, id);
  expect(calls).toEqual(['fix', check]);
  expect(state.job).toBeUndefined();
});

it('asks again in a resumed job once the owner has turned approvals on', async () => {
  const { calls, options } = project(run('slow'), run('fix'), run(check), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 60, trusted: true } });
  await eventually(() => expect(calls).toEqual(['slow']));
  await runtime.stop(id);
  const stopped = await settled(runtime, id);
  await runtime.configure(id, { yolo: false });
  await runtime.resume(id, stopped.resumableRunId!);
  await decide(runtime, id, true);
  expect((await settled(runtime, id)).job).toMatchObject({ check, until: expect.any(Number), result: 'passed' });
  expect(calls).toEqual(['slow', 'fix', check]);
});

it('stops a job at its own time limit and gives a resumed one the full time again', async () => {
  const clock = manualClock();
  const { calls, options } = project(run('slow'), run('fix'), run(check), say('Fixed.'));
  let runtime = await open({ ...options, clock, runTimeoutMs: 60_000 });
  const { id } = await runtime.create({ yolo: true });
  const start = clock.now();
  await runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes: 120 } });
  await eventually(() => expect(calls).toEqual(['slow']));
  expect((await runtime.get(id)).job?.until).toBe(start + 120 * 60_000);
  await clock.advance(119 * 60_000);
  expect((await runtime.get(id)).status).toBe('running');
  await clock.advance(61_000);
  const stopped = await settled(runtime, id);
  expect(stopped.job).not.toHaveProperty('result');
  await runtime.close();
  runtime = await open({ ...options, clock, dataDir: roots[0], runTimeoutMs: 60_000 });
  await runtime.resume(id, stopped.resumableRunId!);
  const state = await settled(runtime, id);
  expect(state.job).toMatchObject({ result: 'passed' });
  expect(state.job!.until).toBeGreaterThan(stopped.job!.until);
  expect(calls).toEqual(['slow', 'fix', check]);
});

it('runs a job beside ordinary replies, and only one more than the limit of each', async () => {
  const { calls, options } = project(...Array.from({ length: 2 }, () => run('slow')));
  const runtime = await open({ ...options, maxConcurrentRuns: 1 });
  const [job, chat, third] = await Promise.all([1, 2, 3].map(async () => (await runtime.create({ yolo: true })).id));
  await runtime.submit(job, 'Fix the bug.', 'one', { job: { check, minutes: 60 } });
  await runtime.submit(chat, 'Look into it.', 'two');
  await eventually(() => expect(calls).toEqual(['slow', 'slow']));
  await expect(runtime.submit(third, 'Fix this too.', 'three', { job: { check, minutes: 60 } })).rejects.toMatchObject({ status: 429 });
  await expect(runtime.submit(third, 'And this.', 'four')).rejects.toMatchObject({ status: 429 });
});

it('refuses a job without a project, a usable check or a time limit', async () => {
  const { options } = project();
  const runtime = await open(options);
  const { id } = await runtime.create();
  const hand = (job: { check: string; minutes: number }) => runtime.submit(id, 'Fix it.', 'one', { job });
  await expect(hand({ check: '  ', minutes: 60 })).rejects.toMatchObject({ status: 400 });
  await expect(hand({ check: 'x'.repeat(1001), minutes: 60 })).rejects.toMatchObject({ status: 400 });
  await expect(hand({ check, minutes: 0 })).rejects.toMatchObject({ status: 400 });
  await expect(hand({ check, minutes: 1441 })).rejects.toMatchObject({ status: 400 });
  const plain = await open({ agent: options.agent, mockResponse: options.mockResponse });
  const other = await plain.create();
  await expect(plain.submit(other.id, 'Fix it.', 'one', { job: { check, minutes: 60 } })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Choose a project') });
});
