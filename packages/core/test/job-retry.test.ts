import { expect, it, vi } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { PilotRuntime } from '../src/index.ts';
import * as schedule from '../src/routine-schedule.ts';
import { waitForChat } from '../../../tests/faux.ts';
import { eventually, runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ routinesEnabled: false, delegationEnabled: false });
const check = 'pnpm test', minute = 60_000;
const say = (text: string) => fauxAssistantMessage(text);
const run = (command: string) => fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' });
const fail = (errorMessage: string) => fauxAssistantMessage([], { stopReason: 'error', errorMessage });
const limit = fail('429 subscription_sharing_usage_limit_exceeded: You have reached your usage limit.');

/** The model gives the next reply to each request, and the last one from then on. */
function project(...replies: ReturnType<typeof say>[]) {
  const calls: string[] = [], requests: Message[][] = [];
  const extension = defineExtension({ name: 'pilot.bash', tools: [defineTool({
    name: 'bash', description: 'Run a command.', parameters: obj({ command: str() }), replay: 'unsafe',
    async execute({ command }) {
      calls.push(command);
      return { isError: command === check && !calls.includes('fix'), output: [{ type: 'text', text: 'Output.' }] };
    }
  })] });
  const changes = async () => ({ files: [], omitted: false, undo: 'now' });
  const app = { scope: 'local', projects: [{ id: 'app', directory: '/projects/app', scope: 'local-app' }], changes, replies: { begin: async () => {}, end: async () => {}, changes,
    undo: async () => ({ omitted: false, restored: { count: 1, paths: ['a.ts'] }, kept: { count: 0, paths: [] } }) } };
  return { calls, requests, options: {
    extensions: [extension], agent: { model: 'faux/faux-1', instructions: '' }, workspaceApproval: { scope: 'local', extensions: [extension.name], locations: {
      settings: () => ({ revision: 1, enabled: ['local' as const], defaultLocation: 'local' as const, locations: [{ id: 'local' as const, projects: ['app'] }] }),
      binding: (id: string) => id === 'local' ? app : undefined,
      save: async () => { throw new Error('Unexpected settings write.'); }
    } },
    mockResponse: ({ messages }: { messages: readonly Message[] }) => replies[Math.min(requests.push([...messages]), replies.length) - 1]
  } };
}

/** Holds the waits between attempts until the test lets one pass. The shorter ones between requests pass at once. */
function longWaits() {
  const { wallClockTimer } = schedule, { now } = Date;
  const held = new Set<{ due: number; callback: () => void }>();
  let skipped = 0;
  const date = vi.spyOn(Date, 'now').mockImplementation(() => now() + skipped);
  const timers = vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, delayMs, options) => {
    if (options.background) return wallClockTimer(callback, delayMs, options);
    const wait = { due: Date.now() + delayMs, callback };
    const pass = () => { skipped += Math.max(0, wait.due - Date.now()); callback(); };
    if (delayMs < 50_000) return wallClockTimer(pass, 0, options);
    held.add(wait);
    return () => void held.delete(wait);
  });
  return {
    async pass() {
      const wait = await eventually(() => {
        expect(held.size).toBeGreaterThan(0);
        return [...held].sort((a, b) => a.due - b.due)[0];
      });
      held.delete(wait);
      skipped += Math.max(0, wait.due - Date.now());
      wait.callback();
    },
    [Symbol.dispose]() { timers.mockRestore(); date.mockRestore(); }
  };
}
const paused = (runtime: PilotRuntime, id: string, after = 0) => waitForChat(runtime, id, state => (state.job?.retryAt ?? 0) > after);
const ended = (runtime: PilotRuntime, id: string) => waitForChat(runtime, id, state => state.status !== 'running' && !state.job?.retryAt);
const lines = (state: { messages: { role: string; text: string }[] }) => state.messages.filter(m => m.role !== 'tool' && m.text).map(m => `${m.role}: ${m.text}`);
const hand = (runtime: PilotRuntime, id: string, minutes = 60) => runtime.submit(id, 'Fix the bug.', 'one', { job: { check, minutes } });

it('goes on with a job once its plan works again, within the time that was left', async () => {
  using waits = longWaits();
  const { calls, requests, options } = project(run('look'), limit, limit, limit, run('fix'), run(check), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  const start = Date.now();
  await hand(runtime, id);
  let state = await paused(runtime, id);
  expect(state).toMatchObject({ status: 'failed', failureReason: 'quota', resumableRunId: expect.any(String) });
  for (const wait of [1, 5, 15]) {
    expect(Math.round((state.job!.retryAt! - Date.now()) / minute)).toBe(wait);
    // Its failure is no result yet, so nobody hears about it.
    expect((await runtime.activity()).unread).toEqual([]);
    const { retryAt } = state.job!;
    await waits.pass();
    state = wait < 15 ? await paused(runtime, id, retryAt) : await ended(runtime, id);
  }
  expect(calls).toEqual(['look', 'fix', check]);
  expect(requests).toHaveLength(7);
  expect(state).toMatchObject({ status: 'idle', job: { result: 'passed' } });
  expect(lines(state)).toEqual(['user: Fix the bug.',
    'system: The provider’s usage limit was reached. Pilot tries again by itself.', 'assistant: Fixed.']);
  // The waits of 21 minutes do not count.
  expect(Math.round((state.job!.until - start) / minute)).toBe(81);
  const { unread } = await runtime.activity();
  expect(unread).toHaveLength(1);
  expect(unread[0].failures ?? []).toEqual([]);
});

it('tries a job again after a longer outage and after a connection that broke off in the middle of a reply', async () => {
  using waits = longWaits();
  const cut = fauxAssistantMessage('I will fix', { stopReason: 'error', errorMessage: 'terminated' });
  const outage = Array.from({ length: 8 }, () => fail('503 Service unavailable'));
  const { calls, requests, options } = project(...outage, run('look'), cut, run('fix'), fail('Request timed out.'), ...outage.slice(1), run(check), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await hand(runtime, id);
  for (let i = 0, last = 0; i < 3; i++) {
    const { job } = await paused(runtime, id, last);
    last = job!.retryAt!;
    // Each of these got something done, so the next wait is short again.
    expect(Math.round((last - Date.now()) / minute)).toBe(1);
    await waits.pass();
  }
  expect(await ended(runtime, id)).toMatchObject({ job: { result: 'passed' } });
  expect(calls).toEqual(['look', 'fix', check]);
  expect(JSON.stringify(requests.at(-1))).toContain('I will fix');
});

it('keeps waiting across a restart', async () => {
  using waits = longWaits();
  const { calls, options } = project(limit, run('fix'), run(check), say('Fixed.'));
  let runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await hand(runtime, id);
  const { job } = await paused(runtime, id);
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  expect((await runtime.get(id)).job).toEqual(job);
  await waits.pass();
  expect(await ended(runtime, id)).toMatchObject({ job: { result: 'passed' } });
  expect(calls).toEqual(['fix', check]);
});

it.each([
  { what: 'the owner stops it', act: (runtime: PilotRuntime, id: string) => runtime.stop(id) },
  { what: 'the owner archives the chat', act: (runtime: PilotRuntime, id: string) => runtime.configure(id, { archived: true }) },
  { what: 'the owner moves the chat', act: (runtime: PilotRuntime, id: string) => runtime.configure(id, { location: 'none', workspaceRevision: 0 }) },
  { what: 'the owner undoes its changes', act: (runtime: PilotRuntime, id: string) => runtime.undoReply(id, 0, 'now') },
  { what: 'the owner sends a message', act: async (runtime: PilotRuntime, id: string) => {
    await runtime.submit(id, 'Leave it.', 'two');
    await settled(runtime, id);
  } }
])('no longer tries a job again once $what', async ({ act }) => {
  using waits = longWaits();
  const { requests, options } = project(limit, say('All right.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await hand(runtime, id);
  await paused(runtime, id);
  await act(runtime, id);
  const before = requests.length;
  expect((await runtime.get(id)).job?.retryAt).toBeUndefined();
  await waits.pass();
  // Another chat can start only after the line that the attempt would have waited in.
  const other = await runtime.create();
  await runtime.submit(other.id, 'Hello', 'three');
  await settled(runtime, other.id);
  expect(requests).toHaveLength(before + 1);
});

it('lets the owner go on at once, and does not try again besides', async () => {
  using waits = longWaits();
  const { calls, options } = project(limit, run('fix'), run(check), say('Fixed.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await hand(runtime, id);
  await runtime.resume(id, (await paused(runtime, id)).resumableRunId!);
  const state = await ended(runtime, id);
  await waits.pass();
  expect(lines(state)).toEqual(['user: Fix the bug.', 'user: Try again', 'assistant: Fixed.']);
  expect(calls).toEqual(['fix', check]);
});

it('gives up after about a day, and then reports the failure', async () => {
  using waits = longWaits();
  const { requests, options } = project(limit);
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  const start = Date.now();
  await hand(runtime, id);
  for (let last = 0, i = 0; i < 48; i++) {
    last = (await paused(runtime, id, last)).job!.retryAt!;
    await waits.pass();
  }
  await eventually(() => expect(requests).toHaveLength(49));
  const state = await ended(runtime, id);
  expect(state).toMatchObject({ status: 'failed', failureReason: 'quota' });
  expect(Math.round((Date.now() - start) / (60 * minute))).toBe(23);
  const { messages } = await runtime.history(id, state.before!, { size: 200 });
  expect(lines({ messages: [...messages, ...state.messages] })).toEqual(['user: Fix the bug.',
    'system: The provider’s usage limit was reached. Pilot tries again by itself.']);
  expect((await runtime.activity()).unread).toMatchObject([{ failures: [expect.any(String)] }]);
});

it.each([
  { what: 'a failure that needs the owner', reply: fail('401 Invalid API key'), job: true },
  { what: 'an ordinary reply', reply: limit, job: false }
])('does not try again after $what', async ({ reply, job }) => {
  const { requests, options } = project(reply);
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Fix the bug.', 'one', job ? { job: { check, minutes: 60 } } : {});
  await settled(runtime, id);
  await eventually(async () => expect((await runtime.activity()).unread).toMatchObject([{ failures: [expect.any(String)] }]));
  expect((await runtime.get(id)).job?.retryAt).toBeUndefined();
  expect(requests).toHaveLength(1);
});
