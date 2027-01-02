import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { GenerationTask, Harness, defineExtension, defineTool, hook, type ConversationId, type TaskId } from '@earendil-works/pi-durable';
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

it('keeps extension steers marked for replay across a timeout', async () => {
  const { runtime, id, clock } = await retainInputs('steer', ['Keep']);
  await clock.advance(60_000);
  await runtime.close();
  const reopened = await open({ clock, dataDir: roots[0] });
  await reopened.submit(id, 'Fresh', 'next');
  const users = (await settled(reopened, id)).messages.filter(message => message.role === 'user');
  expect(users.map(message => message.text)).toEqual(['Start', 'Keep', 'Fresh']);
});

it('applies an expired deadline when a Pi write places a retained follow-up', async () => {
  const { runtime, id, clock, chat, harness } = await retainInputs('followUp', ['Later']);
  const queued = (await harness.inspect(BACKGROUND_CONTEXT)).submissions.find(item => item.status === 'queued')!;
  expect((await runtime.get(id)).steering?.queued).toEqual([]);
  await expect(runtime.removeSteer(id, String(queued.id))).rejects.toMatchObject({ status: 409 });
  await runtime.stop(id);
  await clock.advance(60_000);
  await chat.submit({ type: 'write', entry: { kind: 'test.write', model: [] } }, BACKGROUND_CONTEXT);
  await until(runtime, id, 'timeout', state => state.status === 'failed' ? state : undefined);
  expect((await runtime.get(id)).error).toBe('time limit reached');
});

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

it.each(['live', 'recovered'])('expires a %s routine queued behind a retained Pi follow-up', async mode => {
  const { runtime, id, clock, chat, routineNotifier } = await queueRoutine();
  if (mode === 'recovered') await runtime.close();
  await clock.advance(60_000);
  if (mode === 'live') {
    expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
    // Closing between the send and its confirmation deliberately leaves an unconfirmed delivery.
    await eventually(async () => {
      const tasks = await chat.commit(tx => tx.scanTasks({ conversationId: chat.id, kind: 'pilot.routine-notification' }, 2), BACKGROUND_CONTEXT);
      expect(tasks.items).toMatchObject([{ state: { status: 'terminal', outcome: { status: 'completed' } } }]);
    });
    await runtime.close();
  }
  const reopened = await open({ clock, routineNotifier, dataDir: roots[0] });
  expect(await settled(reopened, id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  expect.soft((await reopened.routines.list(id))[0].lastRun).toMatchObject({ status: 'failed', reason: 'time limit reached' });
  expect.soft((await reopened.activity()).unread).toMatchObject([{ id, failures: [expect.any(String)] }]);
  const [notice] = await routineNotifier.waitFor();
  expect(notice).toMatchObject({ name: 'Due', status: 'failed', detail: 'time limit reached' });
  expect(notice).not.toHaveProperty('startedAt');
  await reopened.submit(id, 'Fresh', 'new');
  const users = (await settled(reopened, id)).messages.filter(message => message.role === 'user');
  expect(users.map(message => message.text)).toEqual(['Start', 'Earlier', 'Later', 'Fresh']);
});

it('reports a stop before a queued routine starts', async () => {
  const { runtime, id, routineNotifier } = await queueRoutine();
  await runtime.stop(id);
  const [notice] = await routineNotifier.waitFor();
  expect(notice).toMatchObject({ name: 'Due', status: 'stopped', detail: '' });
  expect(notice).not.toHaveProperty('startedAt');
});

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

it.each(['a later send', 'a Pi write'])('withdraws a queued routine on targeted Stop before %s can start it', async trigger => {
  const start = Date.parse('2027-01-01T00:00Z');
  using now = vi.spyOn(Date, 'now').mockReturnValue(start);
  using opening = vi.spyOn(Harness, 'open');
  const { options, calls } = switchingFixture();
  let runtime = await open(options);
  const { id } = await runtime.create({ location: 'docker', yolo: false });
  const harness: Harness = await opening.mock.results[0].value;
  const chat = await harness.conversation(Number(id) as ConversationId, BACKGROUND_CONTEXT);
  await runtime.submit(id, 'Start', 'first');
  const retained = trigger === 'a Pi write' ? ['Earlier'] : ['Earlier', 'Later'];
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
  const reopened: Harness = await opening.mock.results[1].value;
  const conversation = await reopened.conversation(chat!.id, BACKGROUND_CONTEXT);
  const runId = (await runtime.get(id)).runId!;
  // A background summary admits a model-visible write independently of Pilot's admission queue.
  const write = trigger === 'a Pi write' && reopened.waitForTask(Number(runId) as TaskId, BACKGROUND_CONTEXT)
    .then(() => conversation!.submit({ type: 'write', entry: { kind: 'test.summary', model: [] } }, BACKGROUND_CONTEXT));
  await Promise.all([write, runtime.stop(id, runId)]);
  expect.soft((await runtime.routines.list(id))[0].lastRun).toMatchObject({ status: 'stopped' });

  await runtime.configure(id, { location: 'local', project: 'Example' });
  await runtime.configure(id, { yolo: true });
  await runtime.submit(id, 'Fresh', 'new');
  const users = (await settled(runtime, id)).messages.filter(message => message.role === 'user');
  expect.soft(calls).toEqual([...retained.slice(1), 'Fresh']);
  expect(users.map(message => message.text)).toEqual(['Start', ...retained, 'Fresh']);
});

it.each(['tool round', 'request to finish'])('stops a response whose %s has started another step since the user saw it', async kind => {
  const { extension, agent } = workspaceTool();
  const release = Promise.withResolvers<void>(), advanced = Promise.withResolvers<void>();
  let requests = 0;
  using opening = vi.spyOn(Harness, 'open');
  const runtime = await open({ extensions: [extension], agent, mockResponse: async (_ctx, request) => {
    if (++requests === 1) {
      await release.promise;
      return kind === 'tool round' ? fauxAssistantMessage(fauxToolCall('read', { path: 'log' }), { stopReason: 'toolUse' }) : fauxAssistantMessage('');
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

it('leaves a reply alone when Stop names a step of another chat that started between two of its own', async () => {
  const { extension, agent } = workspaceTool();
  const release = Promise.withResolvers<void>(), advanced = Promise.withResolvers<void>();
  const runtime = await open({ extensions: [extension], agent, mockResponse: async ({ messages }, request) => {
    if (inputText(messages.findLast(message => message.role === 'user')) === 'First chat') {
      if (messages.at(-1)?.role !== 'toolResult') {
        await release.promise;
        return fauxAssistantMessage(fauxToolCall('read', { path: 'log' }), { stopReason: 'toolUse' });
      }
      advanced.resolve();
    }
    await waitForAbort(request?.signal);
    return fauxAssistantMessage('Too late.');
  } });
  const [first, second] = [await runtime.create(), await runtime.create()];
  await runtime.submit(first.id, 'First chat', 'one');
  await runtime.submit(second.id, 'Second chat', 'two');
  release.resolve();
  await advanced.promise;
  const [{ runId, responseId }, other] = [await runtime.get(first.id), await runtime.get(second.id)];
  expect(Number(other.runId)).toBeGreaterThan(Number(responseId));
  expect(Number(other.runId)).toBeLessThan(Number(runId));
  await runtime.stop(first.id, other.runId);
  for (const { id } of [first, second]) {
    expect(await runtime.get(id)).toMatchObject({ status: 'running' });
    await runtime.stop(id);
  }
});

it('withdraws inputs with the abort mark and leaves a successor and its queue alone', async () => {
  const { runtime, id, harness, chat } = await retainInputs('followUp', ['Keep']);
  const runId = (await runtime.get(id)).runId!;
  const steer = await chat.submit({ type: 'input', content: 'Discard', whenBusy: 'steer' }, BACKGROUND_CONTEXT);
  const write = await chat.submit({ type: 'write', entry: { kind: 'test.write', model: [] } }, BACKGROUND_CONTEXT);
  let atomic = false;
  const observer = harness.observeCommits({
    advance({ changes }) {
      if (changes.some(c => c.type === 'submission' && c.value.id === steer.id && c.value.status === 'unanswered' && c.value.reason === 'aborted')) {
        atomic = changes.some(c => c.type === 'task' && String(c.value.id) === runId && c.value.abortRequested && c.value.state.status !== 'terminal');
      }
    },
    end() {}
  });
  const stopped = harness.waitForTask(Number(runId) as TaskId, BACKGROUND_CONTEXT);
  const stopping = runtime.stop(id, runId);
  await stopped;
  observer.detach();
  // The retained input starts a new run and this submission queues behind it.
  const next = await chat.submit({ type: 'input', content: 'New' }, BACKGROUND_CONTEXT);
  await Promise.all([stopping, runtime.stop(id, runId)]);
  expect(atomic).toBe(true);
  expect(await write.status(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' });
  expect(await next.status(BACKGROUND_CONTEXT)).toMatchObject({ status: 'queued' });
  expect(await runtime.get(id)).toMatchObject({ status: 'running', messages: [{ text: 'Start' }, { text: 'Keep' }] });
});

it.each(['plain text', 'attachments'])('replays %s queued behind a retained Pi follow-up', async kind => {
  let { runtime, id } = await retainInputs('followUp', ['Earlier']);
  await runtime.stop(id);
  const upload = { id: 'doc', name: 'doc.pdf', mimeType: 'application/pdf', parts: [{ type: 'text' as const, text: 'Page' }] };
  const prepare = vi.fn(async () => [upload]);
  const note = { name: 'note.txt', text: 'Note' };
  const batch = kind === 'attachments' ? { attachments: [upload.id, note], prepare } : undefined;
  const send = () => runtime.submit(id, 'Fresh', 'new', batch);
  const receipt = await send();
  expect(receipt).not.toHaveProperty('messageId');
  expect(await send()).toEqual(receipt);
  await expect(runtime.submit(id, 'Changed', 'new', batch)).rejects.toMatchObject({ status: 409 });
  if (batch) {
    await expect(runtime.submit(id, 'Fresh', 'new', { attachments: ['other', note], prepare })).rejects.toMatchObject({ status: 409 });
    await expect(runtime.submit(id, 'Fresh', 'new', { attachments: [upload.id, { ...note, text: 'Changed' }], prepare })).rejects.toMatchObject({ status: 409 });
  }

  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  const users = (await settled(runtime, id)).messages.filter(message => message.role === 'user');
  expect(users.map(message => message.text)).toEqual(['Start', 'Earlier', 'Fresh']);
  expect(await send()).toEqual({ ...receipt, messageId: users[2].id });
  expect(prepare).toHaveBeenCalledTimes(batch ? 1 : 0);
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
  const runtime = await open({ extensions: [extension], toolStopMs: 50, ownerNotifier: { destination: 'test', send },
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
  await delay(50);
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

it.each(['model error', 'turn limit', 'time limit reached'])('shows steering that a run did not read before its %s, and sends it on Resume', async error => {
  const clock = manualClock();
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const { extension, agent } = workspaceTool();
  const requests: (readonly Message[])[] = [];
  const options: Partial<RuntimeOptions> = { clock, extensions: [extension], agent, maxTurns: error === 'turn limit' ? 1 : 20 };
  let runtime = await open({ ...options, mockResponse: async ({ messages }) => {
    if (requests.push(messages) > 1) return fauxAssistantMessage('Done.');
    started.resolve();
    if (error === 'time limit reached') return fauxAssistantMessage(fauxToolCall('bash', { command: 'slow' }), { stopReason: 'toolUse' });
    await release.promise;
    return error === 'turn limit' ? fauxAssistantMessage(fauxToolCall('read', { path: 'log' }), { stopReason: 'toolUse' })
      : fauxAssistantMessage('Partial', { stopReason: 'error', errorMessage: 'terminated' });
  } });
  const { id } = await runtime.create();
  const { id: steerId } = await runtime.submit(id, 'Deploy it.', 'one');
  await started.promise;
  if (error === 'time limit reached') await running(runtime, id);
  const text = 'Only touch staging.';
  const steer = await runtime.submit(id, text, 'two', { steerId });
  const extra = await runtime.submit(id, 'Dismiss this.', 'three', { steerId, followUp: true });
  if (error === 'time limit reached') await clock.advance(1_200_000);
  release.resolve();
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', error });
  expect(failed.undelivered).toEqual([{ id: steer.id, text }, { id: extra.id, text: 'Dismiss this.' }]);
  const retry = () => runtime.submit(id, text, 'two', { steerId });
  const conflict = { status: 409, code: 'submission_conflict', message: expect.stringContaining('Check the chat and any undelivered messages') };
  await expect(retry()).rejects.toMatchObject(conflict);
  await runtime.removeSteer(id, extra.id);
  await expect(runtime.removeSteer(id, extra.id)).rejects.toMatchObject({ status: 409 });
  await runtime.close();

  runtime = await open({ ...options, dataDir: roots[0], mockResponse: ({ messages }) => { requests.push(messages); return fauxAssistantMessage('Done.'); } });
  expect((await runtime.get(id)).undelivered).toEqual([{ id: steer.id, text }]);
  await runtime.resume(id, failed.resumableRunId!);
  const done = await settled(runtime, id);
  expect(done.undelivered).toBeUndefined();
  expect(done.messages.at(-2)?.text).toContain(text);
  await expect(retry()).rejects.toMatchObject(conflict);
  expect(JSON.stringify(requests.at(-1)).split(text)).toHaveLength(2);
});

it('keeps undelivered steering through a routine run and drops it on the next message or after Stop', async () => {
  using alarm = routineAlarm();
  let reply = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const runtime = await open({ mockResponse: (_ctx, options) => Promise.race([reply.promise,
    waitForAbort(options?.signal).then(() => fauxAssistantMessage(''))]) });
  const { id } = await runtime.create();
  async function steer(request: string) {
    reply = Promise.withResolvers();
    const { id: steerId } = await runtime.submit(id, 'Start.', request);
    await runtime.submit(id, 'Skip the docs.', request + '-steer', { steerId });
  }
  await steer('failed');
  reply.resolve(fauxAssistantMessage('Partial', { stopReason: 'error', errorMessage: 'terminated' }));
  const { undelivered } = await settled(runtime, id);
  expect(undelivered).toMatchObject([{ text: 'Skip the docs.' }]);
  reply = Promise.withResolvers();
  reply.resolve(fauxAssistantMessage('Scheduled report.'));
  await runtime.routines.create(id, { name: 'Report', prompt: 'Report.', schedule: alarm.schedule });
  await alarm.fire();
  const reported = await until(runtime, id, 'routine reply', state =>
    state.status === 'idle' && state.messages.at(-1)?.text === 'Scheduled report.' ? state : undefined);
  expect(reported.undelivered).toEqual([{ ...undelivered![0], earlier: true }]);

  await steer('stopped');
  expect((await runtime.get(id)).undelivered).toBeUndefined();
  await runtime.stop(id);
  const stopped = await runtime.get(id);
  expect(stopped).toMatchObject({ status: 'stopped', unanswered: true });
  expect(stopped.undelivered).toBeUndefined();
  reply.resolve(fauxAssistantMessage('Done.'));
  await runtime.resume(id, stopped.resumableRunId!);
  expect((await settled(runtime, id)).messages.at(-2)?.text).toBe('Try again');
});

it('never sends steering of an earlier run when a later one is resumed', async () => {
  using alarm = routineAlarm();
  const requests: (readonly Message[])[] = [];
  let reply = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const fail = () => reply.resolve(fauxAssistantMessage('Partial', { stopReason: 'error', errorMessage: 'terminated' }));
  const runtime = await open({ mockResponse: ({ messages }) => { requests.push(messages); return reply.promise; } });
  const { id } = await runtime.create();
  const { id: steerId } = await runtime.submit(id, 'Choose a size.', 'one');
  const steer = await runtime.submit(id, 'Medium', 'two', { steerId });
  fail();
  expect((await settled(runtime, id)).undelivered).toEqual([{ id: steer.id, text: 'Medium' }]);
  await runtime.routines.create(id, { name: 'Trains', prompt: 'Fetch the timetable.', schedule: alarm.schedule });
  await alarm.fire();
  const scheduled = await until(runtime, id, 'failed routine', state =>
    state.status === 'failed' && requests.length === 2 ? state : undefined);
  const undelivered = [{ id: steer.id, text: 'Medium', earlier: true }];
  expect(scheduled.undelivered).toEqual(undelivered);
  reply = Promise.withResolvers();
  await runtime.resume(id, scheduled.resumableRunId!);
  expect((await runtime.get(id)).undelivered).toEqual(undelivered);
  reply.resolve(fauxAssistantMessage('The 9:05 is on time.'));
  const done = await settled(runtime, id);
  expect(JSON.stringify(requests)).not.toContain('Medium');
  expect(done.undelivered).toEqual(undelivered);
  await runtime.removeSteer(id, steer.id);
  expect((await runtime.get(id)).undelivered).toBeUndefined();
});

it('withdraws queued steering when Stop interrupts an afterRun hook after the answer was saved', async () => {
  const answer = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  let hold = true;
  const extension = defineExtension({ name: 'test.after', hooks: [hook(GenerationTask, {
    async afterRun(_run, _api, ctx) {
      if (!hold) return;
      hold = false;
      saved.resolve();
      await waitForAbort(ctx.abortSignal);
      return undefined;
    }
  })] });
  const runtime = await open({ extensions: [extension], mockResponse: async () => {
    await answer.promise;
    return fauxAssistantMessage('Done.');
  } });
  const { id } = await runtime.create();
  const first = await runtime.submit(id, 'Start', 'first');
  const steer = () => runtime.submit(id, 'Leftover', 'two', { steerId: first.id });
  try { await steer(); } finally { answer.resolve(); }
  await saved.promise;
  await runtime.stop(id, (await runtime.get(id)).runId!);
  expect((await runtime.get(id)).messages.at(-1)?.text).toBe('Done.');
  await expect(steer()).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'Fresh', 'three');
  expect((await settled(runtime, id)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['Start', 'Fresh']);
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


it('inherits agent effort at creation and allows an explicit provider default', async () => {
  const agent = { model: 'faux/faux-1', instructions: '', thinkingLevel: 'off' as const };
  const runtime = await open({ agent: agent });
  expect(runtime.agent.thinkingLevel).toBe('off');
  expect((await runtime.create()).thinkingLevel).toBe('off');
  const chosen = await runtime.create({ thinkingLevel: null });
  expect(chosen.thinkingLevel).toBeNull();

});

it('reports each conversation’s own settings when a routine continues a child after an effort change', async () => {
  using alarm = routineAlarm();
  const prompts = new Map<string, string>();
  let child = '';
  const runtime = await open({ delegationEnabled: true, mockResponse: ctx => {
    const task = inputText(ctx.messages.findLast(message => message.role === 'user'));
    prompts.set(task, getCurrentSystemPrompt(ctx.messages));
    if (lastMessage(ctx)?.role !== 'toolResult') {
      if (task === 'Start') return fauxAssistantMessage(fauxToolCall('delegate', { task: 'First pass' }), { stopReason: 'toolUse' });
      if (task === 'Follow up') return fauxAssistantMessage(fauxToolCall('continue_delegate', { id: child, task: 'Second pass' }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Done.');
  } });
  const { id } = await runtime.create({ thinkingLevel: 'off' });
  await runtime.submit(id, 'Start', 'start');
  child = await until(runtime, id, 'first child completion', s => s.status === 'idle' && s.delegations?.[0].status === 'completed'
    ? s.delegations[0].conversationId : undefined);
  await runtime.configure(id, { thinkingLevel: null });
  await runtime.routines.create(id, { name: 'Review', prompt: 'Follow up', schedule: alarm.schedule });
  await alarm.fire();
  await vi.waitFor(() => expect(prompts.has('Second pass')).toBe(true), { timeout: 5000 });
  expect(prompts.get('Follow up')).toContain('faux/faux-1 with thinking set to Auto');
  for (const task of ['First pass', 'Second pass']) expect(prompts.get(task)).toContain('faux/faux-1 with thinking set to off');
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

it.each(['parent', 'worker'] as const)('expires a recovered %s without ending the other conversation’s budget', async expired => {
  const clock = manualClock();
  const mockResponse = vi.fn<NonNullable<RuntimeOptions['mockResponse']>>(ctx => {
    if (inputText(ctx.messages.findLast(message => message.role === 'user')) === 'Parent'
        && !ctx.messages.some(message => message.role === 'toolResult')) {
      return fauxAssistantMessage(fauxToolCall('delegate', { task: 'Worker' }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('streaming '.repeat(1200));
  });
  const options = {
    clock, delegationEnabled: true, runTimeoutMs: expired === 'parent' ? 60_000 : 120_000,
    workerTimeoutMs: expired === 'worker' ? 60_000 : 120_000, mockResponse
  };
  let runtime = await open(options);
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'Parent', 'parent');
  const worker = await until(runtime, parent.id, 'worker', state => state.delegations?.[0]?.conversationId);
  for (const id of [parent.id, worker]) await until(runtime, id, 'partial reply', state => state.partial || undefined);
  await runtime.close();
  await clock.advance(65_000);
  mockResponse.mockClear();
  mockResponse.mockImplementation(() => fauxAssistantMessage('Recovered reply.'));
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await settled(runtime, expired === 'parent' ? parent.id : worker))
    .toMatchObject({ status: 'failed', error: 'time limit reached' });
  expect(await settled(runtime, expired === 'parent' ? worker : parent.id)).toMatchObject({ status: 'idle' });
  expect(mockResponse).toHaveBeenCalledTimes(1);
});

it('allows project work past twenty minutes and gives a resumed run its own bounded budget', async () => {
  const clock = manualClock();
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const runtime = await open({
    extensions: [extension], agent, workspaceApproval, clock,
    mockResponse: ctx => fauxAssistantMessage(ctx.messages.some(message => message.role === 'toolResult')
      ? fauxToolCall('bash', { command: 'slow' })
      : fauxToolCall('read', { path: 'notes' }), { stopReason: 'toolUse' })
  });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Check notes', 'notes');
  expect((await running(runtime, id)).startedAt).toEqual(expect.any(Number));
  await clock.advance(20 * 60_000);
  expect((await runtime.get(id)).status).toBe('running');
  await clock.advance(20 * 60_000);
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ error: 'time limit reached', resumableRunId: expect.any(String) });
  await runtime.resume(id, failed.resumableRunId!);
  await running(runtime, id);
  await clock.advance(40 * 60_000 - 1);
  expect((await runtime.get(id)).status).toBe('running');
  await clock.advance(1);
  expect(await settled(runtime, id)).toMatchObject({ error: 'time limit reached' });
  expect(calls).toEqual(['read notes', 'slow', 'slow']);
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

it('blocks tools requested in a forced final answer and invalidates the resume button after another input', async () => {
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const runtime = await open({
    extensions: [extension], agent: agent, workspaceApproval, maxTurns: 2,
    mockResponse: ctx => {
      const user = ctx.messages.findLast(message => message.role === 'user');
      if (inputText(user) === 'Done') return fauxAssistantMessage('Done.');
      return fauxAssistantMessage(fauxToolCall('bash', { command: 'work' }), { stopReason: 'toolUse' });
    }
  });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Work', 'work');
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', error: 'turn limit', resumableRunId: expect.any(String) });
  expect(calls).toEqual(['work']);
  await runtime.submit(id, 'Done', 'other');
  expect((await settled(runtime, id)).resumableRunId).toBeUndefined();
  await expect(runtime.resume(id, failed.resumableRunId!)).rejects.toMatchObject({ status: 409 });
});

it('resumes an exhausted one-round tool budget from its saved tool result', async () => {
  const { extension, agent, workspaceApproval, calls } = workspaceTool();
  const runtime = await open({ extensions: [extension], agent: agent, workspaceApproval, maxTurns: 1,
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult') ? fauxAssistantMessage('Resumed.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'prepare' }), { stopReason: 'toolUse' }) });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Prepare', 'one');
  const failed = await settled(runtime, id);
  expect(failed.error).toBe('turn limit');
  await runtime.resume(id, failed.resumableRunId!);
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Resumed.');
  expect(calls).toEqual(['prepare']);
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
