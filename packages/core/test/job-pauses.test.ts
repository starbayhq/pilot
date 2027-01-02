import { expect, it } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { manualClock } from '../../../tests/manual-clock.ts';
import type { EndedJob } from '../src/background-jobs.ts';
import type { RuntimeOptions } from '../src/index.ts';
import { decide, runtimeFixture, settled } from './runtime-fixture.ts';

const { open } = runtimeFixture({ delegationEnabled: false });
const check = 'pnpm test', hour = 3_600_000;
const say = (text: string) => fauxAssistantMessage(text);
const run = (command: string) => fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' });

/** A project where `build` starts a background command that the reply waits for. Each command takes ten minutes and a quarter of a dollar. */
function project(...replies: ReturnType<typeof say>[]) {
  const clock = manualClock(), calls: string[] = [], awaited = new Set<string>();
  let reply = '', wake: (job: EndedJob) => Promise<boolean>;
  const extension = defineExtension({ name: 'pilot.bash', tools: [defineTool({
    name: 'bash', description: 'Run a command.', parameters: obj({ command: str() }), replay: 'unsafe',
    async execute({ command }) {
      calls.push(command);
      if (command === 'build') awaited.add(reply);
      await clock.advance(600_000);
      return { isError: command === check && !calls.includes('fix'), output: [{ type: 'text', text: 'Output.' }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: .25 } } };
    }
  })] });
  const app = { scope: 'local', projects: [{ id: 'app', directory: '/projects/app', scope: 'local-app' }] };
  const locations = {
    settings: () => ({ revision: 1, enabled: ['local'], defaultLocation: 'local', locations: [{ id: 'local', projects: ['app'] }] }),
    binding: (id: string) => id === 'local' ? app : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); },
    backgroundJobs: {
      watch(callback: typeof wake) { wake = callback; return () => {}; },
      awaited: async (_chat: string, id: string) => awaited.has(id)
    }
  };
  return { clock, calls,
    /** The next commands belong to this reply. */
    belongsTo(id: string) { reply = id; },
    /** Ends the background command of a reply. Resolves to false while the chat can’t go on with it. */
    async finish(chat: string, id: string) {
      const taken = await wake({ chat, reply: id, id: crypto.randomUUID(), scope: 'local-app', outcome: 'succeeded' });
      if (taken) awaited.delete(id);
      return taken;
    },
    options: { clock, extensions: [extension], agent: { model: 'faux/faux-1', instructions: '' },
      workspaceApproval: { scope: 'local', extensions: [extension.name], locations }, mockResponse: () => replies.shift() ?? say('Nothing more to do.')
    } as unknown as Partial<RuntimeOptions> };
}

it('lets a job wait for its own background command only, and keeps its time, its result and its place in the chat', async () => {
  const { clock, calls, options, belongsTo, finish } = project(run('build'), say('The first build runs.'),
    say('Nothing to wait for.'), run('build'), say('My build runs.'), run('fix'), run(check), say('Fixed.'), run('more'), say('Done.'), say('The first build is there.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ project: 'app', location: 'local', yolo: true });
  const first = await runtime.submit(id, 'Build it.', 'one');
  belongsTo(first.id);
  await settled(runtime, id);
  await runtime.configure(id, { yolo: false });
  const job = await runtime.submit(id, 'Fix it.', 'two', { job: { check, minutes: 60, trusted: true } });
  belongsTo(job.id);
  const waiting = await settled(runtime, id);
  expect(calls).toEqual(['build', 'build']);
  expect(waiting.job).toMatchObject({ result: 'waiting' });

  expect(await finish(id, first.id)).toBe(false);
  const routine = await runtime.routines.create(id, { name: 'Report', prompt: 'Report.', schedule: { kind: 'cron', timezone: 'UTC', expression: '0 0 1 1 *' } });
  await expect(runtime.routines.run(id, routine.id)).rejects.toMatchObject({ status: 409 });
  await clock.advance(5 * hour);
  expect(await finish(id, job.id)).toBe(true);
  const passed = await settled(runtime, id);
  expect(calls.slice(2)).toEqual(['fix', check]);
  expect(passed.job).toMatchObject({ result: 'passed', until: waiting.job!.until + 5 * hour });

  // Another command of the same reply ends late. The job is over, and so is its permission.
  expect(await finish(id, job.id)).toBe(true);
  await decide(runtime, id, false);
  expect((await settled(runtime, id)).job).toMatchObject({ result: 'passed' });
  expect(calls).toHaveLength(4);
  expect(await finish(id, first.id)).toBe(true);
  expect((await settled(runtime, id)).job).toBeUndefined();
});

it('does not go on with a job whose money is gone', async () => {
  const { calls, options, belongsTo, finish } = project(run('build'), say('I ran out of money.'));
  const runtime = await open(options);
  const { id } = await runtime.create({ project: 'app', location: 'local', yolo: true });
  const job = await runtime.submit(id, 'Fix it.', 'one', { job: { check, minutes: 60, dollars: .25 } });
  belongsTo(job.id);
  const { messages, job: ended } = await settled(runtime, id);
  expect(ended).toMatchObject({ result: 'open', overBudget: true });
  expect(await finish(id, job.id)).toBe(true);
  const state = await settled(runtime, id);
  expect(state.messages).toHaveLength(messages.length);
  expect(calls).toEqual(['build']);
});
