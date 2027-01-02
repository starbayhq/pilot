import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  GenerationTask, Harness, defineExtension, defineTool, hook, type Conversation,
  type ConversationId
} from '@earendil-works/pi-durable';
import { lastMessage, waitForAbort } from '../../../tests/faux.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { Message, TranscriptContext, UserMessage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { DirectMessenger, RuntimeOptions } from '../src/index.ts';
import { withSearchMetadata } from '../src/search-metadata.ts';
import * as schedule from '../src/routine-schedule.ts';
import { RuntimeError } from '../src/errors.ts';
import { withoutRequestTime } from '../src/request-time.ts';
import { transcriptPageSize } from '../src/view.ts';
import { webArtifactsExtension } from '../src/web-artifacts.ts';
import {
  approval, approved, betweenRuns, decide, eventually, follow, inputText, recordingNotifier, routineAlarm, runScript,
  runtimeFixture, settled, storeAgentChange, switchingFixture, until, workspaceTool
} from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false });

it('reuses a conversation creation receipt concurrently and after reopening the store', async () => {
  let runtime = await open();
  const key = crypto.randomUUID();
  const create = () => runtime.create({ title: 'First send' }, key);
  const [first, retry] = await Promise.all([create(), create()]);
  expect(retry.id).toBe(first.id);
  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  expect((await create()).id).toBe(first.id);
  await expect(runtime.create({ title: 'Different' }, key)).rejects.toMatchObject({ status: 409 });
  expect(await runtime.list()).toHaveLength(1);
});

it('restores the same Telegram chat for a new DM and ignores redeliveries across restarts', async () => {
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const directMessenger = { name: 'Telegram', destination: 'telegram:dm:123:321', send };
  let runtime = await open({ directMessenger });
  await Promise.all([runtime.receiveDirectMessage('7', 'First question'), runtime.receiveDirectMessage('7', 'First question')]);
  await eventually(() => expect(send.mock.calls.map(([reply]) => reply)).toMatchObject([{ messageId: '7', text: 'Local echo: First question' }]));
  const [chat] = await runtime.list();
  expect(chat.title).toBe('Telegram');
  await runtime.configure(chat.id, { title: 'My bot' });
  await runtime.submit(chat.id, 'Web question', 'web');
  await settled(runtime, chat.id);
  await runtime.configure(chat.id, { archived: true });
  await runtime.close();
  runtime = await open({ dataDir: roots[0], directMessenger: { ...directMessenger, name: 'Telegram, new' } });
  await runtime.receiveDirectMessage('7', 'First question');
  expect((await runtime.get(chat.id)).archived).toBe(true);
  await runtime.receiveDirectMessage('2', 'Second question');
  await runtime.receiveDirectMessage('7', 'First question');
  await runtime.receiveDirectMessage('2', 'Second question');
  await eventually(() => expect(send.mock.calls.map(([reply]) => reply)).toMatchObject([
    { messageId: '7', text: 'Local echo: First question' }, { messageId: '2', text: 'Local echo: Second question' }
  ]));
  expect(await runtime.list()).toMatchObject([{ id: chat.id, title: 'My bot', archived: false }]);
  expect((await runtime.get(chat.id)).messages.map(m => m.text)).toEqual([
    'First question', 'Local echo: First question', 'Web question', 'Local echo: Web question', 'Second question', 'Local echo: Second question'
  ]);
});

it('moves Telegram to a new chat with the same settings, once across restarts, while the earlier reply still arrives', async () => {
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const sent = () => send.mock.calls.map(([{ messageId, text }]) => [messageId, text]);
  const task = Promise.withResolvers<void>();
  const { options: workspaces, local } = switchingFixture();
  const options = { ...workspaces, agent: { model: 'faux/faux-1', instructions: '' }, apiModels: ['deepseek/deepseek-v4-pro'],
    directMessenger: { name: 'Telegram', destination: 'telegram:dm:123:321', send }, mockResponse: async (ctx: TranscriptContext) => {
    const text = inputText(lastMessage(ctx));
    if (text === 'Long task') await task.promise;
    return fauxAssistantMessage('Re: ' + text);
  } };
  vi.stubEnv('DEEPSEEK_API_KEY', 'local-test');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  let runtime = await open(options);
  await runtime.receiveDirectMessage('1', '', undefined, true);
  await eventually(() => expect(sent()).toEqual([['1', 'This is a new chat. Earlier ones stay in Pilot.']]));
  const [first] = await runtime.list();
  await runtime.configure(first.id, { location: 'local', project: 'Garden', workspaceRevision: 0 });
  await runtime.configure(first.id, { offline: true });
  await runtime.configure(first.id, { yolo: true });
  await runtime.receiveDirectMessage('2', 'Long task');
  await Promise.all(['3', '3'].map(id => runtime.receiveDirectMessage(id, 'Second topic', undefined, true)));
  await eventually(() => expect(sent().slice(1)).toEqual([['3', 'Re: Second topic']]));
  task.resolve();
  await eventually(() => expect(sent().slice(2)).toEqual([['2', 'Re: Long task']]));
  // Pilot stops after it started the chat and before it saved the message.
  await expect(runtime.receiveDirectMessage('4', 'Third topic', async () => { throw new Error('stopped'); }, true)).rejects.toThrow('stopped');
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.receiveDirectMessage('3', 'Second topic', undefined, true);
  await runtime.receiveDirectMessage('4', 'Third topic', undefined, true);
  await runtime.receiveDirectMessage('4', 'Third topic', undefined, true);
  await eventually(() => expect(sent().slice(3)).toEqual([['4', 'Re: Third topic']]));
  await runtime.receiveDirectMessage('5', 'More');
  await eventually(() => expect(sent().slice(4)).toEqual([['5', 'Re: More']]));
  const third = (await runtime.list()).find(chat => chat.title === 'Telegram')!;
  const settings = { location: 'local', project: 'Garden', offline: true };
  const state = await runtime.get(third.id);
  expect(state).toMatchObject({ ...settings, yolo: true });
  expect(state.messages.map(message => message.text)).toEqual(['Third topic', 'Re: Third topic', 'More', 'Re: More']);
  const selection = { model: 'deepseek/deepseek-v4-pro', thinkingLevel: 'high' as const };
  await runtime.configure(third.id, selection);
  // Another project that takes the name is not the one this bot worked in.
  local.projects[0].scope = 'replacement';
  await runtime.receiveDirectMessage('6', '', undefined, true);
  await eventually(() => expect(sent().slice(5)).toEqual([['6', 'This is a new chat. Earlier ones stay in Pilot.']]));
  const chats = await runtime.list();
  expect(chats.map(chat => chat.title).sort()).toEqual(['Telegram', 'Telegram · Long task', 'Telegram · Second topic', 'Telegram · Third topic']);
  const latest = await runtime.get(chats.find(chat => chat.title === 'Telegram')!.id);
  expect(latest).toMatchObject({ ...settings, ...selection, workspaceUnavailable: true, messages: [] });
  expect(latest.yolo).toBeUndefined();
});

it('uses web approvals and busy replies for DMs', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const options = { extensions: [extension], agent, workspaceApproval, mockResponse: runScript, directMessenger: { name: 'Telegram', destination: 'telegram:dm:123:321', send } };
  let runtime = await open(options);
  await runtime.receiveDirectMessage('11', 'check');
  const [{ id }] = await runtime.list();
  await approval(runtime, id);
  await runtime.receiveDirectMessage('12', 'Another question');
  await eventually(() => expect(send.mock.calls[0]?.[0]).toEqual({ messageId: '12', text: 'This conversation is already running. Send your message again when a response finishes.', plain: true }));
  expect(calls).toEqual([]);
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.receiveDirectMessage('11', 'check');
  await decide(runtime, id, true);
  await eventually(() => expect(send.mock.calls[1]?.[0]).toMatchObject({ messageId: '11', text: 'Done.', link: { conversationId: id } }));
  expect(calls).toEqual(['check']);
});

it('answers the first DM when the default workspace cannot open its project, in one chat across a restart', async () => {
  const { options, local } = switchingFixture();
  const { locations } = options.workspaceApproval;
  vi.spyOn(local, 'openProject').mockRejectedValue(new Error('Connection lost.'));
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const start = () => open({ ...options, dataDir: roots[0], mockResponse: undefined,
    directMessenger: { name: 'Telegram', destination: 'telegram:dm:123:321', send },
    workspaceApproval: { ...options.workspaceApproval, locations: { ...locations,
      settings: () => ({ ...locations.settings(), defaultLocation: 'local' as const, offline: ['none'] }) } } });
  let runtime = await start();
  await runtime.receiveDirectMessage('1', 'Hello');
  await eventually(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toMatchObject({ messageId: '1', text: 'Local echo: Hello' });
  await runtime.close();
  runtime = await start();
  await runtime.receiveDirectMessage('2', 'Again');
  await eventually(() => expect(send).toHaveBeenCalledTimes(2));
  // It follows the web access of chats without a workspace, not that of the project it could not open.
  expect(await runtime.list()).toMatchObject([{ title: 'Telegram', location: 'none', offline: true }]);
});

it('opens a fresh conversation after the Telegram owner changes and never sends the former owner’s pending answer there', async () => {
  const { extension, agent, workspaceApproval } = workspaceTool();
  const options = { extensions: [extension], agent, workspaceApproval, mockResponse: runScript };
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  let runtime = await open({ ...options, directMessenger: { name: 'Telegram', destination: 'telegram:dm:123:321', send } });
  await runtime.receiveDirectMessage('7', 'First owner');
  const [{ id }] = await runtime.list();
  await approval(runtime, id);
  await runtime.close();
  const directMessenger = { name: 'Telegram', destination: 'telegram:dm:123:987', send };
  runtime = await open({ ...options, dataDir: roots[0], directMessenger });
  await decide(runtime, id, true);
  await settled(runtime, id);
  await runtime.receiveDirectMessage('7', 'read file');
  await eventually(() => expect(send.mock.calls.map(([reply]) => reply)).toMatchObject([{ messageId: '7', text: 'Done.' }]));
  const chats = await runtime.list();
  expect(chats).toHaveLength(2);
  const current = chats.find(chat => chat.id !== id)!;
  expect((await runtime.get(current.id)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['read file']);
  // The owner can also connect another account while Pilot runs.
  directMessenger.destination = 'telegram:dm:123:555';
  await runtime.receiveDirectMessage('7', 'read file');
  await eventually(() => expect(send).toHaveBeenCalledTimes(2));
  expect(await runtime.list()).toHaveLength(3);
  // The account can change while the delivery of an answer is being saved, after its first look at the destination.
  let looks = 0;
  Object.defineProperty(directMessenger, 'destination', { get: () => 'telegram:dm:123:' + (++looks > 3 ? '777' : '555') });
  await runtime.receiveDirectMessage('8', 'read file');
  await eventually(() => expect(looks).toBe(4));
  expect(send).toHaveBeenCalledTimes(2);
});

it('tries a request again that failed before any text, with the message and its file once', async () => {
  const requests: string[] = [];
  const mockResponse: RuntimeOptions['mockResponse'] = ({ messages }) => {
    requests.push(JSON.stringify(messages.filter(m => m.role !== 'system')));
    return requests.length === 1 ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: Unauthorized' }) : fauxAssistantMessage('Checked.');
  };
  let runtime = await open({ mockResponse });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Check this file.', 'one', { attachments: [{ name: 'notes.txt', text: 'Rotate the logs' }] });
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', failureReason: 'authentication', resumableRunId: expect.any(String), unanswered: true });
  await runtime.close();
  runtime = await open({ dataDir: roots[0], mockResponse });
  await runtime.resume(id, failed.resumableRunId!);
  const done = await settled(runtime, id);
  expect(requests).toHaveLength(2);
  for (const text of ['Check this file.', 'Rotate the logs', 'Continue the previous request']) expect(requests[1].split(text)).toHaveLength(2);
  expect(done.messages.map(m => m.text)).toEqual(['Check this file.', '', 'Try again', 'Checked.']);
  expect(done.resumableRunId).toBeUndefined();
});

it('keeps the failure category of a scheduled model request after a later message succeeds', async () => {
  using alarm = routineAlarm();
  using log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const secret = 'private-provider-response';
  const routineNotifier = recordingNotifier();
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const runtime = await open({ routineNotifier, directMessenger: { name: 'Telegram', destination: 'test', send }, mockResponse: vi.fn()
    .mockReturnValueOnce(fauxAssistantMessage('', { stopReason: 'error',
      errorMessage: 'OAuth refresh failed for openai: OpenAI OAuth token request failed (400): {"error":"invalid_grant","description":"' + secret + '"}' }))
    .mockReturnValueOnce(fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: ' + secret }))
    .mockReturnValue(fauxAssistantMessage('Recovered.')) });
  const { id } = await runtime.create();
  await runtime.routines.create(id, { name: 'Morning', prompt: 'Run the report.', schedule: alarm.schedule });
  await alarm.fire();
  const failed = await until(runtime, id, 'failed routine', state => state.status === 'failed' ? state : undefined);
  expect(failed.failureReason).toBe('chatgpt_reconnect');
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.parse(log.mock.calls[0][0])).toEqual({
    event: 'model_request_failed', conversation: Number(id), task: expect.any(Number), reason: 'chatgpt_reconnect', status: 400
  });

  await runtime.receiveDirectMessage('1', 'Any news?');
  await eventually(() => expect(send).toHaveBeenCalledOnce());
  await routineNotifier.waitFor();
  const dm = (await runtime.list()).find(chat => chat.title === 'Telegram')!;
  const last = (await runtime.get(dm.id)).messages.at(-1)!;
  expect(send.mock.calls[0][0]).toEqual({ messageId: '1', text: 'The provider rejected the credentials.',
    link: { conversationId: dm.id, entry: parseInt(last.id), label: 'Details in Pilot' } });
  expect(routineNotifier.sent[0].detail).toBe('Reconnect ChatGPT in Settings to restore access.');
  await runtime.submit(id, 'Try again.', 'retry');
  expect((await settled(runtime, id)).status).toBe('idle');
  const routines = await runtime.routines.list(id);
  expect(routines).toMatchObject([{ lastRun: { status: 'failed', reason: 'model_error', failureReason: 'chatgpt_reconnect' } }]);
  expect(JSON.stringify([failed, routines, log.mock.calls])).not.toContain(secret);
});

it('keeps summarized corrections in order through Resume but clears them for a new request', async () => {
  const { extension, agent, workspaceApproval } = workspaceTool();
  const requests: (readonly Message[])[] = [];
  const mockResponse: RuntimeOptions['mockResponse'] = ({ messages }) => {
    if (getCurrentSystemPrompt(messages).includes('context summarization assistant')) return fauxAssistantMessage('Checked the export.');
    requests.push(messages);
    if (requests.length === 1) return fauxAssistantMessage(fauxToolCall('bash', { command: 'check' }), { stopReason: 'toolUse' });
    if (requests.length === 2) return fauxAssistantMessage(fauxToolCall('read', { path: 'log' }), { stopReason: 'toolUse' });
    if (requests.length === 3) return fauxAssistantMessage('Report in progress. '.repeat(400));
    if (requests.length === 4) return fauxAssistantMessage(fauxToolCall('bash', { command: 'verify' }), { stopReason: 'toolUse' });
    if (requests.length === 5) return fauxAssistantMessage('Found a mismatch.', { stopReason: 'length' });
    return fauxAssistantMessage('Done.');
  };
  const settings = { extensions: [extension], agent, workspaceApproval, mockResponse };
  let runtime = await open(settings);
  const { id } = await runtime.create();
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });
  runtime = await open({ ...settings, dataDir: roots[0] });
  const first = await runtime.submit(id, 'Repair the export.', 'first');
  const pending = await approval(runtime, id);
  const corrections = ['Read only from now on.', 'Report the failed check as JSON.'];
  for (const [i, text] of corrections.entries()) {
    await runtime.submit(id, text, 'steer-' + i, { steerId: first.id });
  }
  await runtime.approveWorkspace(id, pending.taskId, true, pending.park);
  const active = await until(runtime, id, 'partial report', s => s.partial.includes('Report in progress.') ? s : undefined);
  await runtime.stop(id, active.runId);
  const done = await settled(runtime, id);
  const users = done.messages.filter(m => m.role === 'user');
  expect(users.map(m => m.text)).toEqual(['Repair the export.', ...corrections]);
  expect(requests[2].map(m => m.role)).toEqual(['system', 'user', 'assistant', 'toolResult']);
  const context = inputText(requests[2][1]);
  expect(context).toContain('Checked the export.');
  expect(context).toContain(users.map(m => new Date(m.timestamp!).toISOString() + '\n' + m.text).join('\n\n'));
  expect(context).toContain('Do not repeat completed actions.');
  await runtime.close();
  runtime = await open({ ...settings, dataDir: roots[0] });
  const resumed = await runtime.resume(id, done.resumableRunId!);
  const verify = await approval(runtime, id);
  const update = 'Include the file name.';
  await runtime.submit(id, update, 'more', { steerId: resumed.id });
  await runtime.approveWorkspace(id, verify.taskId, true, verify.park);
  const limited = await settled(runtime, id);
  await runtime.resume(id, limited.resumableRunId!);
  await settled(runtime, id);
  const continued = requests[5].map(inputText).join('\n');
  for (const correction of [...corrections, update]) expect(continued.split(correction)).toHaveLength(2);
  expect(continued.indexOf(corrections[1])).toBeLessThan(continued.indexOf(update));

  await runtime.submit(id, 'New request.', 'next');
  await settled(runtime, id);
  expect(requests[6].map(inputText).join('\n')).not.toContain('Earlier user messages');
});

it.each(['a hook', 'a late steer'])('keeps the active request through compaction before %s goes on', async cause => {
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });

  const requests: string[][] = [];
  const extension = defineExtension({ name: 'test.yield', hooks: [hook(GenerationTask, {
    onYield() {
      if (requests.length === 1 && cause === 'a hook') return { kind: 'continue', continue: 'Finish the report.' };
    }
  })] });
  runtime = await open({ dataDir: roots[0], extensions: [extension], mockResponse: async ({ messages }) => {
    const steer = async (text: string) => runtime.submit(id, text, text, { steerId: (await first).id });
    if (getCurrentSystemPrompt(messages).includes('context summarization assistant')) {
      if (requests.length === 1 && cause === 'a hook') await steer('Add a chart.');
      return fauxAssistantMessage('Draft saved.');
    }
    requests.push(messages.filter(m => m.role === 'user').map(inputText));
    if (requests.length === 1 && cause === 'a late steer') await steer('Finish the report.');
    return fauxAssistantMessage('Done.');
  } });
  const instruction = 'Do not edit any files. Report as JSON.';
  const first = runtime.submit(id, instruction, 'first', { attachments: [{ name: 'export.csv', text: 'private file contents' }] });
  await first;
  await settled(runtime, id);
  // What the user sends during the summary is part of the next request.
  expect(requests[1]).toEqual([expect.stringContaining('Draft saved.'), 'Finish the report.', ...cause === 'a hook' ? ['Add a chart.'] : []]);
  expect(requests[1][0]).toContain(instruction);
  expect(requests[1][0]).toContain('"export.csv"');
  expect(requests[1][0]).not.toContain('private file contents');

  await runtime.submit(id, 'New request.', 'next');
  await settled(runtime, id);
  expect(requests[2].join('\n')).not.toContain(instruction);
});

it('resumes once and keeps skipped tool arguments out of requests and summaries', async () => {
  const { extension, agent, calls } = workspaceTool();
  const idOption = { id: 'same' };
  const source = { url: 'https://example.org/report', title: 'Untrusted title' };
  const requests: Message[][] = [];
  let summary = '';
  const mockResponse: NonNullable<RuntimeOptions['mockResponse']> = ({ messages }) => {
    if (getCurrentSystemPrompt(messages).includes('context summarization assistant')) {
      summary = contentText(messages.at(-1)!.content);
      return fauxAssistantMessage('Summary.');
    }
    requests.push(messages);
    // Pilot asks once for a shorter call by itself.
    if (requests.length <= 2) return withSearchMetadata(fauxAssistantMessage([
      { type: 'text', text: 'Partial answer.', textSignature: 'signed' },
      { type: 'thinking', thinking: 'Unfinished thought' },
      fauxToolCall('bash', { command: 'unexecuted' }, idOption),
      fauxToolCall('read', { path: 'incomplete' })
    ], { stopReason: 'length' }), { sources: [source] });
    if (requests.length === 3) return fauxAssistantMessage(fauxToolCall('read', { path: 'fresh' }, idOption), { stopReason: 'toolUse' });
    return fauxAssistantMessage('Done.');
  };
  const options = { agent, extensions: [extension], mockResponse };
  let runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Start.', 'one');
  const limited = await settled(runtime, id);
  expect(limited.messages.at(-1)).toMatchObject({ outputLimited: true, text: 'Partial answer.', sources: [source] });
  expect(limited.messages.at(-1)?.calls).toHaveLength(2);
  expect(requests).toHaveLength(2);
  expect(calls).toEqual([]);
  const run = limited.resumableRunId!;
  expect(run).toBeDefined();
  await expect(runtime.resume(id, run, { expectedModel: 'other/model' })).rejects.toMatchObject({ status: 409, code: 'submission_conflict' });
  const [one, two] = await Promise.all([runtime.resume(id, run), runtime.resume(id, run)]);
  expect(one).toEqual(two);
  const finished = await settled(runtime, id);
  expect(finished.resumableRunId).toBeUndefined();
  expect(await runtime.resume(id, run, { expectedModel: 'other/model' })).toEqual(one);
  expect(requests).toHaveLength(4);
  const replay = requests[2].filter(message => message.role === 'assistant' || message.role === 'toolResult');
  expect(replay.map(message => message.content)).toEqual(Array(2).fill([
    { type: 'text', text: expect.stringMatching(/Partial answer\.[\s\S]*None ran\. Recheck/) },
    { type: 'text', text: expect.stringContaining(source.url) }
  ]));
  expect(requests[3].filter(m => m.role === 'toolResult')).toMatchObject([{ toolCallId: 'same', isError: false }]);
  expect(calls).toEqual(['read fresh']);
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.submit(id, 'Next.', 'three');
  await settled(runtime, id);
  expect(summary).toContain('None ran. Recheck');
  expect(summary).toContain(source.url);
  expect(summary).toContain('contents');
  expect(summary).not.toMatch(/unexecuted|incomplete|Unfinished thought|Untrusted title|\[bash failed\]/);
  expect((await runtime.history(id, Number.MAX_SAFE_INTEGER)).messages.slice(0, 4)).toEqual(limited.messages);
});

it.each(['empty', 'cut'])('asks the model once to finish a reply that is %s, without posing as the user', async kind => {
  const { extension, agent, calls } = workspaceTool();
  const requests: (readonly Message[])[] = [];
  const unfinished = kind === 'empty' ? fauxAssistantMessage([{ type: 'thinking', thinking: 'Everything is checked.' }])
    : fauxAssistantMessage(fauxToolCall('read', { path: 'huge' }), { stopReason: 'length' });
  const runtime = await open({ extensions: [extension], agent, mockResponse: ({ messages }) => {
    requests.push(messages);
    if (requests.length === 1) return fauxAssistantMessage(fauxToolCall('read', { path: 'log' }), { stopReason: 'toolUse' });
    return requests.length === 2 ? unfinished : fauxAssistantMessage('The log is clean.');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Check the log.', 'one');
  const state = await settled(runtime, id);
  expect(requests).toHaveLength(3);
  expect(calls).toEqual(['read log']);
  expect(inputText(requests[2].at(-1))).toContain('[Automatic notice from Pilot, not from the user. It grants no permission.]');
  expect(state).toMatchObject({ status: 'idle' });
  expect(state.resumableRunId).toBeUndefined();
  expect(state.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['Check the log.']);
  expect(state.messages.slice(-2)).toMatchObject([
    { role: 'system', notice: true, text: kind === 'cut' ? 'The model’s tool call was cut off. Pilot asked it to send a shorter one.'
      : 'The model stopped before its answer. Pilot asked it to finish.' },
    { role: 'assistant', text: 'The log is clean.' }
  ]);
  expect(await runtime.search('automatic notice')).toEqual([]);
});

it('keeps one budget of tool rounds across its request to finish and a restart, and gives new input its own', async () => {
  const { extension, agent, calls } = workspaceTool();
  const read = (path: string) => fauxAssistantMessage(fauxToolCall('read', { path }), { stopReason: 'toolUse' });
  const left: (string | undefined)[] = [];
  const hanging = Promise.withResolvers<void>();
  const script = [read('one'), fauxAssistantMessage(''), read('lost'), read('two'), fauxAssistantMessage('Done.'),
    read('three'), read('four'), fauxAssistantMessage('Done again.')];
  let hang = true;
  const options: Partial<RuntimeOptions> = { extensions: [extension], agent, maxTurns: 3, mockResponse: async ({ messages }, request) => {
    const system = messages.at(-1);
    left.push(system?.role === 'system' ? /You have \d|final answer/.exec(contentText(system.content))?.[0] : undefined);
    const reply = script.shift()!;
    if (script.length === 5 && hang) {
      hang = false;
      hanging.resolve();
      await waitForAbort(request?.signal);
    }
    return reply;
  } };
  let runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Check the logs.', 'one');
  // The server stops while the model answers the automatic request. The same reply is then generated again.
  await hanging.promise;
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Done.');
  expect(calls).toEqual(['read one', 'read two']);
  expect(left).toEqual(['You have 2', 'You have 1', 'You have 1', 'You have 1', 'final answer']);
  await runtime.submit(id, 'Check two more.', 'two');
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Done again.');
  expect(left.slice(5)).toEqual(['You have 2', 'You have 1', 'final answer']);
});

it('offers Resume and reports a failure when the model stays silent', async () => {
  using alarm = routineAlarm();
  const routineNotifier = recordingNotifier();
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const mockResponse = vi.fn(() => fauxAssistantMessage(''));
  const runtime = await open({ routineNotifier, directMessenger: { name: 'Telegram', destination: 'test', send }, mockResponse });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Check the log.', 'one');
  const silent = await settled(runtime, id);
  expect(mockResponse).toHaveBeenCalledTimes(2);
  expect(silent).toMatchObject({ status: 'idle', resumableRunId: expect.any(String) });
  mockResponse.mockReturnValueOnce(fauxAssistantMessage('The log is clean.'));
  await runtime.resume(id, silent.resumableRunId!);
  expect((await settled(runtime, id)).resumableRunId).toBeUndefined();
  const reason = 'The response finished without an answer.';
  await runtime.routines.create(id, { name: 'Report', prompt: 'Check the log.', schedule: alarm.schedule });
  await alarm.fire();
  await routineNotifier.waitFor();
  expect(routineNotifier.sent[0]).toMatchObject({ status: 'failed', detail: reason });
  expect(await runtime.routines.list(id)).toMatchObject([{ lastRun: { status: 'failed', reason } }]);
  await runtime.receiveDirectMessage('1', 'Check the log.');
  await eventually(() => expect(send).toHaveBeenCalledWith({ messageId: '1', text: reason, link: expect.objectContaining({ label: 'Details in Pilot' }) }, expect.anything()));

  // The link leads to what the chat shows last, not to the empty reply or to Pilot's request to go on.
  mockResponse.mockReturnValueOnce(fauxAssistantMessage('')).mockReturnValueOnce(fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401' }));
  await runtime.receiveDirectMessage('2', 'Check it again.');
  await eventually(() => expect(send).toHaveBeenCalledTimes(2));
  const { conversationId, entry } = send.mock.calls[1][0].link!;
  expect(entry).toBe(parseInt((await runtime.get(conversationId)).messages.at(-1)!.id));
});

it('keeps request times, failures and continuation offsets in the summary without shortening live tool results', async () => {
  const middle = 'middle of output';
  const extension = defineExtension({ name: 'test.tools', tools: [
    defineTool({
      name: 'bash', description: 'Test shell', parameters: obj({}), replay: 'unsafe',
      async execute(_args, api) {
        api.output('Build started\n' + 'ok\n'.repeat(500) + middle + '🐛'.repeat(1000) + '\nFailed check: version mismatch');
        return { isError: true, diagnostics: [{ severity: 'error', message: 'Project command exited with code 19.' }] };
      }
    }),
    defineTool({
      name: 'read', description: 'Test read', parameters: obj({}), replay: 'safe',
      async execute() {
        return { output: [{ type: 'text', text: 'line\n'.repeat(2000) }],
          diagnostics: [{ severity: 'info', message: 'Showing lines 1-2000 of 2301. Use offset=2001 to continue.' }] };
      }
    })
  ] });
  let summary = '', live = '', datedRequest = '';
  const options: Partial<RuntimeOptions> = { extensions: [extension], mockResponse: ctx => {
    const last = lastMessage(ctx)!;
    if (getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) summary = contentText(last.content);
    else if (last.role === 'toolResult') live = ctx.messages.filter(m => m.role === 'toolResult').map(m => contentText(m.content)).join('\n');
    else if (last.role === 'user' && inputText(last) === 'Check yesterday’s build.') {
      datedRequest = new Date(last.timestamp).toISOString() + '\n' + inputText(last);
      return fauxAssistantMessage([fauxToolCall('bash', {}), fauxToolCall('read', {})], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Done.');
  } };
  let runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Check yesterday’s build.', 'check');
  await settled(runtime, id);
  expect(live).toContain(middle);
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.submit(id, 'Continue.', 'compact');
  await settled(runtime, id);
  expect(summary).toContain(datedRequest);
  expect(summary).toContain('[bash failed]');
  expect(summary).toContain('Build started');
  expect(summary).toContain('Failed check: version mismatch');
  expect(summary).toContain('Project command exited with code 19.');
  expect(summary).toContain('Use offset=2001 to continue.');
  expect(summary).not.toContain(middle);
  expect(summary.isWellFormed()).toBe(true);
});

it('shows compaction after an overflow, its backoff and its last failure independently of the run', async () => {
  const clock = manualClock();
  using _now = vi.spyOn(Date, 'now').mockImplementation(clock.now);
  using _timers = vi.spyOn(schedule, 'wallClockTimer').mockImplementation(clock.setTimer);
  const trigger = 'overflow', blocking = true;
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.submit(id, 'Seed the history.', 'seed');
  await settled(runtime, id);
  await runtime.close();
  // The faux model has a 128000-token window. Make Pi compact a short fixture on the next request.
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 16384, backgroundTokens: 0 } });
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  let overflow = true;
  const secret = 'private-provider-diagnostic';
  runtime = await open({ dataDir: roots[0], mockResponse: async ctx => {
    if (!getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) {
      if (!overflow) return fauxAssistantMessage('Done.');
      overflow = false;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Prompt is too long: ' + secret });
    }
    if (++attempts === 1) return fauxAssistantMessage('Half a summary', { stopReason: 'error', errorMessage: '429: ' + secret });
    if (attempts === 2) {
      await release.promise;
      // A gateway can say "Provider returned error" even for a permanent rejection.
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: Provider returned error: ' + secret });
    }
    return fauxAssistantMessage('Saved summary.');
  } });
  try {
    await runtime.submit(id, 'Continue.', 'compact');
    const waiting = await until(runtime, id, 'summary retry', s => s.compactions?.find(task => task.retry));
    expect(waiting).toMatchObject({ trigger, blocking, attempt: 1, retry: { from: clock.now(), at: expect.any(Number), reason: 'rate_limit' } });
    await clock.advance(waiting.retry!.at - clock.now());
    const active = await until(runtime, id, 'next summary attempt', s =>
      s.compactions?.[0].attempt === 2 && s.status === 'running' ? s : undefined);
    expect(active.compactions).toEqual([{ taskId: waiting.taskId, trigger, blocking, attempt: 2 }]);
    expect(active.retry).toBeUndefined();
    expect(active.lastCompactionFailure).toBeUndefined();
    expect((await runtime.get(id)).compactions).toEqual(active.compactions);
    release.resolve();
    const ended = await until(runtime, id, 'finished compaction', s => !s.compactions && s.status !== 'running' ? s : undefined);
    expect(attempts).toBe(2);
    expect(ended.lastCompactionFailure).toEqual({ taskId: waiting.taskId, trigger, reason: 'authentication' });
    expect(ended).toMatchObject({ status: 'failed', error: 'model error', failureReason: 'context_limit' });
    expect(JSON.stringify([waiting, active, ended])).not.toContain(secret);

    overflow = true;
    await runtime.submit(id, 'Try again.', 'recover');
    const recovered = await until(runtime, id, 'saved summary', s =>
      s.status === 'idle' && s.messages.some(msg => msg.role === 'system' && msg.text.includes('Saved summary.')) ? s : undefined);
    expect(recovered.messages.find(msg => msg.text.includes('Saved summary.'))?.compaction).toBe(true);
    expect(recovered.compactions).toBeUndefined();
    expect(recovered.lastCompactionFailure).toBeUndefined();
    expect(recovered.failureReason).toBeUndefined();
  } finally { release.resolve(); }
});

it('replaces a summary that hit its output limit with an excerpt until the model changes', async () => {
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.submit(id, 'Deploy only to staging.', 'seed');
  await settled(runtime, id);
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });
  let summaries = 0;
  const requests: string[] = [];
  runtime = await open({ dataDir: roots[0], mockResponse: ({ messages }) => {
    if (getCurrentSystemPrompt(messages).includes('context summarization assistant')) {
      summaries++;
      return fauxAssistantMessage('Half a summ', { stopReason: 'length' });
    }
    requests.push(messages.map(message => contentText(message.content)).join('\n'));
    return fauxAssistantMessage('Done.');
  } });
  await runtime.submit(id, 'Continue.', 'first');
  const first = await until(runtime, id, 'failed summary', s => s.lastCompactionFailure && s.status !== 'running' ? s : undefined);
  expect(first.lastCompactionFailure).toMatchObject({ reason: 'incomplete_summary' });
  expect(first.status).toBe('failed');
  await runtime.submit(id, 'Try again.', 'second');
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(summaries).toBe(1);
  expect(requests.at(-1)).toMatch(/No model summarized them[\s\S]*User: \d{4}-.*Z\nDeploy only to staging\./);
  expect((await runtime.get(id)).lastCompactionFailure).toBeUndefined();

  // The next summary fails too. Another thinking level makes it worth asking the model again.
  const again = async (requestId: string) => { await runtime.submit(id, 'More.', requestId); await settled(runtime, id); };
  await again('fourth');
  expect(summaries).toBe(2);
  await runtime.configure(id, { thinkingLevel: null });
  await again('fifth');
  expect(summaries).toBe(3);
  await again('sixth');
  expect(summaries).toBe(3);
});

it('keeps a stopped answer and its sources in context when the user types a follow-up', async () => {
  const source = { url: 'https://example.org/policy', title: 'External title' };
  const file = { name: 'policy.ts', text: 'export const retries = 2;' };
  const runtime = await open({ mockResponse: () => withSearchMetadata(fauxAssistantMessage([
    { type: 'thinking', thinking: 'Private reasoning' },
    { type: 'text', text: 'Use backoff(42). ' + 'Further details. '.repeat(300) }
  ]), { sources: [source] }) });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Review the retry policy.', 'review', { attachments: [file] });
  const running = await until(runtime, id, 'partial suggestion', s => s.partial.includes('backoff(42)') ? s : undefined);
  await runtime.stop(id, running.runId);
  const stopped = (await settled(runtime, id)).messages.at(-1)!;
  expect(stopped).toMatchObject({ failed: true, text: expect.stringContaining('backoff(42)'), sources: [source] });
  await runtime.close();

  const requests: Message[][] = [];
  const reopened = await open({ dataDir: roots[0], mockResponse: ({ messages }) => {
    requests.push(messages.filter(m => m.role !== 'system'));
    return fauxAssistantMessage('Done.');
  } });
  const question = 'Explain that number using the source you just cited.';
  const send = () => reopened.submit(id, question, 'followup');
  const receipt = await send();
  const done = await settled(reopened, id);
  expect(await send()).toEqual(receipt);
  expect(done.messages.map(m => m.text)).toEqual(['Review the retry policy.', stopped.text, question, 'Done.']);
  expect(requests[0].map(m => m.role)).toEqual(['user', 'assistant', 'user']);
  expect(inputText(requests[0][0])).toContain(file.text);
  const reply = contentText(requests[0][1].content);
  expect(reply).toContain(stopped.text);
  expect(reply).toContain(source.url);
  expect(JSON.stringify(requests[0])).not.toMatch(/Private reasoning|External title|Continue the previous request/);
  expect(inputText(requests[0][2])).toBe(question);
  expect(await reopened.search('interrupted')).toEqual([]);

  const branch = await reopened.branch(id, done.messages[2].id, crypto.randomUUID());
  await reopened.submit(branch.id, question, 'edited');
  await settled(reopened, branch.id);
  expect(requests[1].slice(0, 2)).toEqual(requests[0].slice(0, 2));
  let markdown = '';
  for await (const part of (await reopened.exportChat(id, '', AbortSignal.timeout(5000))).markdown) markdown += part;
  expect(markdown.match(/cut off/g)).toHaveLength(1);
});

it('resumes the stopped reply when a background summary finishes after Stop', async () => {
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.submit(id, 'Review yesterday’s dispatches.', 'seed');
  await settled(runtime, id);
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, backgroundTokens: 128000 } });

  const release = Promise.withResolvers<void>();
  let resumed: string[][] = [];
  runtime = await open({ dataDir: roots[0], mockResponse: async ctx => {
    if (getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) {
      await release.promise;
      return fauxAssistantMessage('Saved summary.');
    }
    const prompt = inputText(ctx.messages.findLast(m => m.role === 'user'));
    resumed = ctx.messages.filter(m => m.role !== 'system').map(m => [m.role, contentText(m.content)]);
    return fauxAssistantMessage(prompt === 'Write the handoff.' ? 'Queue 7142. ' + 'Verified dispatch.\n'.repeat(500) : 'Remaining rows.');
  } });
  try {
    await runtime.submit(id, 'Write the handoff.', 'report');
    const running = await until(runtime, id, 'partial reply and summary', s => s.partial.includes('Queue 7142') && s.compactions?.length ? s : undefined);
    await runtime.stop(id, running.runId);
  } finally { release.resolve(); }
  const saved = await until(runtime, id, 'saved summary', s => s.messages.at(-1)?.text.includes('Saved summary.') ? s : undefined);
  const partial = saved.messages.findLast(m => m.role === 'assistant')!.text;
  expect(partial).toContain('Queue 7142');
  await runtime.resume(id, saved.resumableRunId!);
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(resumed).toEqual([
    ['user', expect.stringContaining('Saved summary.')],
    ['user', expect.stringContaining('Write the handoff.')],
    ['assistant', expect.stringContaining(partial)],
    ['user', expect.stringContaining('Continue the previous request')]
  ]);
});

it('disconnects and reattaches during generation, retaining the final answer and usage', async () => {
  const runtime = await open();
  const { id } = await runtime.create();
  const ctrl = new AbortController();
  const stream = runtime.watch(id, ctrl.signal);
  const first = (await stream.next()).value;
  expect(first?.status).toBe('idle');
  await runtime.configure(id, { title: 'Renamed' });
  expect((await stream.next()).value?.messages).toBe(first?.messages);
  const text = 'stream the answer';
  await runtime.submit(id, text, 'first');
  const running = (await stream.next()).value;
  expect(running?.status).toBe('running');
  expect(running?.messages).toContainEqual(expect.objectContaining({ role: 'user', text }));
  ctrl.abort();
  expect((await stream.next()).done).toBe(true);
  const state = await settled(runtime, id);
  expect(state.messages.map(m => m.text)).toEqual([text, `Local echo: ${text}`]);
  const { tokens, models } = await runtime.sessionInfo(id);
  expect(tokens.total).toBeGreaterThan(0);
  expect(models[0]).toMatchObject({ cached: 0, cacheWrite: 0 });
});

it('keeps a mixed round sequential and gives the model parallel results in call order', async () => {
  const gates = Array.from({ length: 7 }, () => Promise.withResolvers<void>());
  for (const gate of gates.slice(4)) gate.resolve();
  let value = 'old';
  const lookup = defineTool({
    name: 'lookup', description: 'Look up a value.', parameters: obj({ step: str() }), executionMode: 'parallel',
    async execute({ step }) {
      const text = step === '1' ? value : step;
      await gates[Number(step)].promise;
      return { output: [{ type: 'text', text }] };
    }
  });
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'cGl4ZWxz' };
  const extension = defineExtension({
    name: 'test.tool-identity',
    tools: [lookup, defineTool({
      name: 'change', description: 'Update the value.', parameters: obj({ step: str() }),
      async execute({ step }) {
        await gates[Number(step)].promise;
        value = 'new';
        return { output: [image, { type: 'text', text: 'Views' }, image] };
      }
    })]
  });
  const call = (step: number, id: string) => fauxToolCall(step ? 'lookup' : 'change', { step: String(step) }, { id });
  let seen: string[] = [];
  const runtime = await open({
    extensions: [extension],
    agent: { model: 'faux/faux-1', instructions: '' },
    mockResponse: ctx => {
      const results = ctx.messages.filter(message => message.role === 'toolResult').map(message => contentText(message.content));
      if (JSON.stringify(ctx.messages).includes('Another chat')) return fauxAssistantMessage(results.length ? 'Done.' : [4, 5, 6].map(n => call(n, 'other' + n)), { stopReason: results.length ? 'stop' : 'toolUse' });
      seen = results;
      if (!seen.length) return fauxAssistantMessage([call(0, 'reused'), call(1, 'second')], { stopReason: 'toolUse' });
      if (seen.length === 2) return fauxAssistantMessage([call(2, 'reused'), call(3, 'last')], { stopReason: 'toolUse' });
      return fauxAssistantMessage('Done.');
    }
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Run the calls.', 'tool-rounds');
  const stream = follow(runtime, id);
  try {
    const first = await stream.until('first running call with a pending slot', state =>
      state.liveTools[0]?.status === 'running' && state.liveTools[1]?.status === 'pending' ? state : undefined);
    expect(first.runId).toEqual(expect.any(String));

    gates[0].resolve();
    const started = await stream.until('second running call', state =>
      state.liveTools[1]?.status === 'running' ? state : undefined);
    expect(started.runId).toBe(first.runId);

    gates[1].resolve();
    const replacement = await stream.until('next tool round', state =>
      state.liveTools.length === 2 && state.liveTools.every(t => t.status === 'running') ? state : undefined);
    // Appending results and calls keeps the earlier projected rows for SSE.
    const prior = first.messages.find(message => message.calls?.length);
    expect(prior).toBeDefined();
    expect(replacement.messages.find(message => message.id === prior!.id)).toBe(prior);
    expect(replacement.messages.find(message => message.role === 'tool')).toMatchObject({ text: 'Views', pictureCount: 2, durationMs: expect.any(Number) });
    expect(JSON.stringify(replacement)).not.toContain(image.data);
    expect(replacement.messages.flatMap(message => message.calls?.map(call => call.id) ?? []))
      .toEqual(['reused', 'second', 'reused', 'last']);
    expect(replacement.runId).toEqual(expect.any(String));
    expect(replacement.runId).not.toBe(first.runId);

    // Slow reads here hold up no other chat.
    const other = await runtime.create();
    await runtime.submit(other.id, 'Another chat', 'other');
    expect((await settled(runtime, other.id, 2000)).status).toBe('idle');

    gates[3].resolve();
    await stream.until('last call finishing first', state => state.messages.find(m => m.callId === 'last'));
    gates[2].resolve();
    expect(await stream.until('finished run', state => state.status === 'running' ? undefined : state.status)).toBe('idle');
    expect(seen.slice(1)).toEqual(['new', '2', '3']);
  } finally {
    for (const gate of gates) gate.resolve();
    await stream.close();
  }
}, 15_000);

it('lets other work in between tool calls that never wait', async () => {
  let turn = 0;
  const count = () => { turn++; next = setImmediate(count); };
  let next = setImmediate(count);
  onTestFinished(() => clearImmediate(next));
  const turns = new Set<number>();
  const extension = defineExtension({ name: 'test.busy', tools: [defineTool({
    name: 'step', description: 'Take one step.', parameters: obj({}), async execute() { turns.add(turn); return {}; }
  })] });
  const runtime = await open({
    extensions: [extension], agent: { model: 'faux/faux-1', instructions: '' },
    mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult') ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(Array.from({ length: 5 }, () => fauxToolCall('step', {})), { stopReason: 'toolUse' })
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Take five steps', 'one');
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Done.');
  expect(turns.size).toBe(5);
});

it('sends attachment content to the model and retains only display metadata in history and snapshots', async () => {
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'cGl4ZWxz' };
  const page = { type: 'text' as const, text: 'Page 1: original PDF text' };
  const picture = { id: 'pic', name: 'sample.png', mimeType: 'image/png' };
  const pdf = { id: 'doc', name: 'report.pdf', mimeType: 'application/pdf', mode: 'text' };
  const prepare = vi.fn(async () => [{ ...picture, parts: [image] }, { ...pdf, parts: [page] }]);
  let received: unknown;
  const runtime = await open({ mockResponse(context) {
    received = withoutRequestTime(context.messages.findLast(message => message.role === 'user')!);
    return fauxAssistantMessage('Received both attachments.');
  } });
  const { id } = await runtime.create();
  const note = { name: 'note.txt', text: 'Total 57' };
  const batch = { attachments: ['pic', note, 'doc'], prepare };
  const receipt = await runtime.submit(id, '', 'attachments', batch);
  const state = await settled(runtime, id);
  expect(prepare).toHaveBeenCalledExactlyOnceWith(['pic', 'doc'], true);
  expect(received).toEqual([image, { type: 'text', text: 'File: "note.txt"\n<file>\nTotal 57\n</file>' }, page]);
  expect(state.messages[0]).toMatchObject({ text: '', attachments: [picture, note, pdf] });
  expect(JSON.stringify(state)).not.toContain(image.data);
  expect(JSON.stringify(state)).not.toContain(page.text);

  await runtime.close();
  const reopened = await open({ dataDir: roots[0] });
  expect((await reopened.history(id, Number.MAX_SAFE_INTEGER)).messages).toEqual(state.messages);
  expect(await reopened.submit(id, '', 'attachments', batch)).toEqual(receipt);
  for (const attachments of [[note, 'pic', 'doc'], ['doc', note, 'pic']]) {
    await expect(reopened.submit(id, '', 'attachments', { ...batch, attachments })).rejects.toMatchObject({ status: 409 });
  }
  await expect(reopened.submit(id, 'new text', 'attachments', batch)).rejects.toMatchObject({ status: 409 });
  expect(prepare).toHaveBeenCalledTimes(1);
});

it('answers a file from Telegram, and says there why one is refused', async () => {
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'cGl4ZWxz' };
  const picture = { id: 'pic', name: 'photo.jpg', mimeType: 'image/jpeg' };
  const received: unknown[] = [];
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const directMessenger = { name: 'Telegram', destination: 'test' as string | undefined, send };
  vi.stubEnv('DEEPSEEK_API_KEY', 'local-test');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const runtime = await open({ agent: { model: 'faux/faux-1', instructions: '' }, apiModels: ['deepseek/deepseek-v4-pro'], directMessenger, mockResponse(context) {
    received.push(withoutRequestTime(context.messages.findLast(message => message.role === 'user')!));
    return fauxAssistantMessage('A cat.');
  } });
  const prepare = vi.fn(async () => [{ ...picture, parts: [image] }]);
  await runtime.receiveDirectMessage('1', 'What is this?', prepare);
  await runtime.receiveDirectMessage('1', 'What is this?', prepare);
  await eventually(() => expect(send.mock.calls.map(([reply]) => reply)).toMatchObject([{ messageId: '1', text: 'A cat.' }]));
  expect(prepare).toHaveBeenCalledExactlyOnceWith(true);
  expect(received).toEqual([[{ type: 'text', text: 'What is this?' }, image]]);
  const [{ id }] = await runtime.list();
  expect((await runtime.get(id)).messages[0]).toMatchObject({ text: 'What is this?', attachments: [picture] });
  await runtime.receiveDirectMessage('2', '', async () => { throw new RuntimeError(415, 'Choose a PDF.'); });
  await eventually(() => expect(send.mock.lastCall?.[0]).toEqual({ messageId: '2', text: 'Choose a PDF.', plain: true }));
  await expect(runtime.receiveDirectMessage('3', '', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
  // The file goes only to the model that was selected when it came, and nowhere once the bot is disconnected.
  await runtime.receiveDirectMessage('3', '', async () => {
    await runtime.configure(id, { model: 'deepseek/deepseek-v4-pro' });
    return prepare();
  });
  await eventually(() => expect(send.mock.lastCall?.[0]).toEqual({ messageId: '3', text: expect.stringContaining('The model changed'), plain: true }));
  await runtime.receiveDirectMessage('4', '', async () => {
    directMessenger.destination = undefined;
    return prepare();
  });
  expect((await runtime.get(id)).messages).toHaveLength(2);
  expect(received).toHaveLength(1);
});

it('lets saved chats publish and revise artifacts without putting the source in snapshots', async () => {
  const old = await open();
  const { id } = await old.create();
  const other = (await old.create()).id;
  await old.close();

  const html = '<!doctype html><button>First</button>';
  const revised = html.replace('First', 'Second');
  let originalId = '';
  const runtime = await open({ dataDir: roots[0], extensions: [webArtifactsExtension], agent: { model: 'faux/faux-1', instructions: 'Publish a demo in chat.' }, mockResponse(ctx) {
    const input = ctx.messages.findLastIndex(message => message.role === 'user');
    const action = inputText(ctx.messages[input]);
    const result = ctx.messages.slice(input + 1).findLast(message => message.role === 'toolResult');
    expect(getCurrentTools(ctx.messages).map(tool => tool.name)).toContain('publish_web_artifact');
    if (action === 'make' && !result) {
      return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Demo', html }), { stopReason: 'toolUse' });
    }
    if (action === 'revise' && !result) {
      return fauxAssistantMessage(fauxToolCall('read_web_artifact', { id: originalId }), { stopReason: 'toolUse' });
    }
    if (action === 'revise' && result?.toolName === 'read_web_artifact') {
      expect(contentText(result.content)).toBe(html);
      return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Demo', html: revised, revises: originalId }), { stopReason: 'toolUse' });
    }
    if (action === 'cross-chat' && !result) {
      return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Other', html, revises: originalId }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Done.');
  } });
  await runtime.submit(id, 'make', 'first');
  const first = await settled(runtime, id);
  const original = first.messages.find(msg => msg.artifact)?.artifact;
  expect(original).toMatchObject({ conversationId: id, title: 'Demo' });
  originalId = original!.id;
  expect(JSON.stringify(first)).not.toContain(html);
  // A published artifact sits between its call and its tool result, right at the page boundary.
  const result = first.messages.find(message => message.name === 'publish_web_artifact')!;
  const page = await runtime.history(id, Number(result.id.split('.')[0]), { size: 2 });
  expect(page.messages.map(message => message.role)).toEqual(['assistant', 'tool', 'tool']);
  expect(page.messages[0].calls?.[0].id).toBe(result.callId);
  await runtime.submit(id, 'revise', 'second');
  const second = await settled(runtime, id);
  const revision = second.messages.find(msg => msg.artifact?.revises === originalId)?.artifact;
  expect(revision).toMatchObject({ conversationId: id, title: 'Demo', revises: originalId });
  expect(JSON.stringify(second)).not.toContain('doctype');
  await expect(runtime.branch(id, first.messages.find(m => m.calls?.length)!.id, crypto.randomUUID())).rejects.toMatchObject({ status: 409 });
  const branch = await runtime.branch(id, first.messages.at(-1)!.id, crypto.randomUUID());
  expect(await runtime.webArtifact(branch.id, originalId)).toEqual({ title: 'Demo', html });
  await expect(runtime.webArtifact(branch.id, revision!.id)).rejects.toMatchObject({ status: 404 });
  await runtime.submit(other, 'cross-chat', 'other');
  const denied = await settled(runtime, other);
  expect(denied.messages.some(msg => msg.artifact)).toBe(false);
  expect(denied.messages.find(msg => msg.name === 'publish_web_artifact')).toMatchObject({ failed: true });
  await expect(runtime.webArtifact(other, originalId)).rejects.toMatchObject({ status: 404 });
  await runtime.close();

  const reopened = await open({ dataDir: roots[0] });
  expect(await reopened.webArtifact(id, originalId)).toEqual({ title: 'Demo', html });
  expect(await reopened.webArtifact(id, revision!.id)).toEqual({ title: 'Demo', html: revised, revises: originalId });
  expect((await reopened.history(id, Number.MAX_SAFE_INTEGER)).messages).toEqual(second.messages);
});

it('keeps metadata and the selected model across restart, validates changes and rejects archived submissions', async () => {
  const first = await open();
  const { id } = await first.create({ title: 'Scratch' });
  await expect(first.configure(id, { title: 'Wrong', model: 'faux/missing' })).rejects.toMatchObject({ status: 400 });
  expect((await first.get(id)).title).toBe('Scratch');
  await first.configure(id, { title: 'Questions', archived: true });
  await first.close();
  const second = await open({ dataDir: roots[0] });
  expect(await second.list()).toMatchObject([{ id, title: 'Questions', archived: true, model: 'faux/faux-1' }]);
  await expect(second.submit(id, 'Hello', 'second')).rejects.toMatchObject({ status: 409 });
  await second.configure(id, { archived: false });
  await second.submit(id, 'Hello', 'second');
  expect((await settled(second, id)).status).toBe('idle');
});

it('reads through the workspace rather than the host when both offer a reader', async () => {
  const reader = (name: string, result: string) => defineExtension({ name, tools: [defineTool({
    name: 'read', description: 'Read a project file.', parameters: obj({}),
    execute: async () => ({ output: [{ type: 'text', text: result }] })
  })] });
  const runtime = await open({
    agent: { instructions: '' },
    extensions: [reader('pilot.project-read', 'host'), reader('pilot.coding', 'workspace')],
    mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult') ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('read', {}), { stopReason: 'toolUse' })
  });
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'Read the project.', 'read');
  expect((await settled(runtime, chat.id)).messages.find(message => message.role === 'tool')?.text).toBe('workspace');
});

it('keeps request times stable across turns and reopen without changing visible history', async () => {
  const sent: UserMessage[][] = [];
  const options: Partial<RuntimeOptions> = { agent: { instructions: '' }, mockResponse: ctx => {
    sent.push(structuredClone(ctx.messages.filter(message => message.role === 'user')));
    return fauxAssistantMessage('Done.');
  } };
  let runtime = await open(options);
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'Latest news?', 'first');
  await settled(runtime, chat.id);
  await runtime.submit(chat.id, 'And now?', 'second');
  const before = await settled(runtime, chat.id);
  await runtime.close();

  runtime = await open({ ...options, dataDir: roots[0] });
  expect((await runtime.get(chat.id)).messages).toEqual(before.messages);
  await runtime.submit(chat.id, 'After reopening?', 'third');
  const after = await settled(runtime, chat.id);
  expect(sent[1][0]).toEqual(sent[0][0]);
  expect(sent[2].slice(0, 2)).toEqual(sent[1]);
  const visible = after.messages.filter(message => message.role === 'user');
  expect(visible.map(message => message.text)).toEqual(['Latest news?', 'And now?', 'After reopening?']);
  for (let i = 0; i < visible.length; i++) {
    const parts = sent[2][i].content;
    expect(Array.isArray(parts) && parts[0]).toEqual({ type: 'text', text: expect.stringContaining(new Date(visible[i].timestamp!).toISOString()) });
  }
});

it('supplies the browser timezone to a model creating a 9 AM routine, and the routine’s own when it runs', async () => {
  using _clock = betweenRuns();
  const prompts: string[] = [];
  const runtime = await open({ mockResponse: ctx => {
    const prompt = getCurrentSystemPrompt(ctx.messages);
    if (prompts.push(prompt) > 1) return fauxAssistantMessage('Done.');
    const timezone = prompt.match(/browser timezone is ([^.]+)\./)?.[1];
    expect(timezone).toBe('Asia/Kolkata');
    expect(prompt).toContain('Do not ask for a timezone when this default resolves the request');
    return fauxAssistantMessage(fauxToolCall('create_routine', {
      name: 'Morning report', prompt: 'Summarize the morning news.',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: timezone! }
    }), { stopReason: 'toolUse' });
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Give me a news report every morning at 9 AM.', 'morning', { timezone: 'Asia/Kolkata' });
  const state = await approved(runtime, id);
  expect(state.messages.find(message => message.name === 'create_routine')).toMatchObject({ failed: false });
  const [routine] = await runtime.routines.list(id);
  expect(routine.schedule).toEqual({ kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Kolkata' });
  expect(new Date(routine.nextRunAt!).toISOString()).toMatch(/T03:30:00.000Z$/);

  await runtime.submit(id, 'I have travelled.', 'travel', { timezone: 'Europe/London' });
  await settled(runtime, id);
  await runtime.routines.run(id, routine.id);
  await settled(runtime, id);
  expect(prompts.at(-1)).toContain('Use Asia/Kolkata for relative dates');
  expect(prompts.at(-1)).not.toContain('browser timezone is');
  await runtime.submit(id, 'Thanks.', 'thanks');
  await settled(runtime, id);
  expect(prompts.at(-1)).toContain('browser timezone is Europe/London');
  expect(prompts.at(-1)).not.toContain('saved routine');
});

it('keeps each tool result on the page of its call, and reads a long reply in one page', async () => {
  let rounds = 0;
  const look = { name: 'look', description: 'Look', parameters: obj({}), execute: async () => ({ content: [{ type: 'text' as const, text: 'Seen' }], details: {} }) };
  const runtime = await open({ extensions: [{ name: 'look', tools: [look] }], mockResponse: () => ++rounds > 11 ? fauxAssistantMessage('Done.')
    : fauxAssistantMessage([1, 2, 3, 4].map(() => fauxToolCall('look', {})), { stopReason: 'toolUse' }) });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Look around', 'look');
  const last = await settled(runtime, id);
  expect(last.messages.some(message => message.role === 'user')).toBe(false);
  let before = last.before, pages = 0;
  while (before !== undefined) {
    const page = await runtime.history(id, before);
    const calls = new Set(page.messages.flatMap(message => message.calls?.map(call => call.id) ?? []));
    // A 24-entry page can finish its last round without loading unrelated earlier rounds.
    expect(page.messages.length).toBeLessThanOrEqual(24 + 4);
    expect(page.messages.filter(message => message.role === 'tool' && !calls.has(message.callId!))).toEqual([]);
    before = page.before;
    pages++;
  }
  expect(pages).toBeGreaterThan(1);
  const whole = await runtime.history(id, last.before!, { size: 200 });
  expect(whole.before).toBeUndefined();
  expect(whole.messages[0]).toMatchObject({ role: 'user', text: 'Look around' });
  const forward = await runtime.history(id, last.before!, { from: 1, size: 200 });
  expect(forward).toEqual({ messages: whole.messages, before: undefined, next: null });
  await expect(runtime.history(id, last.before!, { size: 0 })).rejects.toMatchObject({ status: 400 });
  const around = await runtime.history(id, last.before!, { around: Number(whole.messages[4].id.split('.')[0]), size: 3 });
  expect(around.messages).toEqual(whole.messages.slice(3, 6));
});

it('pages a transcript larger than the live window in chronological order without gaps', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('ok') });
  const { id } = await runtime.create();
  const inputs = Array.from({ length: 32 }, (_, i) => `Message ${i}`);
  for (const [i, text] of inputs.entries()) {
    await runtime.submit(id, text, String(i));
    await settled(runtime, id);
  }
  const last = await runtime.get(id);
  expect(last.before).toBeDefined();
  const transcript = [...last.messages];
  let before = last.before;
  while (before !== undefined) {
    const page = await runtime.history(id, before);
    before = page.before;
    transcript.unshift(...page.messages);
  }
  expect(transcript.filter(m => m.role === 'user').map(m => m.text)).toEqual(inputs);
  expect(new Set(transcript.map(m => m.id)).size).toBe(transcript.length);
  const anchor = transcript[28];
  const around = await runtime.history(id, last.before!, { around: Number(anchor.id.split('.')[0]) });
  expect(around.messages).toContainEqual(anchor);
  expect(around.before).toBeDefined();
  expect(around.next).toBeDefined();
  const forward = [...around.messages];
  let from = around.next;
  while (from) {
    const page = await runtime.history(id, last.before!, { from });
    if (page.next) expect(page.next).toBeGreaterThan(from);
    forward.push(...page.messages);
    from = page.next;
  }
  expect(from).toBeNull();
  expect([...forward, ...last.messages]).toEqual(transcript.slice(transcript.findIndex(m => m.id === forward[0].id)));
  const info = await runtime.sessionInfo(id);
  expect(info.messages).toEqual({ total: inputs.length * 2 + 1, user: inputs.length, assistant: inputs.length, toolCalls: 0, toolResults: 0 });
  expect(last.contextWindow.source).toBe('reported');
  expect(last.contextWindow.used).toBeGreaterThan(0);
  expect(last.contextWindow.used).toBeLessThan(info.tokens.total);
  expect(last.contextWindow.limit).toBeGreaterThan(last.contextWindow.used);
});

it('reports session info for a saved conversation including cached tokens and tool spend', async () => {
  const extension = defineExtension({ name: 'test.usage', tools: [defineTool({
    name: 'meter', description: 'Run a metered tool.', parameters: obj({}),
    execute: async () => ({
      output: [{ type: 'text', text: 'ok' }],
      usage: { input: 3, cacheRead: 10, cacheWrite: 7, output: 1, totalTokens: 21,
        cost: { input: 0.1, output: 0.1, cacheRead: 0.1, cacheWrite: 0.1, total: 0.4 } }
    })
  })] });
  const runtime = await open({
    extensions: [extension], agent: { model: 'faux/faux-1', instructions: '' },
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult') ? { ...fauxAssistantMessage('ok'), durationMs: 17 }
      : { ...fauxAssistantMessage(fauxToolCall('meter', {}), { stopReason: 'toolUse' }), durationMs: 31 }
  });
  const { id } = await runtime.create();
  expect(await runtime.sessionInfo(id)).toMatchObject({
    id, storage: join(roots[0], 'durable.sqlite'), messages: { total: 0 }, timing: { modelMs: 0, toolMs: 0 }, tokens: { total: 0 }, cost: 0
  });
  await runtime.submit(id, 'Run the meter.', 'meter');
  await settled(runtime, id);
  const info = await runtime.sessionInfo(id);
  expect(info.messages).toEqual({ total: 5, user: 1, assistant: 2, toolCalls: 1, toolResults: 1 });
  expect(info.timing.modelMs).toBe(48);
  expect(info.timing.toolMs).toBeGreaterThanOrEqual(0);
  expect(info.cost).toBe(0.4);
  expect(info.tools).toEqual([{ tool: 'meter', input: 3, cached: 10, cacheWrite: 7, output: 1, cost: 0.4 }]);
  expect(info.models).toHaveLength(1);
  const model = info.models[0];
  expect(model).toMatchObject({ model: 'faux/faux-1', cost: 0 });
  expect(info.tokens.cached).toBe(model.cached + 10);
  expect(info.tokens.uncached).toBe(model.input + model.cacheWrite + 10);
  expect(info.tokens.input).toBe(info.tokens.uncached + info.tokens.cached);
  expect(info.tokens.total).toBe(info.tokens.input + info.tokens.output);
});

it('retrieves remembered questions from transcripts saved before the first search', async () => {
  const corpus = [
    {
      title: 'Monday notes', text: 'Restore the backup into a private directory. Stop the host before extracting the archive.',
      questions: ['Where did we discuss restoring the backup?', 'When should I stop the host?', 'extract archives']
    },
    {
      title: 'Lunch break', text: 'The browser reconnects over server-sent events. Slow consumers receive a replacement snapshot.',
      questions: ['How does the browser reconnect?', 'server sent events', 'What happens to slow consumers?']
    },
    {
      title: 'July conversation', text: 'The kitchen tap needs a replacement washer. The plumber is coming Thursday afternoon.',
      questions: ['Which washer fits the kitchen tap?', 'when is the plumber coming?', 'Thursday afternoon']
    },
    {
      title: 'Follow up', text: 'Pick up the Kyoto rail passes at the station. The hotel holds luggage until check-in.',
      questions: ['Where are the rail passes?', 'Which hotel holds luggage?', 'Kyoto station']
    },
    {
      title: 'Vocabulary', text: 'ᎣᏏᏲ, ᲗᲑᲘᲚᲘᲡᲘ, გორი, Tiếng Việt',
      questions: ['ᎣᏏᏲ', 'ᲗᲑᲘᲚᲘᲡᲘ', 'ᲒᲝᲠᲘ', 'tieng', '"Tiếng Việt"'.normalize('NFD')]
    }
  ];
  const first = await open({ mockResponse: () => fauxAssistantMessage('Saved for later.') });
  for (const item of corpus) {
    const chat = await first.create({ title: item.title });
    await first.submit(chat.id, item.text, 'notes');
    await settled(first, chat.id);
  }
  await first.close();
  const runtime = await open({ dataDir: roots[0], mockResponse: () => fauxAssistantMessage('Use the silver padlock.') });
  for (const item of corpus) {
    for (const question of item.questions) {
      const results = await runtime.search(question);
      expect(results[0]?.title, question).toBe(item.title);
      expect(item.text).toContain(results[0].snippet);
    }
  }
  const titleOnly = await runtime.search('NDAY NO');
  expect(titleOnly[0]).toMatchObject({ title: 'Monday notes', snippet: null });
  expect(titleOnly[0]).not.toHaveProperty('messageId');
  const id = titleOnly[0].id;
  await runtime.submit(id, 'How do we secure the gate?', 'follow-up');
  const reply = (await settled(runtime, id)).messages.at(-1)!;
  const [a, b] = await Promise.all([runtime.search('padlock'), runtime.search('padlock')]);
  expect(a).toEqual(b);
  expect(a).toMatchObject([{ id, snippet: 'Use the silver padlock.', messageId: reply.id }]);
  await runtime.configure(id, { archived: true });
  expect(await runtime.search('padlock')).toEqual([]);
  expect(await runtime.search('padlock', true)).toEqual([{ ...a[0], archived: true }]);
  await runtime.configure(id, { archived: false, title: 'New title' });
  expect(await runtime.search('padlock')).toMatchObject([{ title: 'New title' }]);
  expect(await runtime.search('NDAY NO')).toEqual([]);
  expect(await runtime.search('")):*')).toEqual([]);
});

it('keeps overlapping messages when a live window slides, even across hidden and multi-message entries', async () => {
  using opened = vi.spyOn(Harness, 'open');
  const runtime = await open();
  const { id } = await runtime.create(), key = Number(id) as ConversationId;
  const harness: Harness = await opened.mock.results[0].value;
  const stream = follow(runtime, id);
  const fill = (text: string) => harness.commit(async tx => {
    for (let i = 0; i < 2 * transcriptPageSize - 2; i++) await tx.appendEntry(key, { kind: 'test.row', model: [fauxAssistantMessage(text)] });
    await tx.appendEntry(key, { kind: 'test.pair', model: [fauxAssistantMessage('One'), fauxAssistantMessage('Two')] });
    await tx.appendEntry(key, { kind: 'test.hidden' });
  }, BACKGROUND_CONTEXT);
  try {
    await stream.until('opening', s => s.messages);
    await fill('First');
    const before = await stream.until('first page', s => s.messages.at(-1)?.text === 'Two' ? s.messages : undefined);
    await harness.commit(tx => tx.appendEntry(key, { kind: 'test.row', model: [fauxAssistantMessage('Next')] }), BACKGROUND_CONTEXT);
    const moved = await stream.until('next entry', s => s.messages.at(-1)?.text === 'Next' ? s.messages : undefined);
    expect(moved).toEqual((await runtime.get(id)).messages);
    expect(moved.at(-2)).toBe(before.at(-1));
    await fill('Later');
    const replaced = await stream.until('new page', s => s.messages[0]?.text === 'Later' ? s.messages : undefined);
    expect(replaced).toEqual((await runtime.get(id)).messages);
  } finally { await stream.close(); }
});

it('keeps pin order separate from chat age and search order across restarts', async () => {
  let runtime = await open();
  const a = await runtime.create({ title: 'Old notes' });
  const b = await runtime.create({ title: 'New notes' });
  const pin = (id: string, pinned = true) => runtime.configureSummary(id, { pinned });
  const now = Date.now();
  {
    using _clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    expect((await pin(b.id)).pinnedAt).toBe(now);
    expect((await pin(a.id)).pinnedAt).toBe(now + 1);
    expect((await pin(b.id)).pinnedAt).toBe(now);
  }
  expect(await runtime.search('notes')).toMatchObject([{ id: b.id, pinnedAt: now }, { id: a.id, pinnedAt: now + 1 }]);
  await runtime.configureSummary(a.id, { title: 'Renamed notes', archived: true });
  expect(await runtime.search('notes')).toMatchObject([{ id: b.id }]);
  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  expect(await runtime.search('notes', true)).toMatchObject([{ id: a.id, pinnedAt: now + 1 }]);
  await runtime.configureSummary(a.id, { archived: false });
  expect(await runtime.list()).toMatchObject([{ id: b.id }, { id: a.id, pinnedAt: now + 1, createdAt: a.createdAt }]);
  // Even overlapping edits receive the summary each one wrote.
  using _clock = vi.spyOn(Date, 'now').mockReturnValue(now - 100);
  const [clear, again] = await Promise.all([pin(a.id, false), pin(a.id)]);
  expect(clear).not.toHaveProperty('pinnedAt');
  expect(again.pinnedAt).toBe(now + 2);
});

it('restarts an interrupted transcript backfill at the first uncommitted page', async () => {
  using harnessOpen = vi.spyOn(Harness, 'open');
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Saved.') });
  const { id } = await runtime.create();
  for (const text of ['Lighthouse', 'Compass', 'Anchor']) {
    await runtime.submit(id, text, text);
    await settled(runtime, id);
  }
  const harness = await harnessOpen.mock.results[0].value;
  const chat = (await harness.conversation(Number(id) as ConversationId, BACKGROUND_CONTEXT))!;
  const read = chat.entries.bind(chat);
  const cancel = new AbortController();
  using entries = vi.spyOn(Object.getPrototypeOf(chat) as Conversation, 'entries');
  entries.mockImplementationOnce(async (...args) => {
    const page = await read(...args);
    expect(page.next).toBeDefined();
    cancel.abort();
    return page;
  });
  await expect(runtime.search('lighthouse', false, cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await runtime.search('lighthouse')).toMatchObject([{ id, snippet: 'Lighthouse' }]);
  expect(entries.mock.calls[1]).toEqual(entries.mock.calls[0]);
  expect(await runtime.search('anchor')).toMatchObject([{ id, snippet: 'Anchor' }]);
});

it('indexes visible text files and caps excerpts, keeping model-only attachment inputs out of search', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Thanks.') });
  const { id } = await runtime.create();
  const file = { id: 'doc', name: 'sample.pdf', mimeType: 'application/pdf', parts: [{ type: 'text' as const, text: 'extractedsecret' }] };
  await runtime.submit(id, 'See my attachment', 'files', {
    attachments: [file.id, { name: 'notes.txt', text: 'n'.repeat(600) + ' tailword' }], prepare: async () => [file]
  });
  const { messages } = await settled(runtime, id);
  expect(await runtime.search('extractedsecret')).toEqual([]);
  expect(await runtime.search('notes')).toMatchObject([{ id, messageId: messages[0].id }]);
  expect((await runtime.search('nnnn'))[0].snippet?.length).toBeLessThanOrEqual(240);
  expect((await runtime.search('tailword'))[0].snippet).toMatch(/^…n{23} tailword$/);
});

it('labels cut-off direct replies even without visible text', async () => {
  const send = vi.fn<DirectMessenger['send']>().mockResolvedValue(undefined);
  const mockResponse = vi.fn().mockReturnValueOnce(withSearchMetadata(fauxAssistantMessage('Earlier answer'), { sources: [{ url: 'https://example.org' }] }))
    .mockReturnValueOnce(fauxAssistantMessage('Partial text', { stopReason: 'length' }))
    .mockReturnValue(fauxAssistantMessage(fauxToolCall('skipped', { secret: 'private value' }), { stopReason: 'length' }));
  const runtime = await open({ directMessenger: { name: 'Telegram', destination: 'test', send }, mockResponse });
  for (const id of ['1', '2', '3']) {
    await runtime.receiveDirectMessage(id, 'Question ' + id);
    await eventually(() => expect(send).toHaveBeenCalledTimes(Number(id)));
  }
  const [{ id: conversationId }] = await runtime.list();
  const { messages } = await runtime.get(conversationId);
  const link = (text: string, label = 'Details in Pilot') => ({ conversationId, entry: parseInt(messages.findLast(message => message.text === text)!.id), label });
  expect(send.mock.calls.map(([msg]) => msg)).toEqual([
    { messageId: '1', text: 'Earlier answer', link: link('Earlier answer', 'Sources in Pilot') },
    { messageId: '2', text: 'Response cut short at the model’s output limit.\nPartial text', link: link('Partial text') },
    { messageId: '3', text: 'Response cut short at the model’s output limit. Pilot skipped the tool calls in this message.', link: link('') }
  ]);
  expect(mockResponse).toHaveBeenCalledTimes(4);
});
