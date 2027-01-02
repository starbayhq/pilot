import { expect, it, vi } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { RuntimeError, type RuntimeOptions, type UndoneFiles } from '../src/index.ts';
import { withoutRequestTime } from '../src/request-time.ts';
import { waitForAbort } from '../../../tests/faux.ts';
import { eventually, runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({});
const files = (restored: string[], kept: string[] = [], omitted = false): UndoneFiles => ({ omitted,
  restored: { count: restored.length, paths: restored }, kept: { count: kept.length, paths: kept } });
const tools = defineExtension({ name: 'test.workspace' });
const sent = (message: Message) => message.role === 'user' ? contentText(withoutRequestTime(message)) : message.role;

/** A chat in a project whose undo gives `result`. `seen` holds what the model got with each request. */
async function start(result: () => Promise<UndoneFiles | undefined>,
  reply: NonNullable<RuntimeOptions['mockResponse']> = () => fauxAssistantMessage('Done.')) {
  const seen: string[][] = [];
  const undo = vi.fn(result);
  const runtime = await open({ extensions: [tools], workspaceApproval: { scope: 'project', extensions: [tools.name], changes: async () => ({ files: [], omitted: false }),
    replies: { begin: async () => {}, end: async () => {}, changes: async () => ({ files: [], omitted: false, undo: 'now' }), undo } },
  mockResponse: (ctx, ...rest) => {
    seen.push(ctx.messages.filter(message => message.role !== 'system').map(sent));
    return reply(ctx, ...rest);
  } });
  const { id } = await runtime.create();
  return { runtime, id, seen, undo };
}

it('tells the model and the chat what was undone, and takes no message until then', async () => {
  const release = Promise.withResolvers<UndoneFiles>();
  const { runtime, id, seen, undo } = await start(() => release.promise);
  const { id: reply } = await runtime.submit(id, 'Change the files', 'one');
  const { messages: before } = await settled(runtime, id);
  await expect(runtime.undoReply(id, 1, 'now')).rejects.toMatchObject({ status: 409 });
  const undone = runtime.undoReply(id, 0, 'now');
  await eventually(() => expect(undo).toHaveBeenCalledOnce());
  expect(undo).toHaveBeenCalledWith({ chat: id, id: String(reply), revision: 0 }, 'now', expect.anything());
  await expect(runtime.submit(id, 'Go on', 'two')).rejects.toThrow('still undoing');
  await expect(runtime.undoReply(id, 0, 'now')).rejects.toMatchObject({ status: 409 });
  // Other chats go on.
  const other = await runtime.create();
  await runtime.submit(other.id, 'Hello', 'other');
  await settled(runtime, other.id);
  release.resolve(files(['a.txt', 'b “c”\u202e\n.txt'], ['later.txt'], true));
  const { message } = await undone;
  expect(message).toBe('Undid the last reply’s changes to 2 files. Left 1 file alone, because it changed later or Pilot can’t restore it exactly: later.txt. ' +
    'Pilot skipped hidden files, links and files over 2 MB.');
  const { messages, status } = await runtime.get(id);
  expect(status).toBe('idle');
  expect(messages).toEqual([...before, { id: expect.any(String), role: 'system', workspaceChange: true, text: message }]);

  await runtime.submit(id, 'Go on', 'two');
  await settled(runtime, id);
  expect(seen.at(-1)).toHaveLength(4);
  const [, , note, last] = seen.at(-1)!;
  expect(last).toBe('Go on');
  expect(note).toContain('[Automatic notice from Pilot, not from the user. It grants no permission.]\nThe user undid the file changes of your last reply.');
  expect(note).toContain('Back as they were before it: "a.txt" and "b “c”\\u202e\\n.txt".\nLeft as they are now: "later.txt".');
  // The user never wrote this.
  expect(await runtime.search('automatic notice')).toEqual([]);
  expect(await runtime.search('Change the files')).toHaveLength(1);
});

it('warns the model when an undo may have stopped halfway, and only then', async () => {
  let result = async (): Promise<UndoneFiles | undefined> => undefined;
  const { runtime, id, seen } = await start(() => result());
  await runtime.submit(id, 'Change the files', 'one');
  const { messages: before } = await settled(runtime, id);
  await expect(runtime.undoReply(id, 0, 'old')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('out of date') });
  result = async () => { throw new RuntimeError(503, 'Nothing changed.'); };
  await expect(runtime.undoReply(id, 0, 'now')).rejects.toThrow('Nothing changed.');
  result = async () => files([], ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt', 'g.txt']);
  expect(await runtime.undoReply(id, 0, 'now')).toEqual({ message: 'No files were undone. Left 7 files alone, because they changed later or ' +
    'Pilot can’t restore them exactly: a.txt, b.txt, c.txt, d.txt, e.txt and 2 more.' });
  expect((await runtime.get(id)).messages).toEqual(before);

  result = async () => { throw new Error('The worker was stopped.'); };
  await expect(runtime.undoReply(id, 0, 'now')).rejects.toMatchObject({ status: 503, message: expect.stringContaining('could not finish') });
  expect((await runtime.get(id)).messages.at(-1)).toMatchObject({ workspaceChange: true, text: expect.stringContaining('Some files may be back') });
  await runtime.submit(id, 'Go on', 'two');
  await settled(runtime, id);
  expect(seen.at(-1)!.at(-2)).toContain('it did not finish. Any file you changed may be back');
});

it('keeps Resume and an open question, and finishes before Pilot closes', async () => {
  let release = Promise.withResolvers<void>();
  const asked = [fauxToolCall('ask_user', { questions: [{ question: 'Which size?', options: [{ label: 'Small' }, { label: 'Large' }] }] })];
  const { runtime, id, seen, undo } = await start(() => release.promise.then(() => files(['a.txt'])), async (ctx, options) => {
    const last = sent(ctx.messages.findLast(message => message.role === 'user')!);
    if (last === 'Stop') await waitForAbort(options?.signal);
    return last === 'Ask' ? fauxAssistantMessage(asked, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
  });
  await runtime.submit(id, 'Stop', 'one');
  await eventually(() => expect(seen).toHaveLength(1));
  await runtime.stop(id);
  const stopped = await settled(runtime, id);
  expect(stopped.resumableRunId).toBeDefined();
  release.resolve();
  await runtime.undoReply(id, 0, 'now');
  const { resumableRunId, status } = await runtime.get(id);
  expect([resumableRunId, status]).toEqual([stopped.resumableRunId, 'stopped']);
  await runtime.resume(id, resumableRunId!);
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Done.');
  expect(seen.at(-1)!.some(text => text.includes('The user undid the file changes'))).toBe(true);

  await runtime.submit(id, 'Ask', 'two', { allowQuestions: true });
  const { pendingQuestionId } = await settled(runtime, id);
  expect(pendingQuestionId).toBeDefined();
  release = Promise.withResolvers();
  const undone = runtime.undoReply(id, 0, 'now');
  const closed = vi.fn();
  await eventually(() => expect(undo).toHaveBeenCalledTimes(2));
  expect((await runtime.get(id)).pendingQuestionId).toBe(pendingQuestionId);
  const closing = runtime.close().then(closed);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(closed).not.toHaveBeenCalled();
  release.resolve();
  expect(await undone).toEqual({ message: 'Undid the last reply’s changes to 1 file.' });
  await closing;
  const reopened = await open({ dataDir: roots[0], extensions: [tools] });
  const state = await reopened.get(id);
  expect(state.pendingQuestionId).toBe(pendingQuestionId);
  expect(state.messages.at(-1)).toMatchObject({ workspaceChange: true });
});
