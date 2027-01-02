import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { configure, createRegistry, defineExtension, defineTool, Harness, hook, ToolTask, type AgentChange, type ConversationId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createRuntime, type PilotRuntime, type RoutineNotification, type RoutineNotifier, type RuntimeOptions, type WorkspaceLocations } from '../src/index.ts';
import { modelRegistry } from '../src/models.ts';
import * as schedule from '../src/routine-schedule.ts';
import { lastMessage, waitForAbort } from '../../../tests/faux.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { UserMessage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { ConversationSnapshot, RoutineInput, WorkspaceApprovalRequest } from '../src/contracts.ts';
import { withoutRequestTime } from '../src/request-time.ts';

export function runtimeFixture(defaults: Partial<RuntimeOptions>) {
  const roots: string[] = [];
  const runtimes: PilotRuntime[] = [];
  async function open(options: Partial<RuntimeOptions> = {}) {
    const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'pilot-core-'));
    if (options.dataDir === undefined) roots.push(dataDir);
    const runtime = await createRuntime({ ...defaults, ...options, dataDir });
    runtimes.push(runtime);
    return runtime;
  }
  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.close();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  return { open, roots };
}

export { settled } from '../../../tests/faux.ts';

/** Waits for an effect that a run brings about. Vitest gives up after 1 s by default, which a busy machine can need for one run. */
export const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, 10_000);

export function onceIn(ms: number) {
  return { kind: 'once' as const, timezone: 'UTC', localTime: new Date(Date.now() + ms).toISOString().slice(0, -1) };
}

/** Arm one real scheduler task, then let the test decide when it comes due. Install before opening the runtime. */
export function routineAlarm() {
  const clock = manualClock(), delay = 60_000;
  const { now } = Date;
  const { wallClockTimer } = schedule;
  const date = vi.spyOn(Date, 'now').mockImplementation(clock.now);
  const armed = Promise.withResolvers<void>();
  const timers = vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, ms, options) => {
    if (options.background || ms !== delay) return wallClockTimer(callback, ms, options);
    armed.resolve();
    return clock.setTimer(callback, ms);
  });
  return {
    schedule: onceIn(delay),
    async fire(beforeDispatch?: () => Promise<unknown>) {
      await armed.promise;
      const due = clock.now() + delay;
      if (beforeDispatch) {
        date.mockReturnValue(due);
        await beforeDispatch();
      }
      const offset = due - now();
      date.mockImplementation(() => now() + offset);
      timers.mockImplementation(wallClockTimer);
      await clock.advance(delay);
    },
    [Symbol.dispose]() { timers.mockRestore(); date.mockRestore(); }
  };
}

/** Ends every wait between provider attempts at once, by moving the wall clock past it. Call before opening a runtime. */
export function skipRetryWaits() {
  const { wallClockTimer } = schedule;
  const { now } = Date;
  let skipped = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + skipped);
  const timer = vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, delayMs, options) => {
    if (options.background) return wallClockTimer(callback, delayMs, options);
    const due = Date.now() + delayMs;
    return wallClockTimer(() => { skipped += Math.max(0, due - Date.now()); callback(); }, 0, options);
  });
  return { [Symbol.dispose]() { clock.mockRestore(); timer.mockRestore(); } };
}

/** Changes the saved agent of a chat while its runtime is closed. */
export async function storeAgentChange(dataDir: string, id: string, change: AgentChange) {
  const providers = modelRegistry({ dataDir });
  const harness = await Harness.open(await openNodeSqliteStorage(join(dataDir, 'durable.sqlite')), {
    models: providers.models, registry: createRegistry()
  }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(tx => configure(tx, Number(id) as ConversationId, change), BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await providers.close();
  }
}

export const inputText = (message: { role: string } | undefined) => message?.role === 'user' ? contentText(withoutRequestTime(message as UserMessage)) : '';

export function recordingNotifier(deliver?: RoutineNotifier['send']) {
  const sent: RoutineNotification[] = [];
  let next = Promise.withResolvers<void>();
  const send: RoutineNotifier['send'] = async (notice, signal) => {
    sent.push(notice);
    next.resolve();
    next = Promise.withResolvers<void>();
    return deliver?.(notice, signal);
  };
  async function waitFor(count = 1) {
    while (sent.length < count) await next.promise;
    expect(sent).toHaveLength(count);
    return sent;
  }
  return { name: 'Telegram', destination: '@routine_test', send, sent, waitFor };
}
// Follows a chat's snapshots across steps, as a client's open stream does. Each wait ends within 5 s of opening
// the stream, and a miss says what was missing.
export function follow(runtime: PilotRuntime, id: string) {
  const states = runtime.watch(id, AbortSignal.timeout(5_000));
  let last: ConversationSnapshot | undefined;
  return {
    async until<T>(what: string, pick: (state: ConversationSnapshot) => T | undefined) {
      for (let step = await states.next(); !step.done; step = await states.next()) {
        const found = pick(last = step.value);
        if (found !== undefined) return found;
      }
      throw new Error(`Chat ${id} showed no ${what} within 5 s. Last status: ${last?.status}, tools: ${JSON.stringify(last?.liveTools)}`);
    },
    close: () => states.return(undefined)
  };
}
export async function until<T>(runtime: PilotRuntime, id: string, what: string, pick: (state: ConversationSnapshot) => T | undefined) {
  const stream = follow(runtime, id);
  try { return await stream.until(what, pick); } finally { await stream.close(); }
}

export const approval = (runtime: PilotRuntime, id: string, accept = (_request: WorkspaceApprovalRequest) => true) =>
  until(runtime, id, 'workspace approval', state => state.liveTools.find(tool => tool.approval && accept(tool.approval))?.approval);
// Decides the request that a chat's snapshot shows, naming its park as the card does.
export async function decide(runtime: PilotRuntime, id: string, allow: boolean) {
  const request = await approval(runtime, id);
  await runtime.approveWorkspace(id, request.taskId, allow, request.park);
}
/** Finish a run, approving each request on the way. */
export async function approved(runtime: PilotRuntime, id: string) {
  const decided: WorkspaceApprovalRequest[] = [];
  for (;;) {
    const next = await until(runtime, id, 'request or finished run', state => {
      if (state.status !== 'running') return { state };
      const request = state.liveTools.find(tool => tool.approval)?.approval;
      return request && !decided.some(({ taskId, park }) => taskId === request.taskId && park === request.park) ? { request } : undefined;
    });
    if (next.state) return next.state;
    decided.push(next.request);
    await runtime.approveWorkspace(id, next.request.taskId, true, next.request.park);
  }
}
export const running = (runtime: PilotRuntime, id: string) =>
  until(runtime, id, 'running command', state => state.liveTools.find(tool => tool.name === 'bash' && tool.status === 'running'));

// Test tools gated like the isolated project tools. The command "slow" runs until its run ends.
export function workspaceTool() {
  const calls: string[] = [];
  const details: unknown[] = [];
  const extension = defineExtension({
    name: 'test.workspace',
    tools: [defineTool({
      name: 'bash', description: 'Run a command in the test workspace.', parameters: obj({ command: str() }), replay: 'unsafe',
      async execute({ command }, _api, ctx) {
        calls.push(command);
        if (command === 'slow') await waitForAbort(ctx.abortSignal);
        return { usage: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
          cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } } };
      }
    }), ...['read', 'grep'].map(name => defineTool({
      name, description: 'Look at a test workspace file.', parameters: obj({ path: opt(str()) }), replay: 'safe',
      async execute({ path }) {
        calls.push(name + ' ' + path);
        return { output: [{ type: 'text', text: 'contents' }] };
      }
    }))],
    hooks: [hook(ToolTask, { afterTool: (call, result) => { if (call.name === 'bash') details.push(result.details); return undefined; } })]
  });
  const agent = { model: 'faux/faux-1', instructions: '' };
  return { extension, agent, calls, details, workspaceApproval: { scope: 'a', extensions: [extension.name] } };
}
// Run the user's text as a workspace command.
export const runScript: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
  const tools = getCurrentTools(ctx.messages).map(tool => tool.name);
  const text = inputText(ctx.messages.findLast(message => message.role === 'user'));
  if (lastMessage(ctx)?.role === 'toolResult' || !tools.some(name => name === 'bash' || name === 'read')) return fauxAssistantMessage('Done.');
  const [, name, path] = /^(read|grep) ?(.*)$/.exec(text) ?? [];
  return fauxAssistantMessage(name ? fauxToolCall(name, path ? { path } : {}) : fauxToolCall('bash', { command: text }), { stopReason: 'toolUse' });
};

export function switchingFixture() {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const projects: { id: string; directory: string; scope: string }[] = [];
  const local = { scope: 'local', projects, async openProject(id: string) {
    if (!projects.some(p => p.id === id)) projects.push({ id, directory: '/projects/' + id, scope: 'local-' + id });
  } };
  const locations: WorkspaceLocations = {
    settings: () => ({ revision: 1, enabled: ['docker', 'local'], defaultLocation: 'docker', defaultYolo: true,
      locations: [{ id: 'docker' }, { id: 'local' }] }),
    binding: id => id === 'docker' ? workspaceApproval : id === 'local' ? local : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); }
  };
  return { options: { extensions: [extension], agent, mockResponse: runScript, workspaceApproval: { ...workspaceApproval, locations } }, calls, local };
}

export const morningRoutine: RoutineInput = {
  name: 'Morning Hacker News', prompt: 'Save a new note with the top 15 Hacker News stories from the preceding 24 hours.',
  schedule: { kind: 'cron', expression: '0 7 * * *', timezone: 'Asia/Kolkata' }
};
/** Stops the wall clock between two runs of every recurring routine here, so none comes due while a test uses it. */
export const betweenRuns = () => vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T12:00:30Z'));
