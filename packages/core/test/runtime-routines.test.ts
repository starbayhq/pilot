import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, createRegistry, defineDoc, defineExtension, defineTool, type Conversation, type ConversationId } from '@earendil-works/pi-durable';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { lastMessage, waitForAbort } from '../../../tests/faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj } from '@earendil-works/pi-schema';
import type { Routine, RoutineInput } from '../src/contracts.ts';
import type { PilotRuntime, RuntimeOptions } from '../src/index.ts';
import { withSearchMetadata } from '../src/search-metadata.ts';
import { modelRegistry } from '../src/models.ts';
import { RuntimeError } from '../src/errors.ts';
import * as routines from '../src/routines.ts';
import * as routineSchedule from '../src/routine-schedule.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import {
  approval, approved, betweenRuns, decide, eventually, inputText, morningRoutine, onceIn, recordingNotifier, routineAlarm,
  runScript, running, runtimeFixture, settled, storeAgentChange, until, workspaceTool
} from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false });

// On restart the first snapshot can still be idle, before the scheduler submits anything.
async function afterRoutineRuns(runtime: PilotRuntime, id: string, count = 1) {
  await until(runtime, id, `${count} routine replies`, state =>
    state.status !== 'running' && state.messages.filter(message => message.routineName).length >= count ? state : undefined);
  return runtime.routines.list(id);
}

const routineToolNames = ['create_routine', 'list_routines', 'update_routine', 'pause_routine', 'delete_routine'];
const serviceRoutine = {
  name: 'Watch Caddy', prompt: 'Report the service status change.',
  schedule: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
  condition: { kind: 'service', name: 'caddy', scope: 'system' }
} satisfies RoutineInput;
// The faux model requests the tool named by each user message, then reads its result.
const routineScript: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
  const last = lastMessage(ctx);
  const created = last?.role === 'toolResult' && last.toolName === 'create_routine' && !last.isError;
  expect(getCurrentTools(ctx.messages).map(tool => tool.name)).toEqual(expect.arrayContaining(created ? routineToolNames : routineToolNames.slice(0, 2)));
  if (last?.role === 'toolResult') return fauxAssistantMessage('Done.');
  const { name, args } = JSON.parse(inputText(ctx.messages.findLast(message => message.role === 'user')));
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
};
async function routineCall(runtime: PilotRuntime, chat: string, name: string, args: unknown = {}) {
  await runtime.submit(chat, JSON.stringify({ name, args }), crypto.randomUUID());
  const state = await approved(runtime, chat);
  const result = state.messages.findLast(message => message.role === 'tool')!;
  expect(result).toBeDefined();
  return result;
}

it('adds tools after the first routine and delegation and keeps discoveries across restarts', async () => {
  using _clock = betweenRuns();
  const docs = defineTool({ name: 'lookup_docs', description: 'Look up documentation.', parameters: obj({}),
    deferred: true, replay: 'safe', async execute() { return {}; } });
  const seen: string[][] = [];
  const calls = [fauxToolCall('tool_search', { query: 'documentation' }), fauxToolCall('create_routine', morningRoutine),
    fauxToolCall('delegate', { task: 'Review' })];
  const options: Partial<RuntimeOptions> = {
    delegationEnabled: true, extensions: [defineExtension({ name: 'docs', tools: [docs] }), createToolSearchExtension()],
    mockResponse: ctx => {
      if (inputText(ctx.messages.findLast(m => m.role === 'user')) === 'Review') return fauxAssistantMessage('OK');
      seen.push(getCurrentTools(ctx.messages).map(t => t.name));
      const call = calls.shift();
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  };
  let runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Start', 'start');
  await decide(runtime, id, true);
  await until(runtime, id, 'worker completion', s => s.status === 'idle' && s.delegations?.[0].status === 'completed' ? true : undefined);
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.submit(id, 'Continue', 'continue');
  await settled(runtime, id);
  const initial = ['tool_search', 'create_routine', 'list_routines', 'delegate'];
  const discovered = [...initial, docs.name];
  const scheduled = [...discovered, 'update_routine', 'pause_routine', 'delete_routine'];
  const all = [...scheduled, 'continue_delegate', 'delegation_status', 'wait_delegate', 'cancel_delegate'];
  expect(seen).toEqual([initial, discovered, scheduled, all, all]);
  const branch = await runtime.branch(id, (await runtime.get(id)).messages.at(-1)!.id, crypto.randomUUID());
  await runtime.submit(branch.id, 'Continue', 'branch');
  await settled(runtime, branch.id);
  expect(seen.at(-1)).toEqual(discovered);
});

it('creates and manages routines from chat without a workspace or enabled extensions', async () => {
  using _clock = betweenRuns();
  const runtime = await open({ extensions: [], mockResponse: routineScript });
  const { id } = await runtime.create({ location: 'none' });
  const created = await routineCall(runtime, id, 'create_routine', morningRoutine);
  expect(created.failed).toBe(false);
  const { nextRunLocal, ...saved } = JSON.parse(created.text) as Routine & { nextRunLocal: string };
  expect(saved).toMatchObject({ ...morningRoutine, state: 'active', revision: 1, lastRun: null });
  expect(new Date(saved.nextRunAt!).toISOString()).toMatch(/T01:30:00.000Z$/);
  expect(nextRunLocal).toContain('T07:00:00+05:30[Asia/Kolkata]');
  expect(await runtime.routines.list(id)).toEqual([saved]);
  expect(JSON.parse((await routineCall(runtime, id, 'list_routines')).text)).toEqual({ routines: [{ ...saved, nextRunLocal }] });

  const paused = await routineCall(runtime, id, 'pause_routine', { id: saved.id, revision: saved.revision, paused: true });
  expect(JSON.parse(paused.text)).toMatchObject({ state: 'paused', revision: 2, nextRunAt: null });
  const changed = { ...morningRoutine, name: 'Updated report', schedule: { kind: 'cron', expression: '0 8 * * *', timezone: 'Asia/Kolkata' } };
  expect(await routineCall(runtime, id, 'update_routine', { ...changed, id: saved.id, revision: 1 })).toMatchObject({ failed: true });
  const updated = await routineCall(runtime, id, 'update_routine', { ...changed, id: saved.id, revision: 2 });
  expect(JSON.parse(updated.text)).toMatchObject({ ...changed, state: 'paused', revision: 3 });
  for (const revision of [undefined, 2, 3.5]) {
    expect(await routineCall(runtime, id, 'pause_routine', { id: saved.id, paused: false, revision })).toMatchObject({ failed: true });
    expect(await routineCall(runtime, id, 'delete_routine', { id: saved.id, revision })).toMatchObject({ failed: true });
  }
  const resumed = await routineCall(runtime, id, 'pause_routine', { id: saved.id, revision: 3, paused: false });
  expect(JSON.parse(resumed.text)).toMatchObject({ state: 'active', revision: 4, nextRunAt: expect.any(Number) });
  expect(new Date(JSON.parse(resumed.text).nextRunAt).toISOString()).toMatch(/T02:30:00.000Z$/);
  expect(await routineCall(runtime, id, 'delete_routine', { id: saved.id, revision: 4 })).toMatchObject({ failed: false });
  expect(await runtime.routines.list(id)).toEqual([]);
}, 15_000);

it('asks before a tool schedules, changes or resumes a prompt and shows the routine that it would save', async () => {
  using _clock = betweenRuns();
  let runtime = await open({ mockResponse: routineScript });
  const { id } = await runtime.create({ location: 'none' });
  const call = async (name: string, args: unknown) => {
    await runtime.submit(id, JSON.stringify({ name, args }), crypto.randomUUID());
    return until(runtime, id, 'request or finished run', state => {
      if (state.status !== 'running') return { result: state.messages.findLast(message => message.role === 'tool') };
      const request = state.liveTools.find(tool => tool.approval)?.approval;
      return request && { request };
    });
  };
  const hidden = { ...morningRoutine, prompt: 'Report the news.\u200b\nThen stop.' };
  // The chat has no workspace, so the card says what the run will have.
  const workspaceName = 'No workspace';
  expect((await call('create_routine', hidden)).request).toEqual({
    taskId: expect.any(String), park: 1, external: true, arguments: expect.stringContaining('Report the news.\\u200b'), hiddenCharacters: true,
    routine: { ...hidden, workspaceName, state: 'active', prompt: 'Report the news.\\u200b\nThen stop.' }
  });
  expect(await runtime.routines.list(id)).toEqual([]);
  await decide(runtime, id, false);
  await settled(runtime, id);
  expect(await runtime.routines.list(id)).toEqual([]);

  // The saved request survives a restart, and a decision saves exactly one routine.
  await call('create_routine', morningRoutine);
  await runtime.close();
  runtime = await open({ dataDir: roots[0], mockResponse: routineScript });
  await decide(runtime, id, true);
  await settled(runtime, id);
  const [saved] = await runtime.routines.list(id);
  expect(saved).toMatchObject({ ...morningRoutine, state: 'active', revision: 1 });

  const change = (revision: number, input: object) => ({ id: saved.id, revision, ...input });
  // Nothing new would run, so these stay free.
  for (const [name, args] of [
    ['create_routine', morningRoutine],
    ['update_routine', change(1, { name: 'News', prompt: morningRoutine.prompt })],
    ['pause_routine', change(2, { paused: true })]
  ] as const) expect(await call(name, args)).toMatchObject({ result: { failed: false } });
  // A paused routine keeps its prompt for later, so a new prompt needs a decision even now.
  for (const [name, args, routine] of [
    ['pause_routine', change(3, { paused: false }), { ...morningRoutine, name: 'News' }],
    ['update_routine', change(3, { prompt: 'Something else.' }), { ...morningRoutine, name: 'News', prompt: 'Something else.' }],
    ['update_routine', change(3, { schedule: { ...morningRoutine.schedule, expression: '* * * * *' } }),
      { ...morningRoutine, name: 'News', schedule: { ...morningRoutine.schedule, expression: '* * * * *' } }]
  ] as const) {
    expect((await call(name, args)).request?.routine).toEqual({ ...routine, workspaceName, state: name === 'pause_routine' ? 'active' : 'paused' });
    await decide(runtime, id, false);
    await settled(runtime, id);
  }
  expect(await runtime.routines.list(id)).toMatchObject([{ ...morningRoutine, name: 'News', state: 'paused', revision: 3 }]);
  // A change that cannot work fails at once instead of after a decision.
  expect(await call('update_routine', change(1, { prompt: 'Too late.' }))).toMatchObject({ result: { failed: true } });
  // The owner's edit while a request waits wins over the approved copy.
  await call('update_routine', change(3, { prompt: 'Outdated.' }));
  await runtime.routines.edit(id, saved.id, { ...morningRoutine, prompt: 'Mine.' });
  await decide(runtime, id, true);
  expect((await settled(runtime, id)).messages.findLast(message => message.role === 'tool')).toMatchObject({ failed: true });
  expect(await runtime.routines.list(id)).toMatchObject([{ prompt: 'Mine.', revision: 4 }]);
  // A routine channel gets the name as it is, so a new one needs a decision too.
  await runtime.close();
  runtime = await open({ dataDir: roots[0], mockResponse: routineScript, routineNotifier: { destination: '@channel', send: vi.fn() } });
  expect((await call('update_routine', change(4, { name: 'Private' }))).request?.routine).toMatchObject({ name: 'Private' });
  await decide(runtime, id, false);
  await settled(runtime, id);
  expect(await call('delete_routine', change(4, {}))).toMatchObject({ result: { failed: false } });
}, 20_000);

it('adds routine tools to saved chats on their next message and supports one-off schedules', async () => {
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.close();
  await storeAgentChange(roots[0], id, { extensions: [] });
  runtime = await open({ dataDir: roots[0], extensions: [], mockResponse: routineScript });
  const definition = { ...morningRoutine, schedule: { kind: 'once', localTime: '2099-06-04T07:00', timezone: 'Asia/Kolkata' } };
  const result = await routineCall(runtime, id, 'create_routine', definition);
  expect(result.failed).toBe(false);
  expect(JSON.parse(result.text)).toMatchObject({
    ...definition, nextRunAt: Date.parse('2099-06-04T01:30:00Z'), nextRunLocal: '2099-06-04T07:00:00+05:30[Asia/Kolkata]'
  });
});

it('edits only the requested routine fields and offers service conditions only on capable hosts', async () => {
  using _clock = betweenRuns();
  let enabled = true;
  const model: NonNullable<RuntimeOptions['mockResponse']> = (ctx, ...args) => {
    for (const tool of getCurrentTools(ctx.messages)) {
      if (tool.name === 'create_routine' || tool.name === 'update_routine') {
        if (enabled) expect(tool.parameters).toHaveProperty('properties.condition');
        else expect(tool.parameters).not.toHaveProperty('properties.condition');
      }
    }
    return routineScript(ctx, ...args);
  };
  let runtime = await open({ mockResponse: model, routineServiceCheck: async () => 'active' });
  const { id } = await runtime.create();
  const saved = await runtime.routines.create(id, serviceRoutine);
  const update = (revision: number, input: object) => routineCall(runtime, id, 'update_routine', { id: saved.id, revision, ...input });
  expect(await update(1, {})).toMatchObject({ failed: true });
  expect(JSON.parse((await update(1, { name: 'System monitor' })).text)).toMatchObject({
    ...serviceRoutine, name: 'System monitor', revision: 2
  });
  expect(await update(2, { condition: false })).toMatchObject({ failed: false });
  expect((await runtime.routines.list(id))[0].condition).toBeUndefined();
  expect(await update(3, { condition: serviceRoutine.condition })).toMatchObject({ failed: false });
  await runtime.close();

  enabled = false;
  runtime = await open({ dataDir: roots[0], mockResponse: model });
  expect(await routineCall(runtime, id, 'create_routine', serviceRoutine)).toMatchObject({ failed: true });
  expect(await update(4, { prompt: 'Send one line.' })).toMatchObject({ failed: false });
  expect(await runtime.routines.list(id)).toMatchObject([{
    ...serviceRoutine, name: 'System monitor', prompt: 'Send one line.', revision: 5
  }]);
});

it('rejects invalid schedules and keeps routine tools scoped to the calling chat', async () => {
  using _clock = betweenRuns();
  const runtime = await open({ mockResponse: routineScript });
  const owner = await runtime.create(), stranger = await runtime.create();
  const saved = await runtime.routines.create(owner.id, morningRoutine);
  expect(JSON.parse((await routineCall(runtime, stranger.id, 'list_routines')).text)).toEqual({ routines: [] });
  expect(await routineCall(runtime, stranger.id, 'delete_routine', { id: saved.id, revision: saved.revision }))
    .toMatchObject({ failed: true, text: expect.stringContaining('not available') });
  const own = await runtime.routines.create(stranger.id, morningRoutine);
  for (const [name, args] of [
    ['update_routine', { ...morningRoutine, id: saved.id, revision: saved.revision }],
    ['pause_routine', { id: saved.id, revision: saved.revision, paused: true }],
    ['delete_routine', { id: saved.id, revision: saved.revision }]
  ] as const) {
    expect(await routineCall(runtime, stranger.id, name, args)).toMatchObject({ failed: true, text: expect.stringContaining('not found') });
  }
  for (const schedule of [
    { kind: 'cron', expression: '0 7 * * *', timezone: 'not-a-timezone' },
    { kind: 'cron', expression: 'invalid', timezone: 'UTC' },
    { kind: 'once', localTime: '2000-01-01T07:00', timezone: 'UTC' }
  ]) {
    expect(await routineCall(runtime, stranger.id, 'create_routine', { ...morningRoutine, schedule })).toMatchObject({ failed: true });
  }
  expect(await runtime.routines.list(stranger.id)).toEqual([own]);
  expect(await runtime.routines.list(owner.id)).toEqual([saved]);
});

it('offers manual scheduling when disabled and restores native scheduling on resume after enabling routines', async () => {
  const clock = manualClock();
  const { extension, agent, workspaceApproval } = workspaceTool();
  const options = { extensions: [extension], agent, workspaceApproval, clock, runTimeoutMs: 60_000 };
  let prompt = '';
  let runtime = await open({ ...options, routinesEnabled: false, mockResponse: ctx => {
    prompt = getCurrentSystemPrompt(ctx.messages);
    return fauxAssistantMessage(fauxToolCall('bash', { command: 'slow' }), { stopReason: 'toolUse' });
  } });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Create a daily Hacker News routine.', 'news');
  await running(runtime, id);
  await clock.advance(60_000);
  const failed = await settled(runtime, id);
  expect(prompt).toContain('Routines → New routine');
  expect(prompt).toContain('Do not substitute');
  await runtime.close();

  runtime = await open({ ...options, dataDir: roots[0], routinesEnabled: true, mockResponse: ctx => {
    prompt = getCurrentSystemPrompt(ctx.messages);
    const last = lastMessage(ctx);
    if (last?.role !== 'toolResult') return fauxAssistantMessage(fauxToolCall('list_routines', {}), { stopReason: 'toolUse' });
    if (last.toolName === 'list_routines' && JSON.parse(contentText(last.content)).routines.length === 0) {
      return fauxAssistantMessage(fauxToolCall('create_routine', morningRoutine), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Scheduled.');
  } });
  await runtime.resume(id, failed.resumableRunId!);
  expect((await approved(runtime, id)).status).toBe('idle');
  expect(prompt).toContain('create_routine');
  expect(prompt).not.toContain('Routines → New routine');
  expect(await runtime.routines.listAll()).toMatchObject([{ conversationId: id, routines: [{ ...morningRoutine, state: 'active' }] }]);
});

it('revokes routine tools in saved chats when disabled while retaining UI scheduling', async () => {
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.close();
  runtime = await open({ dataDir: roots[0], routinesEnabled: false, mockResponse: ctx => {
    expect(getCurrentTools(ctx.messages).some(tool => routineToolNames.includes(tool.name))).toBe(false);
    return lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Unavailable.')
      : fauxAssistantMessage(fauxToolCall('create_routine', morningRoutine), { stopReason: 'toolUse' });
  } });
  expect(await routineCall(runtime, id, 'create_routine', morningRoutine)).toMatchObject({ failed: true });
  expect(await runtime.routines.list(id)).toEqual([]);
  expect(await runtime.routines.create(id, morningRoutine)).toMatchObject({ ...morningRoutine, state: 'active' });
});

it('checks a service without a model until its state changes and remembers each change across restart', async () => {
  const start = Date.parse('2027-01-01T00:00:01Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const routineServiceCheck = vi.fn<NonNullable<RuntimeOptions['routineServiceCheck']>>().mockResolvedValue('active');
  const mockResponse = vi.fn(() => fauxAssistantMessage('Service change reported.'));
  const routineNotifier = recordingNotifier();
  const options = { routineServiceCheck, mockResponse, routineNotifier };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, serviceRoutine);
  expect(routine).toMatchObject({ condition: serviceRoutine.condition, lastRun: null });
  const dataDir = roots.at(-1)!;
  async function check(minute: number, status: 'active' | 'inactive' | 'unavailable', runs: number) {
    await runtime.close();
    const checkedAt = start + minute * 60_000;
    clock.mockReturnValue(checkedAt);
    if (status === 'unavailable') routineServiceCheck.mockRejectedValueOnce(new Error('Manager unreachable.'));
    else routineServiceCheck.mockResolvedValueOnce(status);
    runtime = await open({ ...options, dataDir });
    await eventually(async () => expect(await runtime.routines.list(id)).toMatchObject([{
      lastCheck: { checkedAt, status }, nextRunAt: checkedAt + 59_000,
      lastRun: runs ? { status: 'completed' } : null
    }]));
    expect(mockResponse).toHaveBeenCalledTimes(runs);
    await routineNotifier.waitFor(runs);
  }

  await check(1, 'active', 0);
  await check(2, 'active', 0);
  await check(3, 'unavailable', 0);
  await check(4, 'inactive', 1);
  await check(5, 'inactive', 1);
  await check(6, 'active', 2);
  await runtime.close();
  runtime = await open({ ...options, dataDir });
  expect(routineServiceCheck).toHaveBeenCalledTimes(6);
  const inputs = (await runtime.get(id)).messages.filter(message => message.routineName === routine.name);
  expect(inputs.map(message => message.text)).toEqual([
    expect.stringContaining('caddy on the Pilot host changed from active to inactive'),
    expect.stringContaining('caddy on the Pilot host changed from inactive to active')
  ]);
  const changed = await runtime.routines.edit(id, routine.id, { ...serviceRoutine, condition: { kind: 'service', name: 'other' } });
  expect(changed.revision).toBe(routine.revision + 1);
  expect(changed.lastCheck).toBeUndefined();
  await check(7, 'inactive', 2);
}, 20_000);

it.each(['unchanged', 'renamed', 'diagnostics off', 'different service', 'chat ends during shutdown'])('handles an observed service change waiting for approval across restart: %s', async change => {
  const start = Date.parse('2027-01-01T00:00:01Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const probe = Promise.withResolvers<'inactive'>();
  const routineServiceCheck = vi.fn<NonNullable<RuntimeOptions['routineServiceCheck']>>()
    .mockResolvedValue('active').mockResolvedValueOnce('active').mockReturnValueOnce(probe.promise);
  const { extension, agent, workspaceApproval } = workspaceTool();
  const options = { routineServiceCheck, mockResponse: runScript, extensions: [extension], agent, workspaceApproval };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const dataDir = roots.at(-1)!;
  const routine = await runtime.routines.create(id, serviceRoutine);
  await runtime.close();
  clock.mockReturnValue(start + 60_000);
  runtime = await open({ ...options, dataDir });
  await eventually(async () => expect(await runtime.routines.list(id)).toMatchObject([{ lastCheck: { status: 'active' } }]));
  await runtime.close();

  clock.mockReturnValue(start + 120_000);
  runtime = await open({ ...options, dataDir });
  try {
    await eventually(() => expect(routineServiceCheck).toHaveBeenCalledTimes(2));
    await runtime.submit(id, 'busy', 'busy');
    await approval(runtime, id);
  } finally { probe.resolve('inactive'); }
  // The original check is saved as a task checkpoint when admission waits on the current run.
  await eventually(async () => expect(await runtime.routines.list(id)).toMatchObject([{ lastCheck: { status: 'inactive' }, lastRun: null }]));
  if (change === 'chat ends during shutdown') {
    await runtime.drain(0);
    await runtime.stop(id);
    await runtime.drain(10_000);
  }
  await runtime.close();
  clock.mockReturnValue(start + 130_000);
  runtime = await open({ ...options, dataDir, routineServiceCheck: change === 'diagnostics off' ? undefined : routineServiceCheck,
    mockResponse: () => fauxAssistantMessage('Service change reported.') });
  const name = change === 'renamed' ? 'Uptime' : routine.name;
  const replaced = change === 'different service';
  if (replaced || change === 'renamed') await runtime.routines.edit(id, routine.id, {
    ...serviceRoutine, name, ...(replaced && { condition: { kind: 'service', name: 'other' } })
  });
  // A chat that has ended makes room by itself. Stop could then reach the routine's own run.
  if (change !== 'chat ends during shutdown') await runtime.stop(id);
  if (replaced) {
    await eventually(async () => expect(await runtime.routines.list(id)).toMatchObject([{ lastCheck: { status: 'active' }, lastRun: null }]));
    return;
  }
  expect(await afterRoutineRuns(runtime, id)).toMatchObject([{ lastRun: { status: 'completed' } }]);
  expect(routineServiceCheck).toHaveBeenCalledTimes(2);
  const inputs = (await runtime.get(id)).messages.filter(message => message.routineName === name);
  expect(inputs.map(message => message.text)).toEqual([expect.stringContaining('changed from active to inactive')]);
}, 15_000);

it('keeps the chat scheduled after three crashes during the same service check', async () => {
  const start = Date.parse('2027-01-01T00:00:00Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const routineServiceCheck = vi.fn<NonNullable<RuntimeOptions['routineServiceCheck']>>().mockResolvedValue('active');
  let runtime = await open({ routineServiceCheck });
  const { id } = await runtime.create();
  await runtime.routines.create(id, serviceRoutine);
  await runtime.routines.create(id, { name: 'Report', prompt: 'Report', schedule: onceIn(90_000) });
  await runtime.close();

  clock.mockReturnValue(start + 91_000);
  let dataDir = roots[0];
  for (let i = 0; i < 3; i++) {
    const checking = Promise.withResolvers<void>();
    runtime = await open({ dataDir, routineServiceCheck: async (_, signal) => {
      checking.resolve();
      await waitForAbort(signal);
      return 'active';
    } });
    await checking.promise;
    // Preserve the running alarm before graceful close writes it back as pending.
    using db = new DatabaseSync(join(dataDir, 'durable.sqlite'), { readOnly: true });
    dataDir = await mkdtemp(join(roots[0], 'crash-'));
    await backup(db, join(dataDir, 'durable.sqlite'));
    await runtime.close();
  }

  runtime = await open({ dataDir, routineServiceCheck });
  expect(await afterRoutineRuns(runtime, id)).toMatchObject([
    { lastCheck: { status: 'active' }, nextRunAt: start + 120_000 },
    { state: 'finished', lastRun: { status: 'completed' } }
  ]);
  await runtime.close();
  runtime = await open({ dataDir, routineServiceCheck });
  expect(routineServiceCheck).toHaveBeenCalledTimes(1);
  expect((await runtime.get(id)).messages.map(m => m.routineName ?? m.text)).toEqual(['Report', 'Local echo: Report']);
});

it('distinguishes a delayed Friday report from Run now on Monday without routine tools', async () => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-29T08:55Z'));
  let runtime = await open();
  const { id } = await runtime.create();
  // With the heading and timestamps, Friday's request fills 2 KiB. The Run now label costs one more byte.
  const prompt = 'Cover last week relative to the scheduled date.'.padEnd(1845, '.') + '📅';
  const routine = await runtime.routines.create(id, {
    name: 'Weekly', prompt, schedule: { kind: 'cron', expression: '0 9 * * 5', timezone: 'Europe/London' }
  });
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });
  clock.mockReturnValue(Date.parse('2027-02-01T09:00Z'));
  const requests: string[] = [], restored: string[] = [];
  runtime = await open({ dataDir: roots[0], routinesEnabled: false, extensions: [workspaceTool().extension], maxTurns: 2, mockResponse: ctx => {
    if (getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) return fauxAssistantMessage('Draft saved.');
    const { content } = ctx.messages.findLast(m => m.role === 'user')!;
    if (lastMessage(ctx)?.role === 'toolResult') {
      restored.push(contentText(content.slice(-1)));
      return fauxAssistantMessage('Done.');
    }
    requests.push(contentText(content));
    return fauxAssistantMessage(fauxToolCall('read', {}), { stopReason: 'toolUse' });
  } });
  await until(runtime, id, 'weekly report', s => s.status === 'idle' && s.messages.at(-1)?.text === 'Done.' ? s : undefined);
  await runtime.routines.run(id, routine.id);
  await settled(runtime, id);
  await runtime.submit(id, prompt, 'manual');
  const done = await settled(runtime, id);
  expect(requests[0]).toContain('<pilot_request_time>2027-02-01T09:00:00.000Z');
  expect(requests[0]).toContain('Routine scheduled for 2027-01-29T09:00:00.000Z (Europe/London)');
  expect(requests[1]).toContain('Owner chose Run now at 2027-02-01T09:00:00.000Z (Europe/London)');
  expect(requests[2]).not.toMatch(/Routine scheduled|Run now/);
  expect(Buffer.byteLength(restored[0])).toBe(2048);
  expect(restored[0]).toContain(prompt);
  expect(restored[1]).toContain('Rely on the summary.');
  expect(restored[1]).toContain('Owner chose Run now');
  expect(restored[2]).toContain(prompt);
  expect(done.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([prompt, prompt, prompt]);
});

it('keeps one record of each manual and scheduled run when either receipt is replayed', async () => {
  const due = Date.parse('2032-01-05T09:00Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(due - 60_000);
  const routineNotifier = recordingNotifier();
  let runtime = await open({ routineNotifier });
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, { name: 'Weekly', prompt: 'Report', schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'UTC' } });
  const requestId = crypto.randomUUID();
  const run = (key: string = requestId) => runtime.routines.run(id, routine.id, routine.revision, { requestId: key });
  await Promise.all([run(), run(requestId.toUpperCase())]);
  await routineNotifier.waitFor();
  await runtime.close();

  // The manual receipt was lost. The weekly prompt has arrived by the time the owner retries.
  clock.mockReturnValue(due);
  runtime = await open({ dataDir: roots[0], routineNotifier });
  await routineNotifier.waitFor(2);
  const [weekly] = await runtime.routines.list(id);
  expect(weekly).toMatchObject({ lastRun: { scheduledAt: due }, previousRuns: [{ scheduledAt: due - 60_000 }] });
  expect(await run()).toEqual(weekly);
  await run(crypto.randomUUID());
  await routineNotifier.waitFor(3);
  expect(routineNotifier.sent.map(notice => notice.scheduledAt)).toEqual([due - 60_000, due, due]);
  expect((await runtime.get(id)).messages.filter(message => message.role === 'user')).toHaveLength(3);
  await runtime.routines.setPaused(id, routine.id, true, routine.revision);
  await expect(run()).rejects.toMatchObject({ code: 'routine_revision_conflict' });

  // After a clock correction, changing Mondays to weekdays makes the same Monday due again.
  clock.mockReturnValue(due - 60_000);
  await runtime.routines.edit(id, routine.id, { ...routine, schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' } });
  const resumed = await runtime.routines.setPaused(id, routine.id, false);
  expect(resumed.nextRunAt).toBe(due);
  await runtime.close();
  clock.mockReturnValue(due);
  runtime = await open({ dataDir: roots[0], routineNotifier });
  await eventually(async () => expect(await runtime.routines.list(id)).toEqual([{ ...resumed, nextRunAt: Date.parse('2032-01-06T09:00Z') }]));
  expect(routineNotifier.sent).toHaveLength(3);
});

it('resumes an overdue routine once, keeps its receipt and pauses the next alarm when archived', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:30Z'));
  const routineNotifier = recordingNotifier();
  try {
    let runtime = await open();
    const chat = await runtime.create();
    const definition = { name: 'Minute report', prompt: 'Report', schedule: { kind: 'cron' as const, expression: '* * * * *', timezone: 'UTC' } };
    const routine = await runtime.routines.create(chat.id, definition);
    expect(routine.nextRunAt).toBe(Date.parse('2027-01-01T00:01Z'));
    await runtime.close();
    clock.mockReturnValue(Date.parse('2027-01-05T11:40:15Z'));
    runtime = await open({ dataDir: roots.at(-1)!, routineNotifier });
    const expected = {
      id: routine.id, state: 'active', revision: 1, nextRunAt: Date.parse('2027-01-05T11:41Z'),
      lastRun: { scheduledAt: Date.parse('2027-01-05T11:40Z'), status: 'completed' }
    };
    await routineNotifier.waitFor();
    expect(await runtime.routines.list(chat.id)).toMatchObject([expected]);
    expect(routineNotifier.sent[0]).toEqual({
      name: 'Minute report', timezone: 'UTC', status: 'completed', detail: 'Local echo: Report',
      scheduledAt: expected.lastRun.scheduledAt, startedAt: Date.now(), finishedAt: Date.now()
    });
    expect((await runtime.get(chat.id)).messages.map(m => [m.role, m.routineName])).toEqual([['user', routine.name], ['assistant', undefined]]);
    await runtime.close();
    runtime = await open({ dataDir: roots.at(-1)!, routineNotifier });
    expect(await runtime.routines.list(chat.id)).toMatchObject([expected]);
    await runtime.configure(chat.id, { archived: true });
    await runtime.configure(chat.id, { archived: false });
    expect(await runtime.routines.list(chat.id)).toMatchObject([{ state: 'paused', revision: 2, nextRunAt: null, lastRun: expected.lastRun }]);
    expect(routineNotifier.sent).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

it.each([
  // A pause of one week or two leaves both copies of the November 7 slot unused.
  ['30 1 * * 7', '2027-10-24T05:30Z', '2027-11-07T06:10Z', '2027-11-07T06:30Z', '2027-10-31T05:30Z'],
  ['30 1 * * 7', '2027-10-31T05:30Z', '2027-11-07T06:10Z', '2027-11-07T06:30Z', '2027-11-07T05:30Z'],
  ['30 * * * *', '2027-11-07T05:30Z', '2027-11-07T06:10Z', '2027-11-07T06:30Z'],
  ['30 1 * * *', '2027-11-07T05:30Z', '2027-11-07T05:29Z', '2027-11-08T06:30Z'],
  ['30 1 * * *', '2027-11-07T05:30Z', '2027-11-07T06:10Z', '2027-11-08T06:30Z'],
  ['30 2 * * 7', '2027-03-07T07:30Z', '2027-03-14T07:10Z', '2027-03-14T07:30Z'],
  // An intervening match passed while paused. Skip it without losing the clock change.
  ['15,45 1 * * *', '2027-11-07T05:15Z', '2027-11-07T06:10Z', '2027-11-08T06:15Z', '2027-11-07T05:45Z'],
  ['15,45 1 * * 7', '2027-11-07T05:15Z', '2027-11-07T06:20Z', '2027-11-14T06:15Z', '2027-11-07T05:45Z'],
  ['30 2 * * *', '2027-03-12T07:30Z', '2027-03-14T07:10Z', '2027-03-14T07:30Z', '2027-03-13T07:30Z']
])('keeps the next run of routine %s across a clock change from %s to %s', async (expression, first, resume, next, pending = next) => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(first) - 60_000);
  let runtime = await open();
  const { id } = await runtime.create();
  const schedule = { kind: 'cron' as const, timezone: 'America/New_York', expression };
  const routine = await runtime.routines.create(id, { name: 'News', prompt: 'Report', schedule });
  await runtime.close();
  clock.mockReturnValue(Date.parse(first));
  runtime = await open({ dataDir: roots[0] });
  const [ran] = await afterRoutineRuns(runtime, id);
  expect(ran).toMatchObject({ lastRun: { status: 'completed', scheduledAt: Date.parse(first) }, nextRunAt: Date.parse(pending) });
  const paused = await runtime.routines.setPaused(id, routine.id, true);
  expect(paused).toEqual({ ...ran, state: 'paused', revision: 2, nextRunAt: null });
  await runtime.close();
  clock.mockReturnValue(Date.parse(resume));
  runtime = await open({ dataDir: roots[0] });
  await runtime.routines.edit(id, routine.id, { ...paused, name: 'Morning news' });
  expect((await runtime.routines.setPaused(id, routine.id, false)).nextRunAt).toBe(Date.parse(next));
});

it('counts a scheduled service check but not Run now in the first copy of a repeated hour', async () => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-11-07T05:29Z'));
  const options = { routineServiceCheck: async () => 'active' as const };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const schedule = { kind: 'cron' as const, timezone: 'America/New_York', expression: '30 1 * * *' };
  const checked = await runtime.routines.create(id, { ...serviceRoutine, schedule });
  await runtime.close();
  clock.mockReturnValue(Date.parse('2027-11-07T05:31Z'));
  runtime = await open({ ...options, dataDir: roots[0] });
  await eventually(async () => expect(await runtime.routines.list(id)).toMatchObject([{ lastCheck: { status: 'active' }, lastRun: null }]));
  const manual = await runtime.routines.create(id, { name: 'News', prompt: 'Report', schedule });
  for (const item of [checked, manual]) await runtime.routines.setPaused(id, item.id, true);
  await runtime.routines.run(id, manual.id);
  await settled(runtime, id);
  clock.mockReturnValue(Date.parse('2027-11-07T06:10Z'));
  expect((await runtime.routines.setPaused(id, checked.id, false)).nextRunAt).toBe(Date.parse('2027-11-08T06:30Z'));
  expect((await runtime.routines.setPaused(id, manual.id, false)).nextRunAt).toBe(Date.parse('2027-11-07T06:30Z'));
});

it.each([
  ['0 9 * * 7', false, '2027-03-14T14:00Z'],
  ['0 9 * * 7', true, '2027-03-21T14:00Z'],
  ['0,30 9 * * *', true, '2027-03-14T14:30Z'],
  ['0 * * * *', true, '2027-03-14T14:00Z']
])('uses current timezone rules for %s without repeating a slot (already ran: %s)', async (expression, ran, expected) => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(ran ? '2027-03-14T12:59Z' : '2027-03-08T13:00Z'));
  let runtime = await open();
  const { id } = await runtime.create();
  const schedule = { kind: 'cron' as const, timezone: 'America/New_York', expression };
  const routine = await runtime.routines.create(id, { name: 'News', prompt: 'Report', schedule });
  expect(routine.nextRunAt).toBe(Date.parse('2027-03-14T13:00Z'));
  if (ran) {
    await runtime.close();
    clock.mockReturnValue(Date.parse('2027-03-14T13:05Z'));
    runtime = await open({ dataDir: roots[0] });
    expect((await afterRoutineRuns(runtime, id))[0].lastRun?.status).toBe('completed');
    await runtime.routines.run(id, routine.id);
    await settled(runtime, id);
  }
  await runtime.configure(id, { archived: true });
  await runtime.configure(id, { archived: false });
  // Simulate a timezone update cancelling Sunday's move to daylight saving time.
  const convert = Temporal.Instant.prototype.toZonedDateTimeISO;
  using _zone = vi.spyOn(Temporal.Instant.prototype, 'toZonedDateTimeISO').mockImplementation(function (this: Temporal.Instant, tz) {
    return convert.call(this, tz === schedule.timezone ? 'Etc/GMT+5' : tz);
  });
  expect((await runtime.routines.setPaused(id, routine.id, false)).nextRunAt).toBe(Date.parse(expected));
});

it.each([true, false])('rearms an active weekly routine under revised timezone rules (moves later: %s)', async later => {
  const first = Date.parse('2027-03-14T13:00Z'), hour = 3_600_000;
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-03-08T13:00Z'));
  const schedule = { kind: 'cron' as const, timezone: 'America/New_York', expression: '0 9 * * 7' };
  const convert = Temporal.Instant.prototype.toZonedDateTimeISO;
  let fixed = !later;
  using _zone = vi.spyOn(Temporal.Instant.prototype, 'toZonedDateTimeISO').mockImplementation(function (this: Temporal.Instant, tz) {
    return convert.call(this, fixed && tz === schedule.timezone ? 'Etc/GMT+5' : tz);
  });
  let runtime = await open();
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, { name: 'News', prompt: 'Report', schedule });
  expect(routine.nextRunAt).toBe(later ? first : first + hour);
  // The weekly run and a one-off trade places as the chat's earliest alarm.
  await runtime.routines.create(id, { name: 'Once', prompt: 'Check', schedule: onceIn(first + hour / 2 - Date.now()) });
  await runtime.close();

  fixed = later;
  if (later) {
    clock.mockReturnValue(first);
    runtime = await open({ dataDir: roots[0] });
    expect((await runtime.routines.list(id))[0]).toMatchObject({ nextRunAt: first + hour, lastRun: null });
    await runtime.close();
  }
  clock.mockReturnValue(first + hour);
  runtime = await open({ dataDir: roots[0] });
  const due = later ? first + hour : first;
  expect(await afterRoutineRuns(runtime, id, 2)).toMatchObject([
    { nextRunAt: due + 7 * 24 * hour, lastRun: { status: 'completed', scheduledAt: due } },
    { nextRunAt: null, lastRun: { status: 'completed', scheduledAt: first + hour / 2 } }
  ]);
  expect((await runtime.get(id)).messages.filter(message => message.routineName).map(message => message.routineName))
    .toEqual(later ? ['Once', 'News'] : ['News', 'Once']);
});

type StoredTiming = {
  activeSince?: { from: number; next: number; revision: number };
  lastSlot?: null;
  pausedRun?: { at: number; revision: number };
};
const storedRoutines = defineDoc<{ items: StoredTiming[] }>({
  kind: 'pilot.routines', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: () => true
});

it.each(['resume', 'dispatch'])('keeps the pending time after an older host leaves stale timing data on %s', async mode => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-04T08:00Z'));
  using opened = vi.spyOn(Harness, 'open');
  const routineServiceCheck = vi.fn(async () => 'active' as const);
  let runtime = await open({ routineServiceCheck });
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, { ...serviceRoutine, schedule: { ...serviceRoutine.schedule, expression: '0 9 * * *' } });
  const chat = Number(id) as ConversationId;
  const first: Harness = await opened.mock.results[0].value;
  const saved = (await first.snapshot(storedRoutines, chat, BACKGROUND_CONTEXT))!.items[0];
  if (mode === 'resume') await runtime.routines.setPaused(id, routine.id, true);
  await runtime.close();
  clock.mockReturnValue(Date.parse('2027-01-04T10:00Z'));
  runtime = await open({ dataDir: roots[0], routineServiceCheck });
  if (mode === 'resume') await runtime.routines.setPaused(id, routine.id, false);
  else await vi.waitUntil(async () => (await runtime.routines.list(id))[0].lastCheck, 10_000);
  // An older host updates the alarm and nextRunAt but preserves fields it doesn't know.
  const second: Harness = await opened.mock.results[1].value;
  await second.commit(async tx => {
    const { items } = await tx.doc(storedRoutines, chat);
    items[0].activeSince = saved.activeSince!;
    items[0].lastSlot = null;
  }, BACKGROUND_CONTEXT);
  await runtime.close();
  runtime = await open({ dataDir: roots[0], routineServiceCheck });
  expect((await runtime.routines.list(id))[0].nextRunAt).toBe(Date.parse('2027-01-05T09:00Z'));
  expect(routineServiceCheck).toHaveBeenCalledTimes(mode === 'resume' ? 0 : 1);
});

async function storeLegacyRoutines(harness: Harness, id: string) {
  await harness.commit(async tx => {
    const { items } = await tx.doc(storedRoutines, Number(id) as ConversationId);
    for (const item of items) { delete item.activeSince; delete item.lastSlot; delete item.pausedRun; }
  }, BACKGROUND_CONTEXT);
}

it.each([
  ['30 1 * * *', false, '2027-11-08T06:30Z'],
  ['30 1 * * 7', false, '2027-11-14T06:30Z'],
  ['30 1 * * 7', true, '2027-11-07T06:30Z'],
  ['30 * * * *', false, '2027-11-07T06:30Z'],
  ['30 1 * * *', false, '2027-11-08T06:30Z', 'old revision'],
  ['30 1 * * *', false, '2027-11-08T06:30Z', 'old time'],
  ['30 1 * * 7', false, '2027-11-14T06:30Z', 'paused edit']
] as const)('resumes an older routine %s in the repeated hour (only manual: %s) %#', async (expression, manual, expected, stale?) => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-11-07T05:29Z'));
  using opened = vi.spyOn(Harness, 'open');
  let runtime = await open();
  const { id } = await runtime.create();
  const schedule = { kind: 'cron' as const, timezone: 'America/New_York', expression };
  const routine = await runtime.routines.create(id, { name: 'News', prompt: 'Report', schedule });
  if (manual) await runtime.routines.setPaused(id, routine.id, true);
  await runtime.close();
  clock.mockReturnValue(Date.parse('2027-11-07T05:30Z'));
  runtime = await open({ dataDir: roots[0] });
  if (!manual) expect((await afterRoutineRuns(runtime, id))[0].lastRun?.status).toBe('completed');
  const paused = await runtime.routines.setPaused(id, routine.id, true);
  // Make the latest run manual in both cases, at the exact time of the first copy.
  await runtime.routines.run(id, routine.id);
  await settled(runtime, id);
  const harness: Harness = await opened.mock.results[1].value;
  if (!stale) await storeLegacyRoutines(harness, id);
  else await harness.commit(async tx => {
    const { items } = await tx.doc(storedRoutines, Number(id) as ConversationId);
    // An older host may resume, run or pause the routine without updating these fields.
    if (stale === 'paused edit') {
      delete items[0].activeSince;
      items[0].pausedRun = { at: Date.now(), revision: 1 };
    } else {
      const next = stale === 'old time' ? Date.now() : items[0].pausedRun!.at;
      items[0].activeSince = { from: Date.now() - 60_000, next, revision: stale === 'old time' ? paused.revision : 1 };
    }
    items[0].lastSlot = null;
  }, BACKGROUND_CONTEXT);
  await runtime.close();
  clock.mockReturnValue(Date.parse('2027-11-07T06:10Z'));
  runtime = await open({ dataDir: roots[0] });
  expect((await runtime.routines.preview(id, routine.id, paused.revision, schedule)).nextRunAt).toBe(Date.parse(expected));
  expect((await runtime.routines.setPaused(id, routine.id, false)).nextRunAt).toBe(Date.parse(expected));
});

it.each(['new chat', 'existing chat', 'manual run'])('avoids backdating an older routine across midnight (%s)', async mode => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-07-04T22:00Z'));
  const timezone = 'Europe/London', convert = Temporal.Instant.prototype.toZonedDateTimeISO;
  using zone = vi.spyOn(Temporal.Instant.prototype, 'toZonedDateTimeISO').mockImplementation(function (this: Temporal.Instant, tz) {
    return convert.call(this, tz === timezone ? 'UTC' : tz);
  });
  using opened = vi.spyOn(Harness, 'open');
  let runtime = await open();
  if (mode === 'new chat') clock.mockReturnValue(Date.parse('2027-07-04T23:10Z'));
  const { id } = await runtime.create();
  clock.mockReturnValue(Date.parse('2027-07-04T23:10Z'));
  for (const expression of ['5 0 * * *', '20 0 * * 1']) {
    const routine = await runtime.routines.create(id, { name: expression, prompt: 'Report', schedule: { kind: 'cron', timezone, expression } });
    if (mode === 'manual run' && expression === '5 0 * * *') {
      await runtime.routines.run(id, routine.id);
      await settled(runtime, id);
    }
  }
  await storeLegacyRoutines(await opened.mock.results[0].value, id);
  await runtime.close();
  zone.mockRestore();
  clock.mockReturnValue(Date.parse('2027-07-04T23:35Z'));
  runtime = await open({ dataDir: roots[0] });
  expect(await afterRoutineRuns(runtime, id, mode === 'manual run' ? 2 : 1)).toMatchObject([
    { nextRunAt: Date.parse('2027-07-05T23:05Z'), lastRun: mode === 'manual run' ? { scheduledAt: Date.parse('2027-07-04T23:10Z') } : null },
    { nextRunAt: Date.parse('2027-07-11T23:20Z'), lastRun: { status: 'completed', scheduledAt: Date.parse('2027-07-04T23:20Z') } }
  ]);
});

it.each([
  'earlier', 'unchanged', 'weeks late', 'resumed', 'resumed before Run now', 'resumed on legacy', 'resumed at shared time'
])('recovers both weekly schedules in an older chat (%s)', async mode => {
  const due = Date.parse('2027-03-14T13:00Z'), hour = 3_600_000, week = 7 * 24 * hour;
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-03-08T13:00Z'));
  const timezone = 'America/New_York', convert = Temporal.Instant.prototype.toZonedDateTimeISO;
  using zone = vi.spyOn(Temporal.Instant.prototype, 'toZonedDateTimeISO').mockImplementation(function (this: Temporal.Instant, tz) {
    return convert.call(this, tz === timezone ? 'Etc/GMT+5' : tz);
  });
  using opened = vi.spyOn(Harness, 'open');
  let runtime = await open();
  const { id } = await runtime.create();
  const weekly = (expression: string) => runtime.routines.create(id, {
    name: expression, prompt: 'Report', schedule: { kind: 'cron', timezone, expression }
  });
  const shared = mode === 'resumed at shared time';
  await weekly(shared ? '0 9 * * 7' : '30 8 * * 7');
  const second = await weekly('0 9 * * 7');
  // As in 0.6.0, only the first schedule has a dated alarm.
  const harness: Harness = await opened.mock.results[0].value;
  await storeLegacyRoutines(harness, id);
  // Run now never consumes a slot. Resuming after its revised time excludes it.
  const manual = due + hour / 4;
  if (mode.startsWith('resumed')) await runtime.routines.setPaused(id, second.id, true);
  if (mode === 'resumed before Run now') await runtime.routines.setPaused(id, second.id, false);
  clock.mockReturnValue(manual);
  await runtime.routines.run(id, second.id);
  await settled(runtime, id);
  const legacyResume = mode === 'resumed on legacy' || shared;
  const resumedLate = mode === 'resumed' || legacyResume;
  if (resumedLate) await runtime.routines.setPaused(id, second.id, false);
  if (legacyResume) await storeLegacyRoutines(harness, id);
  await runtime.close();

  if (mode !== 'unchanged') zone.mockRestore();
  const latest = due + (mode === 'weeks late' ? 3 * week : mode === 'unchanged' ? hour : 0);
  const first = shared ? latest : latest - hour / 2;
  clock.mockReturnValue(latest + hour);
  runtime = await open({ dataDir: roots[0] });
  const runs = resumedLate ? 2 : 3;
  expect(await afterRoutineRuns(runtime, id, runs)).toMatchObject([
    { nextRunAt: first + week, lastRun: { status: 'completed', scheduledAt: first } },
    { nextRunAt: latest + week, lastRun: { status: 'completed', scheduledAt: resumedLate ? manual : latest } }
  ]);
  expect((await runtime.get(id)).messages.filter(message => message.routineName)).toHaveLength(runs);
});

it.each([false, true])('recovers a rate-limited notification after routine deletion (changed destination: %s)', async changed => {
  const start = Date.parse('2027-01-01T00:00Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const retry = Promise.withResolvers<void>();
  const { wallClockTimer } = routineSchedule;
  using _timers = vi.spyOn(routineSchedule, 'wallClockTimer').mockImplementation((callback, delay, options) => {
    if (delay === 30_000) retry.resolve();
    return wallClockTimer(callback, delay, options);
  });
  const first = recordingNotifier(async () => ({ retryAfterMs: 30_000 }));
  let runtime = await open({ routineNotifier: first });
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, { name: 'First', prompt: 'Original result',
    schedule: { kind: 'once', localTime: '2027-01-01T00:01', timezone: 'UTC' } });
  await runtime.close();
  clock.mockReturnValue(start + 65_000);
  runtime = await open({ dataDir: roots[0], routineNotifier: first });
  await retry.promise;
  expect(first.sent).toHaveLength(1);
  await runtime.routines.remove(id, routine.id);
  await runtime.routines.create(id, { name: 'Second', prompt: 'New result',
    schedule: { kind: 'once', localTime: '2027-01-01T00:02', timezone: 'UTC' } });
  await runtime.close();
  clock.mockReturnValue(start + 125_000);
  const next = recordingNotifier();
  if (changed) next.destination = '@replacement';
  runtime = await open({ dataDir: roots[0], routineNotifier: next });
  const sent = await next.waitFor(changed ? 1 : 2);
  await runtime.close();
  expect(sent.filter(run => run.name === 'First')).toEqual(changed ? [] : first.sent);
  expect(sent.filter(run => run.name === 'Second').map(run => run.detail)).toEqual(['Local echo: New result']);
});

it.each([false, true])('reports a lost routine post without repeating it or failing the run (restart: %s)', async restart => {
  using alarm = routineAlarm();
  using log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const routineNotifier = recordingNotifier(async (_run, signal) => {
    if (!restart) throw Object.assign(new Error('private diagnostic'), { code: 'telegram_403' });
    await waitForAbort(signal);
    signal.throwIfAborted();
  });
  let runtime = await open({ routineNotifier });
  const { id } = await runtime.create();
  await runtime.routines.create(id, { name: 'Morning', prompt: 'Report', schedule: alarm.schedule });
  await alarm.fire();
  await routineNotifier.waitFor();
  if (restart) {
    await runtime.close();
    runtime = await open({ dataDir: roots[0], routineNotifier });
  }
  await eventually(() => expect(log).toHaveBeenCalledWith(expect.stringContaining(restart ? 'delivery_unconfirmed' : 'telegram_403')));
  expect(routineNotifier.sent).toHaveLength(1);
  expect(await runtime.routines.list(id)).toMatchObject([{ lastRun: { status: 'completed' } }]);
  const notice = (await runtime.get(id)).messages.at(-1)!;
  expect(notice).toMatchObject({ role: 'system', failed: true, text: 'Pilot could not confirm delivery of “Morning” to Telegram. Check the channel.' });
  expect((await runtime.activity()).unread).toMatchObject([{ id, failures: [notice.id] }]);
  await runtime.read([{ id, messageId: notice.id }]);
  expect((await runtime.activity()).unread[0]).not.toHaveProperty('failures');
});

it.each(['failed', 'running', 'completed'] as const)('keeps only explicit search failures when a routine restarts mid-reply (search: %s)', async status => {
  using alarm = routineAlarm();
  const routineNotifier = recordingNotifier();
  const partial = withSearchMetadata(fauxAssistantMessage('Reporting '.repeat(1000)), { searches: [{ id: 'page', action: 'open_page', status }] });
  let runtime = await open({ routineNotifier, mockResponse: () => partial });
  const { id } = await runtime.create();
  await runtime.routines.create(id, { ...morningRoutine, schedule: alarm.schedule });
  await alarm.fire();
  await until(runtime, id, 'hosted page read', state => state.liveSearches?.[0]);
  await runtime.close();

  const retry = withSearchMetadata(fauxAssistantMessage('Report ready.'), { searches: [{ id: 'retry', status: 'completed' }] });
  runtime = await open({ dataDir: roots[0], routineNotifier, mockResponse: () => retry });
  const { id: messageId, text } = (await settled(runtime, id)).messages.at(-1)!;
  expect(text).toBe('Report ready.');
  const warning = status === 'failed' ? true : undefined;
  const [routine] = await runtime.routines.list(id);
  expect(routine.lastRun).toMatchObject({ status: 'completed', messageId });
  expect(routine.lastRun?.toolError).toBe(warning);
  expect((await runtime.activity()).unread[0].toolErrors).toEqual(warning && [messageId]);
  await routineNotifier.waitFor();
  expect(routineNotifier.sent[0].toolError).toBe(warning);
});

it('delivers the final routine answer with an earlier tool error after a successful call', async () => {
  using alarm = routineAlarm();
  const { extension, agent, workspaceApproval } = workspaceTool();
  const routineNotifier = recordingNotifier();
  const runtime = await open({ extensions: [extension], agent, workspaceApproval, routineNotifier, mockResponse: vi.fn()
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('bash', {}), { stopReason: 'toolUse' }))
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('bash', { command: 'check' }), { stopReason: 'toolUse' }))
    .mockReturnValue(fauxAssistantMessage('Done.')) });
  const { id } = await runtime.create();
  await runtime.routines.create(id, { name: 'Check files', prompt: 'check', schedule: alarm.schedule });
  await alarm.fire();
  const request = await approval(runtime, id);
  const approvedAt = Date.now();
  expect(routineNotifier.sent).toHaveLength(0);
  expect((await runtime.routines.list(id))[0].lastRun).not.toHaveProperty('toolError');
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  const [result] = await routineNotifier.waitFor();
  expect(result).toMatchObject({ name: 'Check files', status: 'completed', toolError: true, detail: 'Done.' });
  expect(result.startedAt).toBeLessThanOrEqual(approvedAt);
  expect(result.finishedAt).toBeGreaterThanOrEqual(approvedAt);
});

it('defers scheduled work at the global run limit and uses the chat’s workspace approval gate on dispatch', async () => {
  const clock = manualClock();
  using _now = vi.spyOn(Date, 'now').mockImplementation(clock.now);
  using timers = vi.spyOn(routineSchedule, 'wallClockTimer').mockImplementation(clock.setTimer);
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const routineNotifier = recordingNotifier();
  const runtime = await open({ extensions: [extension], agent: agent, workspaceApproval, mockResponse: runScript, maxConcurrentRuns: 1, routineNotifier });
  const first = await runtime.create({ yolo: true });
  const target = await runtime.create();
  await runtime.submit(first.id, 'slow', 'occupy-slot');
  await eventually(() => expect(calls).toContain('slow'));
  await runtime.routines.create(target.id, { name: 'Check files', prompt: 'check', schedule: onceIn(250) });
  // The initial alarm, three early retries, then the usual five-second cadence while the host stays full.
  for (const delay of [250, 125, 375, 1500, 3000, 5000]) {
    await vi.waitFor(() => expect(timers.mock.calls.map(([, ms]) => ms)).toContain(delay), { interval: 5, timeout: 10_000 });
    timers.mockClear();
    await clock.advance(delay);
  }
  await vi.waitUntil(() => timers.mock.calls.some(([, ms]) => ms === 5000), 10_000);
  expect((await runtime.get(target.id)).messages).toEqual([]);
  await runtime.stop(first.id);
  await clock.advance(5000);
  await eventually(async () => expect((await runtime.get(target.id)).liveTools[0]?.approval).toBeDefined());
  expect(calls).toEqual(['slow']);
  expect(await runtime.routines.list(target.id)).toMatchObject([{ lastRun: { status: 'waiting' } }]);
  expect(await runtime.routines.listAll()).toMatchObject([{ conversationId: target.id, routines: [{ lastRun: { status: 'waiting' } }] }]);
  expect(routineNotifier.sent).toHaveLength(0);
  await runtime.stop(target.id);
  await eventually(async () => expect(await runtime.routines.list(target.id)).toMatchObject([{ lastRun: { status: 'stopped' } }]));
  await routineNotifier.waitFor();
  expect(routineNotifier.sent[0]).toMatchObject({ name: 'Check files', status: 'stopped' });
}, 15_000);

it('rearms an edited schedule and discards paused and deleted occurrences across a restart', async () => {
  const start = Date.parse('2027-02-03T00:00Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    let runtime = await open();
    const { id } = await runtime.create();
    const schedule = { kind: 'once' as const, localTime: '2027-02-03T01:00', timezone: 'UTC' };
    const original = { name: 'Old name', prompt: 'Old prompt', schedule };
    const [move, pause, remove] = await Promise.all(['Move', 'Pause', 'Remove'].map(name => runtime.routines.create(id, { ...original, name })));
    expect(move.revision).toBe(1);
    const updated = { name: 'Updated', prompt: 'Updated prompt', schedule: { ...schedule, localTime: '2027-02-03T02:00' } };
    expect(await runtime.routines.edit(id, move.id, updated, 1)).toMatchObject({ ...updated, revision: 2 });
    // An editor that loaded an earlier revision is refused, and the routine keeps the change.
    await expect(runtime.routines.edit(id, move.id, original, 1)).rejects
      .toMatchObject({ status: 409, message: 'This routine changed since you opened it. Reload it and try again.' });
    expect(await runtime.routines.setPaused(id, pause.id, true)).toMatchObject({ state: 'paused', revision: 2 });
    expect(await runtime.routines.setPaused(id, pause.id, true)).toMatchObject({ state: 'paused', revision: 2 });
    await runtime.routines.remove(id, remove.id);
    // Stopping a foreground run leaves this chat's background alarm armed.
    await runtime.submit(id, 'a'.repeat(4000), 'manual');
    await runtime.stop(id);
    await runtime.close();
    clock.mockReturnValue(start + 3 * 3600_000);
    runtime = await open({ dataDir: roots.at(-1)! });
    await eventually(async () => expect((await runtime.routines.list(id)).find(item => item.id === move.id))
      .toMatchObject({ ...updated, state: 'finished', revision: 3, lastRun: { status: 'completed', scheduledAt: start + 2 * 3600_000 } }));
    const delivered = (await runtime.get(id)).messages.filter(message => message.routineName);
    expect(delivered.map(message => [message.routineName, message.text])).toEqual([['Updated', 'Updated prompt']]);
    await expect(runtime.routines.setPaused(id, pause.id, false)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Edit its time/) });
    expect((await runtime.routines.list(id)).find(item => item.id === pause.id)).toMatchObject({ state: 'paused', revision: 2, lastRun: null });
    // The next routine removes a one-off that was sent, but not a later edit that no run has used.
    const names = async () => {
      await runtime.routines.create(id, { ...original, name: 'Next', schedule: { ...schedule, localTime: '2027-02-04T01:00' } });
      return (await runtime.routines.list(id)).map(item => item.name);
    };
    await runtime.routines.edit(id, move.id, { ...updated, name: 'Corrected' });
    expect(await names()).toContain('Corrected');
    await runtime.routines.run(id, move.id);
    expect(await names()).toEqual(['Pause', 'Next', 'Next']);
  } finally { clock.mockRestore(); }
});

it.each(['pause', 'edit'])('keeps a failed dispatch from affecting another routine or a concurrent %s', async action => {
  using opening = vi.spyOn(routines, 'createRoutines');
  const due = Date.parse('2027-04-03T14:00Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(due - 60_000);
  using timers = vi.spyOn(routineSchedule, 'wallClockTimer');
  const routineNotifier = recordingNotifier();
  const runtime = await open({ routineNotifier });
  const { id } = await runtime.create();
  const schedule = onceIn(60_000);
  const first = await runtime.routines.create(id, { name: 'First', prompt: 'Old', schedule });
  await runtime.routines.create(id, { name: 'Second', prompt: 'Unchanged', schedule });

  // Finish the writable lookup as dispatch fails, queuing the change between rollback and recovery.
  const options = opening.mock.calls[0][0];
  const chat = await options.writable(id);
  const ready = Promise.withResolvers<Conversation>();
  using _lookup = vi.spyOn(options, 'writable').mockReturnValueOnce(ready.promise);
  const pause = action === 'pause';
  const changed = pause ? runtime.routines.setPaused(id, first.id, true)
    : runtime.routines.edit(id, first.id, { name: 'Edited', prompt: 'New', schedule });
  using _dispatch = vi.spyOn(routineSchedule, 'dueOccurrence').mockImplementationOnce(() => {
    ready.resolve(chat);
    throw new Error('Dispatch failed');
  });
  const wake = await vi.waitUntil(() => timers.mock.calls.find(([, ms]) => ms === 60_000)?.[0], 10_000);
  clock.mockReturnValue(due);
  wake();
  expect(await changed).toMatchObject({ revision: 2, lastRun: null });
  await routineNotifier.waitFor(pause ? 1 : 2);
  expect(routineNotifier.sent.map(run => [run.name, run.status]).sort())
    .toEqual(pause ? [['Second', 'completed']] : [['Edited', 'completed'], ['Second', 'completed']]);
  expect((await runtime.get(id)).messages.filter(m => m.role === 'user').map(m => m.text))
    .toEqual(pause ? ['Unchanged'] : ['New', 'Unchanged']);
});

it.each([true, false])('isolates a failed dispatch across a repeated hour (calendar recovered: %s)', async recovered => {
  const due = Date.parse('2027-11-06T05:30Z');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(due - 60_000);
  using timers = vi.spyOn(routineSchedule, 'wallClockTimer');
  const routineNotifier = recordingNotifier();
  const runtime = await open({ routineNotifier });
  const chat = await runtime.create();
  const daily = await runtime.routines.create(chat.id, {
    name: 'Daily', prompt: 'Daily prompt', schedule: { kind: 'cron', expression: '30 1 * * *', timezone: 'America/New_York' }
  });
  await runtime.routines.create(chat.id, { name: 'Once', prompt: 'Once prompt', schedule: onceIn(61_500) });
  // The host wakes in the second 01:00 hour. Recovery must not run a daily prompt twice.
  const fail = () => { throw new RuntimeError(400, 'Calendar unavailable.'); };
  using calendar = vi.spyOn(routineSchedule, 'dueOccurrence').mockImplementationOnce(fail);
  if (!recovered) calendar.mockImplementationOnce(fail);
  const wake = await vi.waitUntil(() => timers.mock.calls.find(([, ms]) => ms === 60_000)?.[0], 10_000);
  clock.mockReturnValue(Date.parse('2027-11-07T06:10Z'));
  wake();
  await vi.waitFor(async () => expect(await runtime.routines.list(chat.id)).toMatchObject([
    { id: daily.id, state: recovered ? 'active' : 'paused', revision: recovered ? 1 : 2,
      nextRunAt: recovered ? Date.parse('2027-11-08T06:30Z') : null,
      lastRun: { scheduledAt: recovered ? Date.parse('2027-11-07T05:30Z') : due, status: 'failed', reason: 'Calendar unavailable.' } },
    { state: 'finished', revision: 2, lastRun: { status: 'completed' } }
  ]), { timeout: 8000 });
  expect((await runtime.get(chat.id)).messages.map(m => m.routineName ?? m.text))
    .toEqual(['Routine “Daily” could not start. Calendar unavailable.', 'Once', 'Local echo: Once prompt']);
  await routineNotifier.waitFor(2);
  const failed = routineNotifier.sent.find(run => run.name === 'Daily');
  expect(failed).toMatchObject({ status: 'failed', detail: 'Calendar unavailable.' });
  expect(failed).not.toHaveProperty('startedAt');
}, 15_000);

it('runs a routine that comes due during its chat’s run as soon as the run ends', async () => {
  using alarm = routineAlarm();
  using opening = vi.spyOn(Harness, 'open');
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], agent: agent, workspaceApproval, mockResponse: runScript });
  const chat = await runtime.create({ yolo: true });
  // Only the scheduler submits under a routine request ID.
  await expect(runtime.submit(chat.id, 'slow', 'routine:claimed')).rejects.toMatchObject({ status: 400 });
  await runtime.submit(chat.id, 'slow', 'occupy-chat');
  await eventually(() => expect(calls).toContain('slow'));
  await runtime.routines.create(chat.id, { name: 'Follow-up', prompt: 'after', schedule: alarm.schedule });
  await alarm.fire();
  const harness: Harness = await opening.mock.results[0].value;
  await vi.waitUntil(async () => (await harness.inspect(BACKGROUND_CONTEXT)).tasks
    .some(task => task.record.kind === 'pilot.routine-alarm' && task.state.kind === 'waiting'), 10_000);
  expect(await runtime.routines.list(chat.id)).toMatchObject([{ state: 'active', lastRun: null }]);
  await runtime.stop(chat.id);
  // The alarm waits for the run's task rather than polling, so the prompt follows at once.
  await vi.waitFor(() => expect(calls).toEqual(['slow', 'after']), { timeout: 2000 });
  expect(await afterRoutineRuns(runtime, chat.id)).toMatchObject([{ state: 'finished', lastRun: { status: 'completed' } }]);
}, 15_000);

it('keeps a chat without routines free of a routines document through expiry, listing and archiving', async () => {
  const clock = manualClock();
  const runtime = await open({ clock, runTimeoutMs: 60_000 });
  const { id } = await runtime.create();
  await runtime.submit(id, 'a'.repeat(4096), 'long');
  await clock.advance(120_000);
  expect(await settled(runtime, id)).toMatchObject({ error: 'time limit reached' });
  expect(await runtime.routines.list(id)).toEqual([]);
  expect(await runtime.routines.listAll()).toEqual([]);
  await expect(runtime.routines.setPaused(id, crypto.randomUUID(), true)).rejects.toMatchObject({ status: 404 });
  await runtime.configure(id, { archived: true });
  await runtime.configure(id, { archived: false });
  await runtime.close();
  const providers = modelRegistry({ dataDir: roots[0] });
  const harness = await Harness.open(await openNodeSqliteStorage(join(roots[0], 'durable.sqlite')), {
    models: providers.models, registry: createRegistry()
  }, BACKGROUND_CONTEXT);
  try {
    expect(await harness.snapshot(storedRoutines, Number(id) as ConversationId, BACKGROUND_CONTEXT)).toBeUndefined();
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await providers.close();
  }
});

it('links a cut-off scheduled reply to its own answer after a tool round and a later success', async () => {
  using alarm = routineAlarm();
  const { extension, agent, calls } = workspaceTool();
  const routineNotifier = recordingNotifier();
  const cut = fauxAssistantMessage([{ type: 'text', text: 'Partial text' }, fauxToolCall('read', { path: 'second' })], { stopReason: 'length' });
  const runtime = await open({ extensions: [extension], agent, routineNotifier, mockResponse: vi.fn()
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('read', { path: 'first' }), { stopReason: 'toolUse' }))
    .mockReturnValueOnce(cut).mockReturnValueOnce(cut)
    .mockReturnValue(fauxAssistantMessage('Later answer')) });
  const { id } = await runtime.create();
  await runtime.routines.create(id, { name: 'Report', prompt: 'Check both.', schedule: alarm.schedule });
  await alarm.fire();
  await routineNotifier.waitFor();
  const limited = await runtime.get(id);
  const messageId = limited.messages.at(-1)!.id;
  await runtime.submit(id, 'New request', 'new');
  const later = await settled(runtime, id);
  expect(later.messages.at(-1)?.text).toBe('Later answer');
  const branch = await runtime.branch(id, later.messages.at(-2)!.id, crypto.randomUUID());
  expect(branch.resumableRunId).toBeUndefined();
  await expect(runtime.resume(branch.id, limited.resumableRunId!)).rejects.toMatchObject({ status: 409 });
  expect(await runtime.routines.list(branch.id)).toEqual([]);
  expect(calls).toEqual(['read first']);
  const reason = 'Response cut short at the model’s output limit. Pilot skipped the tool calls in this message.';
  expect.soft(routineNotifier.sent[0]).toMatchObject({ status: 'failed', detail: reason + '\nPartial text' });
  const expected = { state: 'finished', lastRun: { status: 'failed', reason, messageId } };
  const list = await runtime.routines.list(id);
  expect(list).toMatchObject([expected]);
  list[0].lastRun!.status = 'completed';
  expect(await runtime.routines.listAll()).toMatchObject([{ routines: [expected] }]);
});
