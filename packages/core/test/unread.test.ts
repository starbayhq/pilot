import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import type { Context } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import type { DirectMessenger, PilotRuntime, RoutineNotifier } from '../src/index.ts';
import { withSearchMetadata } from '../src/search-metadata.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import { runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false });
// The model also gets the time of each request.
const prompt = ({ messages }: Context) => contentText(messages.findLast(message => message.role === 'user')?.content ?? '')
  .replace(/^<pilot_request_time>.*\n/, '');

async function run(runtime: PilotRuntime, title: string, text = title) {
  const { id } = await runtime.create({ title });
  await runtime.submit(id, text, title);
  return settled(runtime, id);
}
async function unread(runtime: PilotRuntime) {
  return (await runtime.activity()).unread.map(({ title, failures }) => failures ? title + ' failed' : title);
}
const last = ({ id, messages }: Awaited<ReturnType<typeof settled>>) => ({ id, messageId: messages.at(-1)!.id });

it('lists replies and failures that no browser saw, also after a restart', async () => {
  const mockResponse = async (ctx: Context) => {
    if (prompt(ctx) !== 'Fail') return fauxAssistantMessage('Done.');
    return ctx.messages.at(-1)!.role === 'toolResult' ? fauxAssistantMessage('Half', { stopReason: 'error', errorMessage: 'invalid_request_error' })
      : fauxAssistantMessage(fauxToolCall('clock', {}), { stopReason: 'toolUse' });
  };
  let runtime = await open({ mockResponse });
  await runtime.create({ title: 'Empty' });
  const report = await run(runtime, 'Report');
  const broken = await run(runtime, 'Broken', 'Fail');
  expect(broken.status).toBe('failed');
  await runtime.close();
  runtime = await open({ dataDir: roots[0], mockResponse });
  const { unread: rows } = await runtime.activity();
  expect(rows).toMatchObject([{ ...last(broken), title: 'Broken', failures: [last(broken).messageId], archived: false }, { ...last(report), title: 'Report' }]);
  expect(rows[1]).not.toHaveProperty('failures');

  // What the reply did before it failed does not say how it went.
  await runtime.read([last(report), { id: broken.id, messageId: broken.messages.at(-2)!.id }]);
  expect(await unread(runtime)).toEqual(['Broken failed']);
  // A new prompt replaces the failure with its own result.
  await runtime.submit(broken.id, 'Again', 'again');
  await settled(runtime, broken.id);
  expect(await unread(runtime)).toEqual(['Broken']);
});

it('counts a reply that Pilot finishes after a restart', async () => {
  const started = Promise.withResolvers<void>();
  let runtime = await open({ mockResponse: (_ctx, options) => new Promise((_, reject) => {
    started.resolve();
    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason));
  }) });
  const { id } = await runtime.create({ title: 'Long' });
  await runtime.submit(id, 'Work', 'work');
  await started.promise;
  expect(await unread(runtime)).toEqual([]);
  await runtime.close();
  runtime = await open({ dataDir: roots[0], mockResponse: () => fauxAssistantMessage('Done.') });
  await settled(runtime, id);
  expect(await unread(runtime)).toEqual(['Long']);
});

it('keeps a result that arrived after the messages a device showed', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Done.') });
  const first = await run(runtime, 'Report');
  await runtime.submit(first.id, 'More', 'more');
  const second = await settled(runtime, first.id);
  await runtime.read([last(first)]);
  expect(await unread(runtime)).toEqual(['Report']);
  // Two devices can report the same reply, and one can lag behind.
  await runtime.read([last(second), last(first), { id: '999999', messageId: '999999.0' }]);
  expect(await unread(runtime)).toEqual([]);
  await runtime.submit(first.id, 'Even more', 'even');
  await settled(runtime, first.id);
  await runtime.read([last(second)]);
  expect(await unread(runtime)).toEqual(['Report']);
});

it('leaves out a stopped reply but lists one that reached its time limit', async () => {
  const clock = manualClock();
  const calls: PromiseWithResolvers<void>[] = [Promise.withResolvers(), Promise.withResolvers()];
  let started = 0;
  const runtime = await open({ clock, runTimeoutMs: 60_000, mockResponse: (_ctx, options) => new Promise((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason));
    calls[started++].resolve();
  }) });
  const { id } = await runtime.create({ title: 'Report' });
  await runtime.submit(id, 'Stop me', 'stop');
  await calls[0].promise;
  await runtime.stop(id);
  expect((await settled(runtime, id)).status).toBe('stopped');
  expect(await unread(runtime)).toEqual([]);
  await runtime.submit(id, 'Take too long', 'slow');
  await calls[1].promise;
  await clock.advance(60_000);
  expect((await settled(runtime, id)).status).toBe('failed');
  expect(await unread(runtime)).toEqual(['Report failed']);
});

it('treats archiving as reading, unless the chat is back before its reply ends', async () => {
  const release = Promise.withResolvers<void>();
  const runtime = await open({ mockResponse: async ctx => {
    if (prompt(ctx) === 'Wait') await release.promise;
    return fauxAssistantMessage('Done.');
  } });
  for (const asked of [true, false]) {
    const { id } = await run(runtime, 'Report');
    if (asked) expect(await unread(runtime)).toEqual(['Report']);
    for (const archived of [true, false]) await runtime.configureSummary(id, { archived });
    expect(await unread(runtime)).toEqual([]);
  }
  const busy: string[] = [];
  for (const title of ['Restored', 'Archived']) {
    busy.push((await runtime.create({ title })).id);
    await runtime.submit(busy.at(-1)!, 'Wait', title);
    await runtime.configureSummary(busy.at(-1)!, { archived: true });
  }
  await runtime.configureSummary(busy[0], { archived: false });
  release.resolve();
  for (const chat of busy) await settled(runtime, chat);
  expect(await unread(runtime)).toEqual(['Restored']);
});

it('keeps Telegram replies out, since the owner gets them there, and lists only what the owner asked here', async () => {
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const directMessenger = { destination: 'test', send };
  const runtime = await open({ directMessenger, mockResponse: () => fauxAssistantMessage('Hello.') });
  await runtime.receiveDirectMessage(1, 'Hi');
  const [{ id }] = await runtime.list();
  await settled(runtime, id);
  expect(await unread(runtime)).toEqual([]);
  await runtime.submit(id, 'And here?', 'web');
  const web = await settled(runtime, id);
  await runtime.receiveDirectMessage(2, 'Back again');
  await settled(runtime, id);
  expect((await runtime.activity()).unread).toMatchObject([{ title: 'Telegram', ...last(web) }]);
  await runtime.read([last(web)]);
  expect(await unread(runtime)).toEqual([]);

  // Nobody got these: one that Telegram did not confirm, and one for an account that is gone. The chat says so.
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  send.mockRejectedValueOnce(new Error('No answer.'));
  for (const [message, destination] of [[3, 'test'], [4, 'other']] as const) {
    await runtime.receiveDirectMessage(message, 'Again');
    directMessenger.destination = destination;
    await vi.waitFor(async () => expect((await runtime.activity()).unread).toHaveLength(1));
    const report = await runtime.get(id);
    expect(report.messages.slice(-2)).toMatchObject([{ text: 'Hello.' }, { role: 'system', failed: true, text: 'One of Pilot’s messages may not have reached Telegram.' }]);
    expect((await runtime.activity()).unread).toMatchObject([{ failures: [last(report).messageId] }]);
    await runtime.read([last(report)]);
  }
  expect(send).toHaveBeenCalledTimes(3);
});

it('lists a question as asking even after it was read', async () => {
  const call = fauxToolCall('ask_user', { questions: [{ question: 'Which format?', options: [] }] });
  const runtime = await open({ mockResponse: ctx => prompt(ctx) === 'Stop' ? fauxAssistantMessage(call)
    : fauxAssistantMessage([fauxText('One thing first.'), call], { stopReason: 'toolUse' }) });
  const { id } = await runtime.create({ title: 'Plan' });
  await runtime.submit(id, 'Plan it', 'plan', { allowQuestions: true });
  const state = await settled(runtime, id);
  expect(await runtime.activity()).toMatchObject({ asking: [{ id }], unread: [last(state)] });
  await runtime.read([last(state)]);
  expect(await runtime.activity()).toMatchObject({ asking: [{ id }], unread: [] });
  // Some models end a reply with the call, which then never runs. The chat shows no message for it.
  const stopped = await run(runtime, 'Stop');
  await runtime.read([last(stopped)]);
  expect(await unread(runtime)).toEqual([]);
});

it.each(['here', 'by Telegram'])('leaves out a reply that ended in the archive, also if the chat is restored %s before anybody asks for the list', async how => {
  let release = Promise.withResolvers<void>();
  const runtime = await open({ directMessenger: { destination: 'test', send: async () => {} }, mockResponse: async ctx => {
    if (prompt(ctx) === 'Wait') await release.promise;
    return fauxAssistantMessage('Done.');
  } });
  await runtime.receiveDirectMessage(1, 'Hi');
  const [{ id }] = await runtime.list();
  await settled(runtime, id);
  await runtime.submit(id, 'Wait', 'wait');
  await runtime.configureSummary(id, { archived: true });
  release.resolve();
  await settled(runtime, id);
  if (how === 'here') await runtime.configureSummary(id, { archived: false });
  else await runtime.receiveDirectMessage(2, 'Back again');
  expect(await runtime.list()).toMatchObject([{ id, archived: false }]);
  expect(await unread(runtime)).toEqual([]);
});

it('finds a reply without loading its prompt', async () => {
  const mockResponse = () => fauxAssistantMessage('Done.');
  let runtime = await open({ mockResponse });
  const { id } = await run(runtime, 'Report');
  await runtime.submit(id, 'A prompt as large as an image', 'large');
  await settled(runtime, id);
  // Pi knows less about a chat that nobody has used since a restart.
  await runtime.close();
  runtime = await open({ dataDir: roots[0], mockResponse });
  const parse = vi.spyOn(JSON, 'parse');
  try {
    expect(await unread(runtime)).toEqual(['Report']);
    expect(parse.mock.calls.filter(([text]) => String(text).includes('as large as an image'))).toEqual([]);
  } finally { parse.mockRestore(); }
});

it('keeps every reply and failure of a chat until it was on screen', async () => {
  let failing = false;
  const runtime = await open({ mockResponse: () => failing
    ? fauxAssistantMessage('Half', { stopReason: 'error', errorMessage: 'invalid_request_error' }) : fauxAssistantMessage('On time.') });
  const { id } = await runtime.create({ title: 'Trains' });
  const schedule = { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } as const;
  const routine = await runtime.routines.create(id, { name: 'Morning', prompt: 'Check the trains.', schedule });
  const ends: string[] = [];
  for (failing of [false, false, true, true, false]) {
    await runtime.routines.run(id, routine.id);
    ends.push(last(await settled(runtime, id)).messageId);
  }
  const [one, two, broken, again, three] = ends;
  const listed = async () => (await runtime.activity()).unread.map(({ messageId, replies, failures }) => ({ messageId, replies, failures }));
  expect(await listed()).toEqual([{ messageId: three, replies: [one, two, three], failures: [broken, again] }]);
  await runtime.read([{ id, messageId: one }, { id, messageId: again }]);
  expect(await listed()).toEqual([{ messageId: three, replies: [two, three], failures: [broken] }]);
  // The chat opens at its end, with the others out of sight.
  await runtime.read([{ id, messageId: three }]);
  expect(await listed()).toEqual([{ messageId: broken, replies: [two], failures: [broken] }]);
  await runtime.submit(id, 'Thanks', 'thanks');
  const reply = last(await settled(runtime, id)).messageId;
  expect(await listed()).toEqual([{ messageId: reply, replies: [reply] }]);
});

it('lists a cut-off routine reply as failed, as its routine does', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Two trains', { stopReason: 'length' }) });
  const { id } = await runtime.create({ title: 'Trains' });
  const schedule = { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } as const;
  const routine = await runtime.routines.create(id, { name: 'Morning', prompt: 'Check the trains.', schedule });
  await runtime.routines.run(id, routine.id);
  await settled(runtime, id);
  expect(await runtime.routines.list(id)).toMatchObject([{ lastRun: { status: 'failed' } }]);
  expect(await unread(runtime)).toEqual(['Trains failed']);
  // In a chat the owner sees the cut and can resume the reply.
  await runtime.submit(id, 'Go on', 'more');
  await settled(runtime, id);
  expect(await unread(runtime)).toEqual(['Trains']);
});

it('keeps the newest hundred results, and rather a failure than a reply', async () => {
  const release = Promise.withResolvers<void>();
  const runtime = await open({ mockResponse: async ctx => {
    if (prompt(ctx) === 'Fail') return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid_request_error' });
    if (prompt(ctx) === 'Wait') await release.promise;
    return fauxAssistantMessage('Done.');
  } });
  await run(runtime, 'Broken', 'Fail');
  const slow = await runtime.create({ title: 'Slow' });
  await runtime.submit(slow.id, 'Wait', 'slow');
  for (let i = 0; i <= 100; i++) {
    await run(runtime, String(i));
    if (i === 50) await unread(runtime);
  }
  release.resolve();
  await settled(runtime, slow.id);
  const titles = await unread(runtime);
  expect(titles).toHaveLength(100);
  expect([titles[0], titles[1], titles.at(-2), titles.at(-1)]).toEqual(['Slow', '100', '3', 'Broken failed']);
  // What did not fit does not come up once the others are read.
  await runtime.read((await runtime.activity()).unread.map(({ id, messageId }) => ({ id, messageId })));
  expect(await unread(runtime)).toEqual([]);
}, 30_000);

it('returns the routine it ran, whatever another device does to it meanwhile', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Done.') });
  const { id } = await runtime.create();
  const schedule = { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } as const;
  const routine = await runtime.routines.create(id, { name: 'Morning', prompt: 'Check the trains.', schedule });
  const [ran] = await Promise.all([runtime.routines.run(id, routine.id), runtime.routines.remove(id, routine.id)]);
  expect(ran).toMatchObject({ id: routine.id, name: 'Morning', lastRun: { scheduledAt: expect.any(Number) } });
  expect((await settled(runtime, id)).messages.map(message => message.text)).toEqual(['Check the trains.', 'Done.']);
});

it('runs a routine now in the very millisecond it is due, and once more on schedule', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Done.') });
  const { id } = await runtime.create();
  const at = Date.now() + 600;
  const routine = await runtime.routines.create(id, { name: 'Once', prompt: 'Check the trains.',
    schedule: { kind: 'once', timezone: 'UTC', localTime: new Date(at).toISOString().slice(0, -1) } });
  const { now } = Date;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  const running = runtime.routines.run(id, routine.id);
  await running.finally(() => clock.mockImplementation(now));
  await vi.waitUntil(async () => (await runtime.routines.list(id))[0].state === 'finished', { timeout: 4000 });
  expect((await settled(runtime, id)).messages.filter(message => message.role === 'user')).toHaveLength(2);
  const [finished] = await runtime.routines.list(id);
  expect(finished.previousRuns).toMatchObject([{ scheduledAt: at, status: 'completed' }]);
  expect(finished.previousRuns![0].messageId).not.toBe(finished.lastRun!.messageId);
  clock.mockRestore();
});

it('keeps links and tool errors with the four preceding runs after a restart', async () => {
  const done = fauxAssistantMessage('Done.');
  const runtime = await open({ mockResponse: vi.fn().mockReturnValueOnce(done)
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('list_routines', { after: 'invalid' }), { stopReason: 'toolUse' }))
    .mockReturnValueOnce(fauxAssistantMessage(fauxToolCall('list_routines', {}), { stopReason: 'toolUse' }))
    .mockReturnValue(done) });
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, { name: 'Trains', prompt: 'Check.', schedule: { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } });
  const replies = [];
  for (let i = 0; i < 6; i++) {
    await runtime.routines.run(id, routine.id);
    const state = await settled(runtime, id);
    replies.unshift(last(state).messageId);
    if (i === 1) {
      expect(state.messages.filter(m => m.role === 'tool').map(m => m.failed)).toEqual([true, false]);
      expect((await runtime.activity()).unread[0].failures).toBeUndefined();
      expect((await runtime.routines.list(id))[0].lastRun).toMatchObject({ status: 'completed', toolError: true });
    }
  }
  await runtime.close();
  const reopened = await open({ dataDir: roots[0] });
  const [saved] = await reopened.routines.list(id);
  expect(saved.previousRuns?.map(run => run.messageId)).toEqual(replies.slice(1, 5));
  expect([saved.lastRun, ...saved.previousRuns!].map(run => run?.toolError)).toEqual([undefined, undefined, undefined, undefined, true]);
  // The warning belongs to an unread reply even after the routine is gone.
  await reopened.routines.remove(id, routine.id);
  expect((await reopened.activity()).unread[0]).toMatchObject({ replies: replies.toReversed(), toolErrors: [replies[4]] });
  await reopened.read([{ id, messageId: replies[4] }]);
  const [remaining] = (await reopened.activity()).unread;
  expect(remaining.replies).toHaveLength(5);
  expect(remaining).not.toHaveProperty('toolErrors');
});

it('warns once per routine reply when a hosted search or page read failed, even before a successful tool round', async () => {
  const done = fauxAssistantMessage('Report ready.');
  const failed = { id: 'search', status: 'failed' } as const;
  const lookup = fauxAssistantMessage(fauxToolCall('list_routines', {}), { stopReason: 'toolUse' });
  const runtime = await open({ mockResponse: vi.fn()
    .mockReturnValueOnce(withSearchMetadata(done, { searches: [failed, { ...failed, id: 'again' }, { id: 'retry', status: 'completed' }] }))
    .mockReturnValueOnce(withSearchMetadata(lookup, { searches: [{ ...failed, action: 'open_page', url: 'https://example.org/news' }] }))
    .mockReturnValueOnce(done)
    .mockReturnValue(withSearchMetadata(fauxAssistantMessage('Yesterday’s search failed.'), { searches: [{ id: 'later', status: 'interrupted' }] })) });
  const { id } = await runtime.create();
  const routine = await runtime.routines.create(id, { name: 'News', prompt: 'Report.', schedule: { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } });
  const replies = [];
  for (const toolError of [true, true, undefined]) {
    await runtime.routines.run(id, routine.id);
    const { messageId } = last(await settled(runtime, id));
    replies.push(messageId);
    const [saved] = await runtime.routines.list(id);
    expect(saved.lastRun).toMatchObject({ status: 'completed', messageId });
    expect(saved.lastRun?.toolError).toBe(toolError);
  }
  expect((await runtime.activity()).unread[0]).toMatchObject({ replies, toolErrors: replies.slice(0, 2) });
  const { markdown } = await runtime.exportChat(id, '', AbortSignal.timeout(5000));
  const text = (await Array.fromAsync(markdown)).join('');
  const step = '- Tool · Web search', error = step + ' · failed';
  expect(text.match(/^- Tool · Web search.*$/gm)).toEqual([error, error, step, error, step]);
  expect(text).not.toContain('example.org');
});

it('runs a routine now, in any state, without touching its schedule', async () => {
  const prompts: string[] = [];
  const release = Promise.withResolvers<void>();
  const routineNotifier = { destination: 'test', send: vi.fn<RoutineNotifier['send']>(async () => {}) };
  const runtime = await open({ routineNotifier, routineServiceCheck: async () => 'active', mockResponse: async ctx => {
    prompts.push(prompt(ctx));
    await release.promise;
    return fauxAssistantMessage('Two trains are late.');
  } });
  const { id } = await runtime.create({ title: 'Trains' });
  const schedule = { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } as const;
  const routine = await runtime.routines.create(id, { name: 'Morning', prompt: 'Check the trains.', schedule });
  await expect(runtime.routines.run(id, routine.id, routine.revision + 1)).rejects.toMatchObject({ status: 409, code: 'routine_revision_conflict' });
  await expect(runtime.routines.run(id, crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
  const started = await runtime.routines.run(id, routine.id, routine.revision);
  expect(started).toMatchObject({ ...routine, lastRun: { status: 'running' } });
  // A second press meets the run that the first one started.
  await expect(runtime.routines.run(id, routine.id, routine.revision)).rejects.toMatchObject({ status: 409 });
  release.resolve();
  const state = await settled(runtime, id);
  expect(state.messages[0]).toMatchObject({ routineName: 'Morning', text: 'Check the trains.' });
  expect(await runtime.routines.list(id)).toMatchObject([{ ...routine, lastRun: { status: 'completed', messageId: last(state).messageId } }]);
  await vi.waitFor(() => expect(routineNotifier.send).toHaveBeenCalledOnce());
  expect(routineNotifier.send.mock.calls[0][0]).toMatchObject({ name: 'Morning', status: 'completed', detail: 'Two trains are late.' });
  expect(await unread(runtime)).toEqual(['Trains']);

  const watch = await runtime.routines.create(id, { name: 'Watch', prompt: 'Explain.', schedule, condition: { kind: 'service', name: 'nginx' } });
  await runtime.routines.setPaused(id, watch.id, true);
  expect(await runtime.routines.run(id, watch.id)).toMatchObject({ state: 'paused', nextRunAt: null, lastRun: { status: 'running' } });
  await settled(runtime, id);
  expect(prompts.at(-1)).toBe('Explain.\n\nThe owner started this run. Pilot did not observe a change of the system service nginx.');
  await runtime.configureSummary(id, { archived: true });
  await expect(runtime.routines.run(id, routine.id)).rejects.toMatchObject({ status: 409 });
});
