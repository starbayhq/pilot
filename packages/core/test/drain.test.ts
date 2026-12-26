import { afterEach, expect, it, vi } from 'vitest';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str } from '@earendil-works/pi-schema';
import type { PilotRuntime, RoutineNotifier, RuntimeOptions } from '../src/index.ts';
import { onceIn, runtimeFixture } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false });
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, 5000);
afterEach(() => { vi.restoreAllMocks(); });

/** Steps that run until the test releases them. The model runs those that the message names, in turn. */
function steps(name = 'test.steps') {
  const started: string[] = [];
  const finished: string[] = [];
  const releases = new Map<string, () => void>();
  const extension = defineExtension({ name, tools: [defineTool({
    name: 'step', description: 'Run a step.', parameters: obj({ key: str() }), replay: 'unsafe',
    async execute({ key }, _api, ctx) {
      started.push(key);
      await new Promise<void>((resolve, reject) => {
        releases.set(key, resolve);
        ctx.abortSignal?.addEventListener('abort', () => reject(new Error('Cancelled.')), { once: true });
      });
      finished.push(key);
      return { output: [{ type: 'text', text: key + ' finished' }] };
    }
  })] });
  const mockResponse: RuntimeOptions['mockResponse'] = ctx => {
    const text = JSON.stringify(ctx.messages.findLast(message => message.role === 'user')!.content);
    const keys = text.match(/step-\w+/g) ?? [];
    const next = keys[ctx.messages.filter(message => message.role === 'toolResult').length];
    return next ? fauxAssistantMessage(fauxToolCall('step', { key: next }), { stopReason: 'toolUse' }) : fauxAssistantMessage('All done.');
  };
  return { extension, started, finished, options: { extensions: [extension], mockResponse }, release: (key: string) => releases.get(key)!() };
}
const settled = (runtime: PilotRuntime, id: string) => eventually(async () => {
  const state = await runtime.get(id);
  expect(state.status).not.toBe('running');
  return state;
});

it('finishes the running step, holds the next one and runs it once after the restart', async () => {
  const job = steps();
  let runtime = await open(job.options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'step-one step-two', 'job');
  await eventually(() => expect(job.started).toEqual(['step-one']));
  let drained = false;
  const draining = runtime.drain(10_000).then(() => { drained = true; });
  await expect(runtime.submit((await runtime.create()).id, 'Hello', 'late')).rejects.toMatchObject({ status: 503 });
  expect(drained).toBe(false);
  job.release('step-one');
  // The reply that asks for the second step still arrives.
  await draining;
  expect(job.started).toEqual(['step-one']);
  expect(job.finished).toEqual(['step-one']);
  await runtime.close();

  runtime = await open({ ...job.options, dataDir: roots[0] });
  await eventually(() => expect(job.started).toEqual(['step-one', 'step-two']));
  job.release('step-two');
  const state = await settled(runtime, id);
  expect(state.status).toBe('idle');
  expect(state.messages.filter(message => message.role === 'tool').map(message => message.text)).toEqual(['step-one finished', 'step-two finished']);
  expect(state.messages.at(-1)!.text).toBe('All done.');
});

it('stops waiting at the limit', async () => {
  const job = steps();
  const runtime = await open(job.options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'step-long', 'job');
  await eventually(() => expect(job.started).toEqual(['step-long']));
  const start = performance.now();
  await runtime.drain(200);
  expect(performance.now() - start).toBeGreaterThanOrEqual(200);
  expect(job.finished).toEqual([]);
  await runtime.close();
  // A closed store has nothing to wait for.
  await runtime.drain(60_000);
});

it('does not wait for a run that needs approval, and takes the decision after the restart', async () => {
  const job = steps('test.workspace');
  const options = { ...job.options, workspaceApproval: { scope: 'a', extensions: [job.extension.name] } };
  let runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'step-one', 'job');
  const request = () => eventually(async () => {
    const approval = (await runtime.get(id)).liveTools[0]?.approval;
    expect(approval).toBeDefined();
    return approval!;
  });
  const { taskId, park } = await request();
  await runtime.drain(60_000);
  await expect(runtime.approveWorkspace(id, taskId, true, park)).rejects.toMatchObject({ status: 503 });
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  const again = await request();
  await runtime.approveWorkspace(id, again.taskId, true, again.park);
  await eventually(() => expect(job.started).toEqual(['step-one']));
  job.release('step-one');
  expect((await settled(runtime, id)).messages.at(-1)!.text).toBe('All done.');
});

it('runs a routine that comes due during the stop once, after the restart', async () => {
  const job = steps();
  const routineNotifier = { destination: '@routine_test', send: vi.fn<RoutineNotifier['send']>().mockResolvedValue(undefined) };
  let runtime = await open({ ...job.options, routineNotifier });
  const { id } = await runtime.create();
  const busy = (await runtime.create()).id;
  await runtime.submit(busy, 'step-one', 'job');
  await eventually(() => expect(job.started).toEqual(['step-one']));
  await runtime.routines.create(id, { name: 'Report', prompt: 'Report now', schedule: onceIn(200) });
  const draining = runtime.drain(10_000);
  await new Promise(resolve => setTimeout(resolve, 600));
  expect((await runtime.get(id)).messages).toEqual([]);
  job.release('step-one');
  await draining;
  await runtime.close();
  // The routine tries again five seconds after it was refused.
  const clock = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + 10_000);
  runtime = await open({ ...job.options, routineNotifier, dataDir: roots[0] });
  await eventually(() => expect(routineNotifier.send).toHaveBeenCalled());
  expect((await runtime.get(id)).messages.map(message => message.text)).toEqual(['Report now', 'All done.']);
  expect(routineNotifier.send.mock.calls.map(([run]) => run.status)).toEqual(['completed']);
});
