import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { createRuntime, type PilotRuntime, type RuntimeOptions } from '../src/index.ts';
import * as schedule from '../src/routine-schedule.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import { waitForChat } from '../../../tests/faux.ts';
import { settled, skipRetryWaits } from './runtime-fixture.ts';

const nativeFetch = globalThis.fetch;
const item = { type: 'message', id: 'msg_1', role: 'assistant', content: [] };
const added = { type: 'response.output_item.added', output_index: 0, item };
const text = { type: 'response.output_text.delta', output_index: 0, delta: 'First words' };
const search = { type: 'response.web_search_call.searching', output_index: 0, item_id: 'search_1' };
const deepseekSearch = { choices: [{ delta: {}, server_tool_event: { type: 'call_started',
  call: { type: 'deepseek_web_search', id: 'search_1' } } }] };

function frames(...events: object[]) {
  return events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
}

function answer(res: ServerResponse, deepseek = false, content = 'Second attempt') {
  const done = { ...item, content: [{ type: 'output_text', text: content, annotations: [] }] };
  res.end(deepseek
    ? frames({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'
    : frames(added, { type: 'response.output_item.done', output_index: 0, item: done },
      { type: 'response.completed', response: { status: 'completed', output: [done] } }));
}

function fail(res: ServerResponse, status: number, headers: Record<string, string> = {}) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Unavailable' } }));
}

let runtime: PilotRuntime | undefined;
let dataDir: string;
let server: ReturnType<typeof createServer>;
let reply: (res: ServerResponse, attempt: number) => void;
let requests: { at: number; method?: string; path?: string; body: Record<string, unknown> }[];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'pilot-generation-'));
  requests = [];
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ at: Date.now(), method: req.method, path: req.url, body: JSON.parse(body) });
    res.setHeader('content-type', 'text/event-stream');
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  // Exercise the SDK and a real socket. Count POSTs at the receiving server.
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => nativeFetch(origin + new URL(url).pathname, init));
  vi.stubEnv('OPENAI_API_KEY', 'sk-offline-test');
  vi.stubEnv('DEEPSEEK_API_KEY', 'offline-test');
});

afterEach(async () => {
  server.closeAllConnections();
  await runtime?.close();
  runtime = undefined;
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

it.each([
  { header: 'retry-after', format: 'seconds', value: '61' },
  { header: 'retry-after', format: 'HTTP date', value: new Date(Date.now() + 3600_000).toUTCString() },
  { header: 'retry-after-ms', format: 'milliseconds', value: '61000' }
])('fails at once when the provider asks for a longer wait than Pilot allows, with $header ($format)', async ({ header, value }) => {
  reply = res => fail(res, 429, { [header]: value });
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1', hostedSearchEnabled: true });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Try once', 'one');
  expect((await settled(runtime, id, 4000)).failureReason).toBe('rate_limit');
  expect(requests).toHaveLength(1);
});

it('survives a provider outage of a minute after a tool round, running the tool once', async () => {
  using _retries = skipRetryWaits();
  const execute = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'Local result' }] }));
  const tool = defineTool({ name: 'test_tool', description: 'Return a result', parameters: obj({}), execute });
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool.name, arguments: '{}' };
  reply = (res, n) => {
    if (n === 1) return res.end(frames({ type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { status: 'completed', output: [call] } }));
    if (Date.now() < requests[1].at + 60_000) return fail(res, 503);
    answer(res);
  };
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1', extensions: [defineExtension({ name: 'test.tools', tools: [tool] })] });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Use the local tool', 'one-input');
  const chat = await settled(runtime, id, 4000);
  expect(chat.status).toBe('idle');
  expect(chat.messages.at(-1)?.text).toBe('Second attempt');
  expect(execute).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(9);
});

it('waits as long as Retry-After asks', async () => {
  using _retries = skipRetryWaits();
  reply = (res, n) => n === 1 ? fail(res, 429, { 'retry-after': '42' }) : answer(res);
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1' });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Later', 'one');
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(requests).toHaveLength(2);
  expect(requests[1].at - requests[0].at).toBeGreaterThanOrEqual(42_000);
});

it('ends the wait for a provider at the run deadline', async () => {
  const clock = manualClock();
  reply = res => fail(res, 503, { 'retry-after': '30' });
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1', clock, runTimeoutMs: 60_000 });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Later', 'one');
  await waitForChat(runtime, id, state => !!state.retry);
  await clock.advance(60_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  expect(requests).toHaveLength(1);
});

it('keeps a retry delay across restart and isolates it from other chats', async () => {
  const clock = manualClock();
  using _now = vi.spyOn(Date, 'now').mockImplementation(clock.now);
  using _timers = vi.spyOn(schedule, 'wallClockTimer').mockImplementation(clock.setTimer);
  reply = (res, n) => n > 2 ? answer(res) : fail(res, 503, { 'Retry-After': n === 1 ? '3' : 'invalid' });
  const options = { dataDir, openaiModel: 'gpt-5.1' };
  runtime = await createRuntime(options);
  const a = await runtime.create();
  await runtime.submit(a.id, 'Later', 'one');
  const wait = async (id: string) => (await waitForChat(runtime!, id, state => !!state.retry)).retry!;
  const scheduled = await wait(a.id);
  expect(scheduled.at - scheduled.from).toBe(3000);
  await runtime.close();
  runtime = await createRuntime(options);
  expect(await wait(a.id)).toEqual(scheduled);
  const b = await runtime.create();
  await runtime.submit(b.id, 'Sooner', 'two');
  const other = await wait(b.id);
  expect(other.at - other.from).toBe(500);
  await clock.advance(500);
  expect((await settled(runtime, b.id)).status).toBe('idle');
  expect((await runtime.get(a.id)).retry).toEqual(scheduled);
  await runtime.stop(a.id);
  expect(requests).toHaveLength(3);
});

it('sends the current configured model and thinking setting only in the request prompt', async () => {
  reply = (res, n) => answer(res, requests[n - 1].body.model === 'deepseek-flash');
  const options = { dataDir, openaiModel: 'gpt-5.1', deepseekModel: 'deepseek-flash' };
  runtime = await createRuntime(options);
  const { id } = await runtime.create({ thinkingLevel: 'low' });
  for (const turn of ['first', 'second']) {
    await runtime.submit(id, 'Which model are you?', turn);
    expect((await settled(runtime, id)).status).toBe('idle');
  }
  const [first, second] = requests.map(({ body }) => body.input as unknown[]);
  expect(first[0]).toMatchObject({ role: 'developer', content: expect.stringContaining('openai/gpt-5.1 with thinking set to low') });
  expect(second.slice(0, first.length)).toEqual(first);
  await runtime.configure(id, { model: 'deepseek/deepseek-flash', thinkingLevel: null });
  await runtime.close();
  runtime = await createRuntime(options);
  await runtime.submit(id, 'And now?', 'third');
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(requests).toHaveLength(3);
  const messages = requests[2].body.messages as unknown[];
  expect(messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('deepseek/deepseek-flash with thinking set to Auto') });
  expect(JSON.stringify(messages)).not.toContain('openai/gpt-5.1');
  expect(JSON.stringify(requests)).not.toContain('offline-test');
  expect(JSON.stringify((await runtime.get(id)).messages)).not.toContain('with thinking set to');
});

it('uses the instruction below a link and leaves attachment contents out of the title request', async () => {
  reply = (res, n) => answer(res, false, n === 1 ? 'Saved the guide.' : 'Save garden guide to reading list');
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1' });
  const title = 'https://example.org/garden';
  const { id } = await runtime.create({ title, autoTitle: true });
  await runtime.submit(id, title + '\n\nSave to reading list', 'one', { attachments: [{ name: 'draft.txt', text: 'Private draft' }] });
  expect((await waitForChat(runtime, id, s => s.title !== title)).title).toBe('Save garden guide to reading list');
  const input = JSON.stringify(requests[1].body.input);
  expect(input).toContain('Save to reading list');
  expect(input).not.toContain('Private draft');
});

it('titles only the first and fifth successful exchanges, without tools or duplicate requests on replay', async () => {
  const kept = Promise.withResolvers<void>();
  reply = (res, n) => {
    answer(res, false, n === 2 ? 'KEEP' : n === 7 ? 'Garden planting schedule' : 'April planting advice');
    if (n === 2) kept.resolve();
  };
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-6.3-astra', hostedSearchEnabled: true });
  const { id } = await runtime.create({ title: 'Hello', autoTitle: true });
  for (let turn = 1; turn <= 6; turn++) {
    const prompt = 'Planting question ' + turn;
    await runtime.submit(id, prompt, String(turn));
    if (turn === 1) {
      await runtime.submit(id, prompt, String(turn));
      await kept.promise;
    }
    const state = turn === 5 ? await waitForChat(runtime, id, s => s.title !== 'Hello') : await settled(runtime, id);
    expect(state).toMatchObject({ status: 'idle', title: turn < 5 ? 'Hello' : 'Garden planting schedule' });
    expect(requests).toHaveLength(turn + (turn < 5 ? 1 : 2));
  }
  for (const { body } of [requests[1], requests[6]]) {
    expect(body.tools ?? []).toEqual([]);
    expect(body.prompt_cache_options).toEqual({ mode: 'explicit' });
    expect(JSON.stringify(body)).toContain('KEEP');
    expect(JSON.stringify(body.input)).toContain('April planting advice');
  }
  expect(JSON.stringify(requests[6].body.input).match(/Planting question \d/g))
    .toEqual(['Planting question 1', 'Planting question 2', 'Planting question 3', 'Planting question 4', 'Planting question 5']);
  expect((await runtime.get(id)).messages).toHaveLength(12);
});

it('waits for a complete answer to generate the first title', async () => {
  const done = { ...item, content: [{ type: 'output_text', text: 'Partial', annotations: [] }] };
  reply = (res, n) => {
    if (n !== 1) return answer(res, false, n === 2 ? 'April planting advice' : 'Garden planting schedule');
    res.end(frames(added, { type: 'response.output_item.done', output_index: 0, item: done },
      { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [done] } }));
  };
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1' });
  const { id } = await runtime.create({ title: 'Hello', autoTitle: true });
  await runtime.submit(id, 'Garden', 'one');
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Partial');
  await runtime.submit(id, 'What can I plant in April?', 'two');
  expect((await waitForChat(runtime, id, s => s.title !== 'Hello')).title).toBe('Garden planting schedule');
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests[2].body.input)).toContain('April planting advice');
});

/** Gives a new chat its title, with one request for the reply and one for the title. An earlier reply's title request comes first. */
async function titleAnotherChat() {
  const { id } = await runtime!.create({ title: 'Untitled', autoTitle: true });
  await runtime!.submit(id, 'Plan a garden', 'another');
  await waitForChat(runtime!, id, s => s.title !== 'Untitled');
}

it('protects even an identical manual rename while a title request is in flight', async () => {
  const titleRequest = Promise.withResolvers<ServerResponse>();
  reply = (res, n) => { if (n === 2) titleRequest.resolve(res); else answer(res); };
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1' });
  const { id } = await runtime.create({ title: 'Keep this title', autoTitle: true });
  await runtime.submit(id, 'Plan a garden', 'first');
  const pending = await titleRequest.promise;
  expect((await runtime.get(id)).status).toBe('idle');
  await runtime.configure(id, { title: 'Keep this title' });
  answer(pending, false, 'Unwanted replacement');
  for (let turn = 2; turn <= 5; turn++) {
    await runtime.submit(id, 'Continue', String(turn));
    expect((await settled(runtime, id)).status).toBe('idle');
  }
  await titleAnotherChat();
  expect((await runtime.get(id)).title).toBe('Keep this title');
  expect(requests).toHaveLength(6 + 2);
});

it('skips automatic titles for explicit names and Local echo', async () => {
  reply = res => answer(res);
  const mockResponse = vi.fn(() => fauxAssistantMessage('Local reply'));
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1', mockResponse });
  for (const settings of [{}, { autoTitle: true, model: 'faux/faux-1' }]) {
    const { id } = await runtime.create({ title: 'Original', ...settings });
    await runtime.submit(id, 'Plan a garden', 'first');
    expect((await settled(runtime, id)).status).toBe('idle');
  }
  await titleAnotherChat();
  expect(requests).toHaveLength(1 + 2);
  expect(mockResponse).toHaveBeenCalledOnce();
});

it.each(['before output', 'after text', 'after OpenAI search', 'after DeepSeek search'] as const)(
  'handles a provider disconnect %s', async stage => {
    const early = stage === 'before output';
    using _retries = early ? skipRetryWaits() : undefined;
    const hosted = stage.endsWith('search');
    const deepseek = stage === 'after DeepSeek search';
    const model = deepseek ? 'deepseek-flash' : 'gpt-5.1';
    const options: RuntimeOptions = {
      dataDir, ...(deepseek ? { deepseekModel: model } : { openaiModel: model }),
      hostedSearchEnabled: hosted, agent: { instructions: '' }
    };
    let first: ServerResponse;
    reply = (res, attempt) => {
      if (attempt > 1) return answer(res, deepseek);
      first = res;
      if (early) return res.destroy();
      res.write(hosted ? frames(deepseek ? deepseekSearch : search) : frames(added, text));
    };
    runtime = await createRuntime(options);
    const { id } = await runtime.create();
    const receipt = await runtime.submit(id, 'Please answer', 'one-input');
    if (!early) {
      const state = await waitForChat(runtime, id, s => hosted ? !!s.liveSearches?.length : !!s.partial);
      if (hosted) {
        expect(state.partial).toBe('');
        expect(state.liveTools).toEqual([]);
        expect(state.liveSearches).toEqual([{ id: 'search_1', status: 'running', startedAt: expect.any(Number) }]);
      } else expect(state.partial).toBe('First words');
      first!.destroy();
    }
    const result = await settled(runtime, id, 4000);
    await runtime.close();
    runtime = await createRuntime(options);
    expect((await runtime.get(id)).messages).toEqual(result.messages);
    expect(await runtime.submit(id, 'Please answer', 'one-input')).toEqual(receipt);
    expect(requests).toHaveLength(early ? 2 : 1);
    for (const request of requests) expect(request).toMatchObject({
      method: 'POST', path: deepseek ? '/chat/completions' : '/v1/responses', body: { model, stream: true }
    });
    if (early) expect(requests[1].body.input).toEqual(requests[0].body.input);
    if (hosted) expect(requests[0].body.tools).toContainEqual({ type: deepseek ? 'deepseek_web_search' : 'web_search' });
    expect([!!result.resumableRunId, !!result.unanswered]).toEqual([!early, hosted]);
    expect(result).toMatchObject(early ? { status: 'idle' } : { status: 'failed', error: 'model error', failureReason: 'interrupted' });
    expect(result.messages.at(-1)).toMatchObject(early ? { text: 'Second attempt', failed: false }
      : { failed: true, calls: [], text: hosted ? '' : 'First words',
        ...(hosted && { searches: [{ id: 'search_1', status: 'interrupted' }] }) });
  }
);

it('publishes the first text early, throttles later text and resumes after Stop', async () => {
  const arm = schedule.wallClockTimer;
  // Hold normal partials until released. A slow machine can still publish the first text.
  let scheduled: PromiseWithResolvers<void> | undefined;
  let tick: (() => void) | undefined;
  using _timer = vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, delay, options) => {
    if (options.background || delay !== 100) return arm(callback, delay, options);
    tick = callback;
    scheduled?.resolve();
    return () => { tick = undefined; };
  });
  let stream: ServerResponse;
  reply = (res, n) => {
    if (n > 1) return answer(res);
    stream = res;
    res.write(frames(added, { ...text, delta: '' }, text));
  };
  const options = { dataDir, openaiModel: 'gpt-5.1' };
  runtime = await createRuntime(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Please answer', 'one-input');
  expect((await waitForChat(runtime, id, s => !!s.partial)).partial).toBe(text.delta);
  expect(tick).toBeUndefined();
  scheduled = Promise.withResolvers<void>();
  stream!.write(frames({ ...text, delta: ' again' }));
  await scheduled.promise;
  expect(tick).toBeDefined();
  expect((await runtime.get(id)).partial).toBe(text.delta);
  tick!();
  expect((await waitForChat(runtime, id, s => s.partial !== text.delta)).partial).toBe('First words again');
  await runtime.stop(id);
  expect((await settled(runtime, id)).status).toBe('stopped');
  await runtime.close();
  runtime = await createRuntime(options);
  const saved = await runtime.get(id);
  expect(saved.messages.at(-1)?.text).toBe('First words again');
  await runtime.resume(id, saved.resumableRunId!);
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(requests).toHaveLength(2);
  const input = requests[1].body.input as { role: string }[];
  expect(JSON.stringify(input.findLast(m => m.role === 'assistant'))).toContain('First words again');
  expect(JSON.stringify(input.filter(m => m.role === 'user'))).not.toContain('First words again');
});

it('ends its retries when the stream repeatedly ends after empty framing', async () => {
  using _retries = skipRetryWaits();
  reply = res => res.end(frames({ type: 'response.created', response: { id: 'resp_1' } }, added));
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1' });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Please answer', 'one-input');
  const failed = await settled(runtime, id, 4000);
  expect(requests).toHaveLength(8);
  expect(failed).toMatchObject({ status: 'failed', resumableRunId: expect.any(String), unanswered: true });
  expect(failed.messages.filter(m => m.role === 'assistant').map(m => [m.text, m.failed]))
    .toEqual(Array(8).fill(['', true]));
});

it('honors a search reported only in the failed response', async () => {
  const call = { id: 'search_1', type: 'web_search_call', status: 'completed' };
  reply = res => res.end(frames({ type: 'response.failed', response: {
    status: 'failed', error: { code: 'server_error', message: 'upstream stream read error' }, output: [call]
  } }));
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1', hostedSearchEnabled: true,
    agent: { instructions: '' } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Search', 'one-input');
  const failed = await settled(runtime, id, 4000);
  expect(failed.status).toBe('failed');
  expect(requests).toHaveLength(1);
  expect(failed.messages.at(-1)).toMatchObject({
    text: '', calls: [], failed: true, searches: [{ id: call.id, status: 'completed' }]
  });
});

it('remembers a text delta even if the provider later clears that text block', async () => {
  reply = res => res.end(frames(added, text, { type: 'response.output_item.done', output_index: 0, item }));
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1' });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Please answer', 'one-input');
  expect(await settled(runtime, id, 4000)).toMatchObject({ status: 'failed', failureReason: 'interrupted' });
  expect(requests).toHaveLength(1);
});

it('retries unfinished local arguments and the next empty generation, executing the tool once', async () => {
  using _retries = skipRetryWaits();
  const execute = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'Local result' }] }));
  const tool = defineTool({ name: 'test_tool', description: 'Return a result', parameters: obj({}), execute });
  const extension = defineExtension({ name: 'test.tools', tools: [tool] });
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool.name, arguments: '{}' };
  const preface = { ...item, content: [{ type: 'output_text', text: 'Checking.', annotations: [] }] };
  reply = (res, attempt) => {
    if (attempt === 1) return res.end(frames({ type: 'response.output_item.added', output_index: 0,
      item: { ...call, arguments: '{' } }));
    if (attempt === 2) return res.end(frames(
      { type: 'response.output_item.done', output_index: 0, item: preface },
      { type: 'response.output_item.done', output_index: 1, item: call },
      { type: 'response.completed', response: { status: 'completed', output: [preface, call] } }
    ));
    if (attempt === 3) return res.destroy();
    answer(res);
  };
  runtime = await createRuntime({ dataDir, openaiModel: 'gpt-5.1', extensions: [extension],
    agent: { instructions: '' } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Use the local tool', 'one-input');
  expect((await settled(runtime, id, 4000)).status).toBe('idle');
  expect(requests).toHaveLength(4);
  for (const { body } of requests.slice(2)) {
    expect(body.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: call.call_id }));
  }
  expect(execute).toHaveBeenCalledOnce();
  expect((await runtime.get(id)).messages.filter(m => m.role === 'tool')).toMatchObject([
    { name: tool.name, text: 'Local result', failed: false }
  ]);
});

it('resumes a disconnected draft once after a restart and model switch, keeping completed work', async () => {
  const execute = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'Report queued. Receipt Q-372.' }] }));
  const tool = defineTool({ name: 'queue_report', description: 'Start a report', parameters: obj({}), execute });
  const options = { dataDir, openaiModel: 'gpt-5.1', deepseekModel: 'deepseek-flash', hostedSearchEnabled: true,
    agent: { instructions: '' }, extensions: [defineExtension({ name: 'test.reports', tools: [tool] })] };
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool.name, arguments: '{}' };
  const draft = 'Opening section\n' + 'Verified dispatch row.\n'.repeat(800) + 'Next check row 843';
  const citation = { type: 'url_citation', url: 'https://example.org/ledger', title: 'Page title' };
  reply = (res, attempt) => {
    if (attempt === 1) return res.end(frames({ type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { status: 'completed', output: [call] } }));
    if (attempt === 2) return res.end(frames(added, { ...text, delta: draft },
      { type: 'response.output_text.annotation.added', annotation: citation }));
    answer(res, true, 'Row 843 needs review.');
  };
  runtime = await createRuntime(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'Queue one report and write a handoff.', 'report');
  expect((await settled(runtime, id)).status).toBe('failed');
  expect(requests).toHaveLength(2);
  await runtime.close();
  runtime = await createRuntime(options);
  const saved = await runtime.configure(id, { model: 'deepseek/deepseek-flash' });
  expect(saved.messages.at(-1)).toMatchObject({ text: draft, failed: true });
  expect(saved.resumableRunId).toBeDefined();
  const resume = () => runtime!.resume(id, saved.resumableRunId!);
  const [first, duplicate] = await Promise.all([resume(), resume()]);
  expect(duplicate).toEqual(first);
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(requests).toHaveLength(3);
  const messages = requests[2].body.messages as { role: string }[];
  const history = JSON.stringify(messages);
  expect(JSON.stringify(messages.findLast(m => m.role === 'assistant'))).toContain('Next check row 843');
  expect(history.match(/Receipt Q-372/g)).toHaveLength(1);
  expect(history.match(/Next check row 843/g)).toHaveLength(1);
  expect(history).toContain(citation.url);
  expect(history).not.toContain(citation.title);
  expect(history).not.toContain('Opening section');
  expect(execute).toHaveBeenCalledOnce();
  expect((await runtime.get(id)).resumableRunId).toBeUndefined();
});
