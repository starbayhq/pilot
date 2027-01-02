import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { GenerationTask, Harness, defineExtension, defineTool, hook, type ConversationId } from '@earendil-works/pi-durable';
import { lastMessage, waitForAbort } from '../../../tests/faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { RuntimeOptions } from '../src/index.ts';
import * as routineSchedule from '../src/routine-schedule.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import {
  approval, decide, eventually, inputText, onceIn, recordingNotifier, routineAlarm, running, runtimeFixture, settled,
  switchingFixture, until, workspaceTool
} from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false });

async function retainInputs(whenBusy: 'followUp' | 'steer', inputs: string[], extensions?: RuntimeOptions['extensions']) {
  using harnessOpen = vi.spyOn(Harness, 'open');
  const clock = manualClock();
  const routineNotifier = recordingNotifier();
  const runtime = await open({ clock, extensions, routineNotifier, runTimeoutMs: 60_000, maxConcurrentRuns: 1, mockResponse: async (_, options) => {
    await waitForAbort(options?.signal);
    return fauxAssistantMessage('Stopped.');
  } });
  const { id } = await runtime.create();
  const harness: Harness = await harnessOpen.mock.results[0].value;
  const chat = await harness.conversation(Number(id) as ConversationId, BACKGROUND_CONTEXT);
  await runtime.submit(id, 'Start', 'first');
  for (const content of inputs) await chat!.submit({ type: 'input', content, whenBusy, onAbort: 'keep' }, BACKGROUND_CONTEXT);
  return { runtime, id, clock, chat: chat!, harness, routineNotifier };
}

async function queueRoutine(extensions?: RuntimeOptions['extensions']) {
  using alarm = routineAlarm();
  const retained = await retainInputs('followUp', ['Earlier', 'Later'], extensions);
  const { runtime, id } = retained;
  await runtime.stop(id);
  const routine = await runtime.routines.create(id, { name: 'Due', prompt: 'Scheduled', schedule: alarm.schedule });
  await alarm.fire();
  await until(runtime, id, 'first follow-up', state => state.messages.find(m => m.text === 'Earlier'));
  return { ...retained, routine };
}

it('notifies only for the scheduled answer after retained follow-ups and a restart', async () => {
  let scheduled = false;
  const saved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const extension = defineExtension({ name: 'test.after', hooks: [hook(GenerationTask, {
    async afterRun() {
      if (!scheduled) return;
      saved.resolve();
      await release.promise;
    }
  })] });
  const { runtime, id, clock, routineNotifier, routine } = await queueRoutine([extension]);
  await runtime.routines.remove(id, routine.id);
  await runtime.close();

  using opening = vi.spyOn(Harness, 'open');
  const reopened = await open({ clock, dataDir: roots[0], routineNotifier, extensions: [extension], mockResponse: ctx => {
    const input = inputText(ctx.messages.findLast(m => m.role === 'user'));
    scheduled = input === 'Scheduled';
    return fauxAssistantMessage('Reply to ' + input);
  } });
  const harness: Harness = await opening.mock.results[0].value;
  try {
    await saved.promise;
    await eventually(async () => {
      const { tasks } = await harness.inspect(BACKGROUND_CONTEXT);
      expect(tasks.find(t => t.record.kind === 'pilot.routine-notification')?.record.state.status).toBe('waiting');
    });
    expect(routineNotifier.sent).toHaveLength(0);
    expect(await reopened.activity()).toMatchObject({ running: [{ id }], unread: [] });
  } finally { release.resolve(); }
  await routineNotifier.waitFor();
  expect((await reopened.activity()).unread).toMatchObject([{ id }]);
  expect(routineNotifier.sent[0]).toMatchObject({
    name: 'Due', scheduledAt: routine.nextRunAt, status: 'completed', detail: 'Reply to Scheduled', startedAt: expect.any(Number)
  });
});

it('withdraws a queued routine on targeted Stop before a later send can start it', async () => {
  const start = Date.parse('2027-01-01T00:00Z');
  using now = vi.spyOn(Date, 'now').mockReturnValue(start);
  using opening = vi.spyOn(Harness, 'open');
  const { options, calls } = switchingFixture();
  let runtime = await open(options);
  const { id } = await runtime.create({ location: 'docker', yolo: false });
  const harness: Harness = await opening.mock.results[0].value;
  const chat = await harness.conversation(Number(id) as ConversationId, BACKGROUND_CONTEXT);
  await runtime.submit(id, 'Start', 'first');
  const retained = ['Earlier', 'Later'];
  for (const content of retained) {
    await chat!.submit({ type: 'input', content, whenBusy: 'followUp', onAbort: 'keep' }, BACKGROUND_CONTEXT);
  }
  await runtime.stop(id);
  await runtime.routines.create(id, { name: 'Due', prompt: 'Scheduled', schedule: onceIn(60_000) });
  await runtime.close();
  now.mockReturnValue(start + 60_000);
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await approval(runtime, id)).toMatchObject({ location: 'docker' });
  expect((await runtime.routines.list(id))[0].lastRun).toMatchObject({ status: 'running' });
  await runtime.stop(id, (await runtime.get(id)).runId!);
  expect.soft((await runtime.routines.list(id))[0].lastRun).toMatchObject({ status: 'stopped' });

  await runtime.configure(id, { location: 'local', project: 'Example' });
  await runtime.configure(id, { yolo: true });
  await runtime.submit(id, 'Fresh', 'new');
  const users = (await settled(runtime, id)).messages.filter(message => message.role === 'user');
  expect.soft(calls).toEqual([...retained.slice(1), 'Fresh']);
  expect(users.map(message => message.text)).toEqual(['Start', ...retained, 'Fresh']);
});

it('stops a response whose tool round has started another step since the user saw it', async () => {
  const { extension, agent } = workspaceTool();
  const release = Promise.withResolvers<void>(), advanced = Promise.withResolvers<void>();
  let requests = 0;
  using opening = vi.spyOn(Harness, 'open');
  const runtime = await open({ extensions: [extension], agent, mockResponse: async (_ctx, request) => {
    if (++requests === 1) {
      await release.promise;
      return fauxAssistantMessage(fauxToolCall('read', { path: 'log' }), { stopReason: 'toolUse' });
    }
    advanced.resolve();
    await waitForAbort(request?.signal);
    return fauxAssistantMessage('Too late.');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Check the log.', 'one');
  const seen = await runtime.get(id);
  expect(seen).toMatchObject({ status: 'running' });
  release.resolve();
  await advanced.promise;
  const current = await runtime.get(id);
  expect(current.runId).not.toBe(seen.runId);
  expect(current.responseId).toBe(seen.responseId);
  // The step can end again between finding it and stopping it.
  using abortRun = vi.spyOn(await opening.mock.results[0].value as Harness, 'abortRun').mockResolvedValueOnce('stale');
  await runtime.stop(id, seen.runId);
  expect(abortRun).toHaveBeenCalledTimes(2);
  expect(await runtime.get(id)).toMatchObject({ status: 'stopped' });
  // The next response has steps of its own.
  await runtime.submit(id, 'Try again.', 'two');
  const next = await runtime.get(id);
  expect(next.responseId).not.toBe(seen.responseId);
  for (const { runId } of [seen, current]) await runtime.stop(id, runId);
  expect(await runtime.get(id)).toMatchObject({ status: 'running', runId: next.runId });
  await runtime.stop(id, next.runId);
  expect(await runtime.get(id)).toMatchObject({ status: 'stopped' });
});

it('replays attachments queued behind a retained Pi follow-up', async () => {
  let { runtime, id } = await retainInputs('followUp', ['Earlier']);
  await runtime.stop(id);
  const upload = { id: 'doc', name: 'doc.pdf', mimeType: 'application/pdf', parts: [{ type: 'text' as const, text: 'Page' }] };
  const prepare = vi.fn(async () => [upload]);
  const note = { name: 'note.txt', text: 'Note' };
  const batch = { attachments: [upload.id, note], prepare };
  const send = () => runtime.submit(id, 'Fresh', 'new', batch);
  const receipt = await send();
  expect(receipt).not.toHaveProperty('messageId');
  expect(await send()).toEqual(receipt);
  await expect(runtime.submit(id, 'Changed', 'new', batch)).rejects.toMatchObject({ status: 409 });
  await expect(runtime.submit(id, 'Fresh', 'new', { attachments: ['other', note], prepare })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.submit(id, 'Fresh', 'new', { attachments: [upload.id, { ...note, text: 'Changed' }], prepare })).rejects.toMatchObject({ status: 409 });

  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  const users = (await settled(runtime, id)).messages.filter(message => message.role === 'user');
  expect(users.map(message => message.text)).toEqual(['Start', 'Earlier', 'Fresh']);
  expect(await send()).toEqual({ ...receipt, messageId: users[2].id });
  expect(prepare).toHaveBeenCalledOnce();
});

it('delivers queued steers once, in order, after the current tool round and across a restart', async () => {
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const mockResponse: RuntimeOptions['mockResponse'] = ctx => ctx.messages.some(m => m.role === 'toolResult')
    ? fauxAssistantMessage(ctx.messages.filter(m => m.role === 'user').map(inputText).join('/'))
    : fauxAssistantMessage(fauxToolCall('bash', { command: 'check' }), { stopReason: 'toolUse' });
  const clock = manualClock();
  const timers = vi.spyOn(clock, 'setTimer');
  const config = { clock, extensions: [extension], agent, workspaceApproval, mockResponse };
  let runtime = await open(config);
  const { id } = await runtime.create();
  const first = await runtime.submit(id, 'check', 'first');
  const request = await approval(runtime, id);
  expect(first.messageId).toBe((await runtime.get(id)).messages[0].id);
  const steer = (text: string, key: string) => runtime.submit(id, text, key, { steerId: first.id });
  const receipt = await steer('short', 'a');
  expect(receipt).not.toHaveProperty('messageId');
  const duplicate = await steer('short', 'duplicate');
  const french = await steer('French', 'b');
  expect(timers).toHaveBeenCalledOnce(); // One deadline for the run and all queued inputs.
  timers.mockClear();
  await runtime.close();
  runtime = await open({ ...config, dataDir: roots[0] });
  expect(timers).toHaveBeenCalledOnce();
  await expect(runtime.removeSteer((await runtime.create()).id, duplicate.id)).rejects.toMatchObject({ status: 409 });
  await runtime.removeSteer(id, duplicate.id);
  await expect(steer('short', 'duplicate')).rejects.toMatchObject({ status: 409, code: 'submission_conflict' });
  expect((await runtime.get(id)).steering).toEqual({ inputId: first.id, queued: [
    { id: receipt.id, text: 'short' }, { id: french.id, text: 'French' }
  ] });
  expect(await steer('short', 'a')).toEqual(receipt);
  await expect(steer('changed', 'a')).rejects.toMatchObject({ status: 409, code: 'submission_conflict' });
  expect(calls).toEqual([]);
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  const final = await settled(runtime, id);
  expect(calls).toEqual(['check']);
  expect(final.messages.at(-1)?.text).toBe('check/short/French');
  expect(await runtime.submit(id, 'check', 'first')).toEqual(first);
  expect(final.steering).toBeUndefined();
  await expect(runtime.removeSteer(id, receipt.id)).rejects.toMatchObject({ status: 409 });
  expect(await steer('short', 'a')).toEqual(receipt);
  await expect(steer('too late', 'c')).rejects.toMatchObject({ status: 409, code: 'submission_conflict' });
});

it('places follow-ups one per answer with a fresh deadline each, even with steering and a restart', async () => {
  const { extension, agent, workspaceApproval } = workspaceTool();
  const clock = manualClock(), reply = Promise.withResolvers<void>(), explain = Promise.withResolvers<void>();
  const config = { extensions: [extension], agent, workspaceApproval, clock, runTimeoutMs: 60_000 };
  const mockResponse: RuntimeOptions['mockResponse'] = async ({ messages }) => {
    const last = inputText(messages.findLast(m => m.role === 'user'));
    if (last === 'Check') return fauxAssistantMessage(fauxToolCall('bash', { command: 'check' }), { stopReason: 'toolUse' });
    if (last === 'Briefly') await reply.promise;
    if (last === 'Explain') await explain.promise;
    if (last === 'Translate') return fauxAssistantMessage(fauxToolCall('bash', { command: 'slow' }), { stopReason: 'toolUse' });
    return fauxAssistantMessage('Done: ' + last);
  };
  let runtime = await open({ ...config, mockResponse });
  const { id } = await runtime.create();
  const { id: steerId } = await runtime.submit(id, 'Check', 'one');
  const request = await approval(runtime, id);
  const next = () => runtime.submit(id, 'Explain', 'two', { steerId, followUp: true });
  const second = await next();
  await runtime.submit(id, 'Briefly', 'steer', { steerId });
  const third = await runtime.submit(id, 'Translate', 'three', { steerId, followUp: true });
  await runtime.close();
  await clock.advance(120_000);
  runtime = await open({ ...config, dataDir: roots[0], mockResponse });
  expect(await next()).toEqual(second);
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  await until(runtime, id, 'placed steer', s => s.messages.find(m => m.text === 'Briefly'));
  await clock.advance(59_999);
  reply.resolve();
  const secondRun = await until(runtime, id, 'second run', s => s.steering?.inputId === second.id ? s : undefined);
  expect(secondRun.steering?.queued).toEqual([{ id: third.id, text: 'Translate', followUp: true }]);
  expect((await runtime.activity()).unread[0].replies).toContain(secondRun.messages.at(-2)!.id);
  await expect(runtime.removeSteer(id, second.id)).rejects.toMatchObject({ status: 409 });
  await clock.advance(59_999);
  explain.resolve();
  await decide(runtime, id, true);
  await running(runtime, id);
  await clock.advance(59_999);
  const final = await runtime.get(id);
  expect(final.steering?.inputId).toBe(third.id);
  expect(final.messages.filter(m => m.role === 'user' || m.text.startsWith('Done: ')).map(m => m.text))
    .toEqual(['Check', 'Briefly', 'Done: Briefly', 'Explain', 'Done: Explain', 'Translate']);
  expect(await next()).toEqual(second);
  await clock.advance(1);
  expect(await settled(runtime, id)).toMatchObject({ error: 'time limit reached' });
});

it('ends a run whose tool never returns at its deadline, on Stop and at shutdown, without holding up other chats', async () => {
  const clock = manualClock();
  let started: PromiseWithResolvers<void>, stopped: PromiseWithResolvers<void>;
  const stuck = defineExtension({ name: 'test.stuck', tools: [defineTool({
    name: 'stuck', description: 'Ignore the abort signal.', parameters: obj({}), replay: 'unsafe',
    execute: (_, _api, ctx) => {
      ctx.abortSignal!.addEventListener('abort', () => stopped.resolve(), { once: true });
      started.resolve();
      return new Promise<never>(() => {});
    }
  })] });
  const runtime = await open({ clock, extensions: [stuck], toolStopMs: 1000, runTimeoutMs: 60_000, mockResponse: ctx =>
    inputText(lastMessage(ctx)) === 'hang' ? fauxAssistantMessage(fauxToolCall('stuck', {}), { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.') });
  const { id } = await runtime.create();
  const other = await runtime.create();
  onTestFinished(() => { vi.useRealTimers(); });
  async function hang(requestId: string) {
    started = Promise.withResolvers();
    stopped = Promise.withResolvers();
    await runtime.submit(id, 'hang', requestId);
    await started.promise;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }
  async function finish(ending: Promise<unknown>) {
    await stopped.promise;
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await ending;
  }
  await hang('deadline');
  const expired = clock.advance(60_000);
  await runtime.submit(other.id, 'Hello', 'other');
  expect((await runtime.get(id)).status).toBe('running');
  await finish(expired);
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  expect((await settled(runtime, other.id)).messages.at(-1)?.text).toBe('Done.');
  await hang('stop');
  await finish(runtime.stop(id, (await runtime.get(id)).runId!));
  expect((await runtime.get(id)).status).toBe('stopped');
  await hang('close');
  await finish(runtime.close());
});

it('ends a call on Stop while the check before its approval request hangs, and never asks afterwards', async () => {
  const state = Promise.withResolvers<string>();
  const fileState = vi.fn(() => state.promise);
  const execute = vi.fn();
  const send = vi.fn().mockResolvedValue(undefined);
  const extension = defineExtension({ name: 'test.files', tools: [defineTool({
    name: 'write', description: 'Write a file.', parameters: obj({ path: str() }), replay: 'unsafe', execute
  })] });
  const runtime = await open({ extensions: [extension], toolStopMs: 10, ownerNotifier: { destination: 'test', send },
    workspaceApproval: { scope: 'a', extensions: [extension.name], fileState }, mockResponse: ({ messages }) =>
      messages.at(-1)?.role === 'user' ? fauxAssistantMessage(fauxToolCall('write', { path: 'a.txt' }), { stopReason: 'toolUse' })
        : fauxAssistantMessage('Done.') });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Write it.', 'one');
  await eventually(() => expect(fileState).toHaveBeenCalledOnce());
  await runtime.stop(id, (await runtime.get(id)).runId!);
  const stopped = await runtime.get(id);
  expect(stopped.status).toBe('stopped');
  state.resolve('late');
  await nextTurn();
  expect(await runtime.get(id)).toEqual(stopped);
  expect((await runtime.activity()).waiting).toEqual([]);
  expect(execute).not.toHaveBeenCalled();
});

it('counts a steered chat once and withdraws its queue on a targeted Stop', async () => {
  const runtime = await open({ maxConcurrentRuns: 2 });
  const { id } = await runtime.create();
  const other = await runtime.create();
  const first = await runtime.submit(id, 'a'.repeat(4096), 'one');
  const steer = () => runtime.submit(id, 'stop me', 'steer', { steerId: first.id });
  await steer();
  const next = () => runtime.submit(id, 'Later', 'later', { steerId: first.id, followUp: true });
  await next();
  await runtime.submit(other.id, 'second chat', 'two');
  await runtime.stop(id, (await runtime.get(id)).runId!);
  await expect(steer()).rejects.toMatchObject({ status: 409 });
  await expect(next()).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'new topic', 'three');
  const final = await settled(runtime, id);
  expect(final.messages.some(m => m.text === 'stop me')).toBe(false);
  expect(final.messages.at(-1)?.text).toBe('Local echo: new topic');
});

it('shows steering that a run did not read before it failed, and sends it on Resume', async () => {
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const requests: (readonly Message[])[] = [];
  let runtime = await open({ mockResponse: async ({ messages }) => {
    requests.push(messages);
    started.resolve();
    await release.promise;
    return fauxAssistantMessage('Partial', { stopReason: 'error', errorMessage: 'terminated' });
  } });
  const { id } = await runtime.create();
  const { id: steerId } = await runtime.submit(id, 'Deploy it.', 'one');
  await started.promise;
  const text = 'Only touch staging.';
  const steer = await runtime.submit(id, text, 'two', { steerId });
  const extra = await runtime.submit(id, 'Dismiss this.', 'three', { steerId, followUp: true });
  release.resolve();
  const failed = await settled(runtime, id);
  expect(failed.status).toBe('failed');
  expect(failed.undelivered).toEqual([{ id: steer.id, text }, { id: extra.id, text: 'Dismiss this.' }]);
  const retry = () => runtime.submit(id, text, 'two', { steerId });
  const conflict = { status: 409, code: 'submission_conflict', message: expect.stringContaining('Check the chat and any undelivered messages') };
  await expect(retry()).rejects.toMatchObject(conflict);
  await runtime.removeSteer(id, extra.id);
  await expect(runtime.removeSteer(id, extra.id)).rejects.toMatchObject({ status: 409 });
  await runtime.close();

  runtime = await open({ dataDir: roots[0], mockResponse: ({ messages }) => { requests.push(messages); return fauxAssistantMessage('Done.'); } });
  expect((await runtime.get(id)).undelivered).toEqual([{ id: steer.id, text }]);
  await runtime.resume(id, failed.resumableRunId!);
  const done = await settled(runtime, id);
  expect(done.undelivered).toBeUndefined();
  expect(done.messages.at(-2)?.text).toContain(text);
  await expect(retry()).rejects.toMatchObject(conflict);
  expect(JSON.stringify(requests.at(-1)).split(text)).toHaveLength(2);
});

it('caps concurrent runs, aborts explicitly, and releases the slot for a later submission', async () => {
  const runtime = await open({ maxConcurrentRuns: 1 });
  const a = await runtime.create();
  const b = await runtime.create();
  await runtime.submit(a.id, 'a'.repeat(4096), 'one');
  await expect(runtime.submit(a.id, 'Another message', 'new-request')).rejects.toMatchObject({ status: 409 });
  await expect(runtime.submit(b.id, 'b', 'two')).rejects.toMatchObject({ status: 429 });
  await expect(runtime.configure(a.id, { model: a.model })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.configure(a.id, { thinkingLevel: null })).rejects.toMatchObject({ status: 409 });
  await runtime.stop(a.id);
  expect((await runtime.get(a.id)).status).toBe('stopped');
  await runtime.submit(b.id, 'b', 'two');
  expect((await settled(runtime, b.id)).status).toBe('idle');
});

it('reports a run that its wall-clock deadline ended as a failure, in the chat and in its routine', async () => {
  const clock = manualClock();
  const { wallClockTimer } = routineSchedule;
  using _now = vi.spyOn(Date, 'now').mockImplementation(clock.now);
  // Deadlines and the alarm wait for the test. Pi's short timers save the streaming reply.
  using setTimer = vi.spyOn(routineSchedule, 'wallClockTimer').mockImplementation((callback, delayMs, options) =>
    delayMs < 30_000 ? wallClockTimer(callback, delayMs, options) : clock.setTimer(callback, delayMs));
  const armed = (delay: number) => eventually(() => expect(setTimer.mock.calls.map(([, ms]) => ms)).toContain(delay));
  const replying = () => until(runtime, id, 'partial reply', state => state.partial || undefined);
  const routineNotifier = recordingNotifier();
  const runtime = await open({ runTimeoutMs: 60_000, routineNotifier });
  const { id } = await runtime.create();
  const timerCalls = setTimer.mock.calls.length;
  await runtime.submit(id, 'a'.repeat(4096), 'long');
  expect(setTimer.mock.calls.slice(timerCalls).some(([, delayMs, { background }]) =>
    background && delayMs === 60_000)).toBe(true);
  await replying();
  // A reply that has started gets one more minute.
  await clock.advance(120_000);
  expect(await settled(runtime, id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  // The chat's next message clears the marker, so a run the user stops reports a stop.
  await runtime.submit(id, 'a'.repeat(4096), 'stopped');
  await runtime.stop(id);
  const stopped = await runtime.get(id);
  expect([stopped.status, stopped.error]).toEqual(['stopped', undefined]);
  setTimer.mockClear();
  await runtime.routines.create(id, { name: 'Long', prompt: 'a'.repeat(4096), schedule: onceIn(30_000) });
  await armed(30_000);
  await clock.advance(30_000);
  await armed(60_000);
  await replying();
  await clock.advance(120_000);
  expect(await settled(runtime, id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  await eventually(async () => expect(await runtime.routines.list(id))
    .toMatchObject([{ state: 'finished', revision: 2, lastRun: { status: 'failed', reason: 'time limit reached' } }]));
  await routineNotifier.waitFor();
  expect(routineNotifier.sent[0]).toMatchObject({ name: 'Long', status: 'failed', detail: 'time limit reached' });
});

it('expires every overdue recovered run before restarting any model calls', async () => {
  using alarm = routineAlarm();
  const clock = manualClock();
  const mockResponse = vi.fn(() => fauxAssistantMessage('streaming '.repeat(1200)));
  const options = { clock, runTimeoutMs: 60_000, maxConcurrentRuns: 4, mockResponse };
  let runtime = await open(options);
  const overdue: string[] = [];
  for (let index = 0; index < 2; index++) {
    const { id } = await runtime.create();
    overdue.push(id);
    await runtime.submit(id, 'Long reply', 'reply');
    await until(runtime, id, 'partial reply', state => state.partial || undefined);
  }
  const scheduled = await runtime.create();
  await runtime.routines.create(scheduled.id, { name: 'Long reply', prompt: 'Scheduled reply', schedule: alarm.schedule });
  await alarm.fire();
  await until(runtime, scheduled.id, 'scheduled partial reply', state => state.partial || undefined);
  overdue.push(scheduled.id);
  await clock.advance(45_000);
  const active = await runtime.create();
  await runtime.submit(active.id, 'Fresh reply', 'reply');
  await until(runtime, active.id, 'partial reply', state => state.partial || undefined);
  await runtime.close();
  await clock.advance(20_000);
  mockResponse.mockClear();
  mockResponse.mockImplementation(() => fauxAssistantMessage('Recovered reply.'));
  runtime = await open({ ...options, dataDir: roots[0] });
  for (const id of overdue) {
    expect(await settled(runtime, id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  }
  expect(await runtime.routines.list(scheduled.id)).toMatchObject([
    { state: 'finished', lastRun: { status: 'failed', reason: 'time limit reached' } }
  ]);
  expect(await settled(runtime, active.id)).toMatchObject({ status: 'idle' });
  expect(mockResponse).toHaveBeenCalledTimes(1);
});

it('gives a streaming reply one finishing window and resumes from its saved text and completed tools after a restart', async () => {
  const clock = manualClock();
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  let resumedPrompt = '';
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], agent: agent, workspaceApproval, clock, runTimeoutMs: 120_000,
    mockResponse: ctx => {
      if (!ctx.messages.some(message => message.role === 'toolResult')) {
        return fauxAssistantMessage(fauxToolCall('bash', { command: 'create patch' }), { stopReason: 'toolUse' });
      }
      const users = ctx.messages.filter(message => message.role === 'user');
      if (users.length === 1) return {
        ...fauxAssistantMessage('Here is the patch.\n' + '+more patch text\n'.repeat(1000)),
        pilot: { version: 1, sources: [{ url: 'https://example.org/patch', title: 'External page' }] }
      };
      resumedPrompt = contentText(ctx.messages.findLast(m => m.role === 'assistant')!.content);
      return fauxAssistantMessage('Remaining patch lines.');
    }
  };
  let runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await expect(runtime.resume(id, '1')).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'Make a patch.', 'patch');
  await until(runtime, id, 'partial patch', state => state.partial.includes('Here is the patch.') || undefined);
  await clock.advance(120_000);
  expect((await runtime.get(id)).status).toBe('running');
  await clock.advance(90_000);
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', error: 'time limit reached', resumableRunId: expect.any(String) });
  const partial = failed.messages.at(-1)!.text;
  expect(partial).toContain('Here is the patch.');
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  const run = failed.resumableRunId!;
  expect((await runtime.get(id)).resumableRunId).toBe(run);
  await runtime.configure(id, { archived: true });
  await expect(runtime.resume(id, run)).rejects.toMatchObject({ status: 409 });
  await runtime.configure(id, { archived: false });
  const [first, duplicate] = await Promise.all([runtime.resume(id, run), runtime.resume(id, run)]);
  expect(first).toEqual(duplicate);
  const done = await settled(runtime, id);
  expect(done.status).toBe('idle');
  expect(done.resumableRunId).toBeUndefined();
  expect(done.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['Make a patch.', 'Resume response']);
  expect(done.messages.at(-1)?.text).toBe('Remaining patch lines.');
  expect(resumedPrompt).toContain(partial);
  expect(resumedPrompt).toContain('https://example.org/patch');
  expect(resumedPrompt).not.toContain('External page');
  expect(await runtime.search('resume')).toMatchObject([{ id, snippet: 'Resume response', messageId: done.messages.at(-2)!.id }]);
  expect(await runtime.search('interrupted')).toEqual([]);
  expect(calls).toEqual(['create patch']);
  expect(await runtime.resume(id, run)).toEqual(first);
});

it('runs neither of two tool calls that share an ID', async () => {
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const runtime = await open({ extensions: [extension], agent, workspaceApproval, mockResponse: ctx => {
    const last = lastMessage(ctx);
    if (last?.role !== 'toolResult') {
      return fauxAssistantMessage(['first', 'second', 'other'].map(command =>
        fauxToolCall('bash', { command }, { id: command === 'other' ? 'other' : 'same' })), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Finished.');
  } });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Run them.', 'same-id');
  const { messages } = await settled(runtime, id);
  expect(calls).toEqual(['other']);
  expect(messages.filter(message => message.role === 'tool').map(message => message.failed)).toEqual([true, true, false]);
});

it('warns with time to publish and reserves a resumable final answer after completed tool rounds', async () => {
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], agent: agent, workspaceApproval, maxTurns: 3,
    mockResponse: ctx => {
      const tools = getCurrentTools(ctx.messages);
      const prompt = getCurrentSystemPrompt(ctx.messages);
      const completed = ctx.messages.filter(message => message.role === 'toolResult').length;
      if (contentText(ctx.messages.findLast(message => message.role === 'user')!.content).includes('Continue the previous request')) {
        expect(tools.map(tool => tool.name)).toContain('bash');
        expect(completed).toBe(2);
        return fauxAssistantMessage('Verified the saved result.');
      }
      if (!tools.length) {
        expect(prompt).toContain('Give your final answer now');
        return fauxAssistantMessage('The patch is ready. Tests remain pending.');
      }
      expect(prompt).toContain(completed === 0 ? '2 tool rounds left' : '1 tool round left');
      return fauxAssistantMessage(fauxToolCall('bash', { command: completed === 0 ? 'prepare' : 'publish' }), { stopReason: 'toolUse' });
    }
  };
  let runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Make a patch.', 'patch');
  const closeout = await settled(runtime, id);
  expect(closeout).toMatchObject({ status: 'idle', resumableRunId: expect.any(String) });
  expect(closeout.messages.at(-1)?.text).toContain('Tests remain pending');
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.resume(id, closeout.resumableRunId!);
  const done = await settled(runtime, id);
  expect(done.messages.at(-1)?.text).toBe('Verified the saved result.');
  expect(done.resumableRunId).toBeUndefined();
  expect(calls).toEqual(['prepare', 'publish']);
});

it('tells the model that it repeats itself, and ends the tool rounds when that does not help', async () => {
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const waits = defineExtension({ name: 'test.waits', tools: [defineTool({
    name: 'wait_delegate', description: 'Wait.', parameters: obj({}), replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: 'Still running.' }] })
  })] });
  const told: number[] = [];
  let withoutTools = 0;
  const runtime = await open({ extensions: [extension, waits], agent, workspaceApproval, maxTurns: 50, mockResponse: ({ messages }) => {
    const done = messages.filter(message => message.role === 'toolResult').length;
    if (getCurrentSystemPrompt(messages)!.includes('Your last tool rounds')) told.push(done);
    if (!getCurrentTools(messages).length && ++withoutTools === 2) return fauxAssistantMessage('The file never changes.');
    return fauxAssistantMessage(done < 12 ? fauxToolCall('wait_delegate', {}) : done < 24 ? fauxToolCall('bash', { command: 'next' })
      : fauxToolCall('read', { path: done === 26 ? 'other' : 'same' }), { stopReason: 'toolUse' });
  } });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Watch the file.', 'one');
  const state = await settled(runtime, id);
  expect(state).toMatchObject({ status: 'idle', resumableRunId: expect.any(String) });
  expect(state.messages.at(-1)?.text).toBe('The file never changes.');
  expect(calls).toEqual([...Array<string>(12).fill('next'), 'read same', 'read same', 'read other', ...Array<string>(10).fill('read same')]);
  expect(told).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 30, 31, 32, 33, 34, 35, 36, 37]);
});

it('rejects a disabled host tool after restart', async () => {
  let calls = 0;
  const extension = defineExtension({ name: 'pilot.test', tools: [defineTool({
    name: 'count', description: 'Return the count.', parameters: obj({}),
    execute: async () => { calls++; return { output: [{ type: 'text', text: '42' }] }; }
  })] });
  const agent = { model: 'faux/faux-1', instructions: '' };
  const first = await open({ agent: agent, extensions: [extension] });
  const { id } = await first.create();
  await first.close();
  const second = await open({
    dataDir: roots[0], agent: { ...agent }, extensions: [],
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult')
      ? fauxAssistantMessage('Finished.')
      : fauxAssistantMessage(fauxToolCall('count', {}), { stopReason: 'toolUse' })
  });
  await second.submit(id, 'Call the counter.', 'count');
  const state = await settled(second, id);
  expect(calls).toBe(0);
  expect(state.messages.find(m => m.role === 'tool')).toMatchObject({ failed: true });
});

it('checks tool permission again when Pi wakes an invocation parked before restart', async () => {
  const start = Date.now();
  using now = vi.spyOn(Date, 'now').mockReturnValue(start);
  let woke = false;
  const params = obj({});
  const extension = defineExtension({ name: 'pilot.park', tools: [defineTool<typeof params, never, { ready: boolean }>({
    name: 'park', description: 'Pause before returning.', parameters: params, replay: 'safe',
    async execute(_args, api) {
      if (api.checkpoint) { woke = true; return {}; }
      return { kind: 'sleep', checkpoint: { ready: true }, until: start + 60_000 };
    }
  })] });
  const agent = { model: 'faux/faux-1', instructions: '' };
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], agent: agent, mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult')
      ? fauxAssistantMessage('Finished.') : fauxAssistantMessage(fauxToolCall('park', {}), { stopReason: 'toolUse' })
  };
  const first = await open(options);
  const { id } = await first.create();
  await first.submit(id, 'Start.', 'park');
  let sleeping = false;
  for await (const state of first.watch(id, AbortSignal.timeout(3000))) {
    if (state.liveTools.some(tool => tool.status === 'sleeping')) { sleeping = true; break; }
  }
  expect(sleeping).toBe(true);
  await first.close();
  now.mockReturnValue(start + 60_000);
  const second = await open({ ...options, dataDir: roots[0], extensions: [], agent: { ...agent } });
  const state = await settled(second, id);
  expect(woke).toBe(false);
  expect(state.messages.find(m => m.role === 'tool')).toMatchObject({ failed: true });
});
