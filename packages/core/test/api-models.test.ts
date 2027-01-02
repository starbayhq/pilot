import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempDisposableSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createModels } from '@earendil-works/pi-ai/models';
import { ApiConnections } from '../src/api-models.ts';
import pilot from '../../../package.json' with { type: 'json' };
import { eventually, runtimeFixture, settled, skipRetryWaits } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({});
function registry(path: string) {
  const models = createModels();
  return { models, connections: new ApiConnections(path, models, new AbortController().signal) };
}
const claude = 'anthropic/claude-sonnet-4-6';
const gemini = 'google/gemini-3.5-flash';
const go = 'opencode-go/kimi-k3';
const routed = 'openrouter/anthropic/claude-sonnet-4.6';

beforeEach(() => {
  for (const name of ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('ANTHROPIC_API_KEY', '  claude-key  ');
  vi.stubEnv('GEMINI_API_KEY', 'google-key');
  vi.stubEnv('OPENROUTER_API_KEY', 'router-key');
  vi.stubEnv('OPENCODE_API_KEY', 'go-key');
});
afterEach(() => vi.unstubAllEnvs());

it('requires explicit API model IDs and keeps saved chats on their original model across restarts', async () => {
  const first = await open({ apiModels: [routed, gemini, claude] });
  expect(first.models.map(m => m.id)).toEqual(['faux/faux-1', routed, gemini, claude]);
  expect(first.chatgpt.status().enabled).toBe(true);
  const chat = await first.create();
  expect(chat.model).toBe(routed);
  await first.close();

  const next = await open({ dataDir: roots[0] });
  expect(next.models.map(m => m.id)).toEqual(['faux/faux-1']);
  expect((await next.get(chat.id)).model).toBe(routed);
  await expect(next.submit(chat.id, 'hello', 'one')).rejects.toMatchObject({ status: 400 });
});

it('starts new chats with a provider from Settings instead of Local echo', async () => {
  const fireworks = 'fireworks/auto';
  const runtime = await open({});
  const old = await runtime.create();
  expect(old.model).toBe('faux/faux-1');
  // OpenCode Go cannot answer Telegram or run schedules, so it is never the automatic choice.
  await runtime.modelConnections.change('opencode-go', { models: ['kimi-k3'], useHost: true });
  expect(runtime.agent.model).toBe('faux/faux-1');
  await runtime.modelConnections.change('fireworks', { models: ['auto', 'accounts/fireworks/routers/glm-latest'], apiKey: 'saved' });
  expect(runtime.agent.model).toBe(fireworks);
  const chat = await runtime.create();
  expect(chat.model).toBe(fireworks);
  expect((await runtime.get(old.id)).model).toBe('faux/faux-1');
  await runtime.close();

  // A model in the server settings keeps its place ahead of one from Settings, until it is disconnected.
  const next = await open({ dataDir: roots[0], apiModels: [go, claude] });
  expect(next.agent.model).toBe(claude);
  await next.modelConnections.change('anthropic', { models: [], useHost: true });
  expect(next.agent.model).toBe(fireworks);
  await next.modelConnections.change('fireworks', { models: [], useHost: true });
  expect(next.agent.model).toBe('faux/faux-1');
  expect((await next.get(chat.id)).model).toBe(fireworks);
});

it('exposes only the selected chat models and resolves the server keys ahead of ambient credentials', async () => {
  vi.stubEnv('ANTHROPIC_OAUTH_TOKEN', 'wrong-oauth');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'wrong-token');
  vi.stubEnv('GOOGLE_API_KEY', 'wrong-google');
  using dir = mkdtempDisposableSync(join(tmpdir(), 'pilot-models-'));
  const { models, connections } = registry(dir.path);
  await connections.load([routed, claude, gemini, 'openrouter/openai/gpt-5.4', 'anthropic/claude-fable-5']);
  expect(models.getAllModels('openrouter').map(m => m.id)).toEqual(['anthropic/claude-sonnet-4.6', 'openai/gpt-5.4']);
  expect(models.getModel('openrouter', 'openai/gpt-5')).toBeUndefined();
  expect(models.getModel('anthropic', 'claude-fable-5')?.compat).not.toHaveProperty('allowedFallbackModels', expect.anything());
  for (const [provider, key] of [['anthropic', 'claude-key'], ['google', 'google-key'], ['openrouter', 'router-key']]) {
    expect((await models.getAuth(provider))?.auth.apiKey).toBe(key);
    expect(models.getProvider(provider)?.auth.oauth).toBeUndefined();
  }
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Authorization: Bearer other');
  await expect(models.getAuth('openrouter')).rejects.toThrow('OPENAI_CUSTOM_HEADERS');
});

it('sends Nexus Auto through Fireworks alongside explicit Pi models', async () => {
  vi.stubEnv('FIREWORKS_API_KEY', 'test-only');
  vi.stubEnv('OPENAI_ORG_ID', 'unrelated');
  using dir = mkdtempDisposableSync(join(tmpdir(), 'pilot-models-'));
  const { models, connections } = registry(dir.path);
  const glm = 'accounts/fireworks/routers/glm-latest';
  await connections.load(['fireworks/auto', 'fireworks/' + glm]);
  expect(models.getModels('fireworks').map(m => m.id)).toEqual(['auto', glm]);
  const chunk = { model: 'glm-5p3', choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] };
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }));
  const result = await models.completeSimple(models.getModel('fireworks', 'auto')!, { messages: [] }, { fetch: send, reasoning: 'high' });
  expect(result).toMatchObject({ stopReason: 'stop', model: 'auto', responseModel: 'glm-5p3' });
  const request = new Request(...send.mock.calls[0]);
  expect(request.url).toBe('https://api.fireworks.ai/inference/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer test-only');
  expect(request.headers.has('OpenAI-Organization')).toBe(false);
  expect(await request.json()).toMatchObject({ model: 'auto', stream: true, reasoning_effort: 'high' });
});

it.each([
  ['opencode-go/muse-ember-1.1-free', 'OPENCODE_API_KEY', 'test', 'unsupported chat model'],
  ['opencode-go/muse-spark-1.3-contributor', 'OPENCODE_API_KEY', 'test', 'unsupported chat model'],
  [go, 'OPENCODE_API_KEY', '', 'OPENCODE_API_KEY'],
  ['google/deep-research-preview-04-2026', 'GEMINI_API_KEY', 'test', 'unsupported chat model'],
  ['openrouter/google/gemini-2.5-flash-image', 'OPENROUTER_API_KEY', 'test', 'unsupported chat model'],
  [claude, 'ANTHROPIC_API_KEY', 'sk-ant-oat-test', 'ANTHROPIC_API_KEY'],
  [routed, 'OPENROUTER_API_KEY', ' ', 'OPENROUTER_API_KEY'],
  [routed, 'ANTHROPIC_CUSTOM_HEADERS', 'override', 'ANTHROPIC_CUSTOM_HEADERS'],
  [gemini, 'GOOGLE_GENAI_USE_VERTEXAI', 'true', 'Vertex AI']
])('isolates invalid settings for %s (%s)', async (id, name, value, message) => {
  vi.stubEnv(name, value);
  using dir = mkdtempDisposableSync(join(tmpdir(), 'pilot-models-'));
  const { models, connections } = registry(dir.path);
  await connections.load([id]);
  const provider = id.split('/')[0];
  expect(connections.info.get(provider)?.problem).toContain(message);
  if (message === 'unsupported chat model') {
    expect((await connections.catalog(provider)).map(m => m.id)).not.toContain(id.slice(provider.length + 1));
  }
  expect(models.getModels()).toEqual([]);
});

it('refuses unknown provider definitions', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'pilot-models-'));
  await expect(registry(dir.path).connections.load(['antigravity/invalid'])).rejects.toThrow('Unsupported provider');
});

it('rotates saved keys atomically, persists disconnect and restores host settings', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'pilot-models-'));
  const id = 'openrouter', models = ['openai/gpt-5.4'];
  const first = registry(dir.path);
  await first.connections.load([routed]);
  const key = async () => (await first.models.getAuth(id))?.auth.apiKey;
  await first.connections.change(id, { models, apiKey: 'saved' });
  expect(await key()).toBe('saved');
  const file = join(dir.path, 'providers-auth.json');
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  await first.connections.change(id, { models, apiKey: 'rotated' });
  await expect(first.connections.change(id, { models: ['bad'], apiKey: 'invalid' })).rejects.toThrow(/unsupported/);
  expect(await key()).toBe('rotated');
  const second = registry(dir.path);
  await second.connections.load([routed]);
  expect((await second.models.getAuth(id))?.auth.apiKey).toBe('rotated');
  await second.connections.change(id, { models: [], useHost: true });
  const last = registry(dir.path);
  await last.connections.load([routed]);
  expect(last.models.getModels()).toEqual([]);
  await expect(last.connections.change(id, { models })).rejects.toMatchObject({ status: 409 });
  await last.connections.change(id);
  expect((await last.models.getAuth(id))?.auth.apiKey).toBe('router-key');
  expect(last.models.getModels().map(model => model.id)).toEqual(['anthropic/claude-sonnet-4.6']);
});

it.each([
  [go, 429, { type: 'GoUsageLimitError', message: 'Go usage limit reached.' }, 'quota', 1],
  [gemini, 400, { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] }, 'authentication', 1],
  [gemini, 400, { code: 400, status: 'INVALID_ARGUMENT', message: 'API key expired. Please renew the API key.', details: [{ reason: 'API_KEY_EXPIRED' }] }, 'authentication', 1],
  [gemini, 400, { code: 400, status: 'INVALID_ARGUMENT', message: 'GenerateContentRequest.tools[0].function_declarations[3].parameters.properties[a]: missing field.' }, 'tool_rejected', 1],
  [gemini, 429, { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, check your billing details.' }, 'quota', 1],
  [gemini, 429, { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted.' }, 'rate_limit', 8],
  [claude, 400, { type: 'invalid_request_error', message: 'Set max_tokens above 500.' }, 'request_rejected', 1],
  [claude, 400, { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }, 'quota', 1],
  [routed, 402, { code: 402, message: 'This request requires more credits. You requested up to 500 tokens.' }, 'quota', 1],
  ['openrouter/openai/gpt-5.4', 403, { code: 403, message: 'Provider returned error', metadata: { raw: 'Access denied' } }, 'request_rejected', 1],
  [routed, 404, { code: 404, message: 'No endpoints found matching your data policy.' }, 'request_rejected', 1],
  [routed, 429, { code: 429, message: 'Rate limit exceeded: free-models-per-day.' }, 'quota', 1]
] as const)('handles %s HTTP %i (%j) without exposing the provider response', async (model, status, error, reason, attempts) => {
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    error: { ...error, message: error.message + ' SECRET_MARKER' }
  }, { status }));
  using log = vi.spyOn(console, 'error').mockImplementation(() => {});
  using _retries = skipRetryWaits();
  const runtime = await open({ apiModels: [model] });
  const { id } = await runtime.create({ model });
  await runtime.submit(id, 'Review this code', 'one', { expectedModel: model });
  const chat = await settled(runtime, id, 4000);
  expect(chat.status).toBe('failed');
  expect(JSON.stringify([chat, log.mock.calls])).not.toContain('SECRET_MARKER');
  expect.soft(post).toHaveBeenCalledTimes(attempts);
  expect.soft(chat).toMatchObject({ error: 'model error', failureReason: reason });
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'model_request_failed', status, reason });
});

it('uses Go only by selection and preserves distinct chat sessions through restart', async () => {
  const requests: Request[] = [];
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(new Request(url, init));
    const chunk = JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] });
    return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const apiModels = [go];
  let runtime = await open({ apiModels });
  expect(runtime.agent.model).toBe('faux/faux-1');
  const chat = await runtime.create({ model: go, title: 'Review', autoTitle: true });
  const send = async (id: string, key: string) => {
    await runtime.submit(id, 'Draft a short thank-you note', key, { expectedModel: go });
    expect((await settled(runtime, id)).status).toBe('idle');
  };
  await send(chat.id, 'one');
  await runtime.close();
  runtime = await open({ apiModels, dataDir: roots[0] });
  await send(chat.id, 'two');
  const other = await runtime.create();
  await runtime.submit(other.id, 'Local question', 'original');
  expect((await settled(runtime, other.id)).status).toBe('idle');
  await runtime.configure(other.id, { model: go });
  await expect(runtime.submit(other.id, 'Stale tab', 'three')).rejects.toMatchObject({ status: 409 });
  await send(other.id, 'three');
  expect(post).toHaveBeenCalledTimes(3);
  for (const request of requests) {
    expect(request.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer go-key');
    expect(request.headers.get('user-agent')).toBe('starbay-pilot/' + pilot.version);
    expect(request.headers.get('x-opencode-client')).toBe('starbay-pilot');
    const body = await request.json();
    expect(body.model).toBe('kimi-k3');
    expect(body.messages[0].content).toContain('Work directly in this chat');
    expect(body.messages[0].content).not.toContain('create_routine');
    expect(JSON.stringify(body.tools ?? [])).not.toMatch(/create_routine|delegate/);
  }
  const sessions = requests.map(req => req.headers.get('x-opencode-session'));
  expect(sessions.every(Boolean)).toBe(true);
  expect(sessions[0]).toBe(sessions[1]);
  expect(sessions[2]).not.toBe(sessions[0]);
  expect(await runtime.askAside(chat.id, 'Which tone?', AbortSignal.timeout(5000), go)).toEqual({ answer: 'Done' });
  expect(requests.at(-1)!.headers.get('x-opencode-session')).toBe(sessions[0]);
});

it('keeps a Go Responses answer supplied only in the final snapshot without asking again', async () => {
  const model = 'opencode-go/gpt-6-luna';
  const item = { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed',
    content: [{ type: 'output_text', text: 'The total is 327.' }] };
  const event = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } };
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const runtime = await open({ apiModels: [model] });
  const { id } = await runtime.create({ model });
  await runtime.submit(id, 'Check the total', 'one', { expectedModel: model });
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(post).toHaveBeenCalledOnce();
  expect((await runtime.get(id)).messages.at(-1)?.text).toBe('The total is 327.');
});

it.each([go, gemini])('continues after %s sends tool arguments nested too deeply to save', async model => {
  const args = '{"path":' + '['.repeat(1200) + ']'.repeat(1200) + '}';
  const stream = (...events: object[]) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')
    + (model === go ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } });
  const chunk = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const part = (part: object) => ({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }] });
  const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: args.slice(0, 1300) } };
  const end = { index: 0, function: { arguments: args.slice(1300) } };
  const [first, answer] = model === go ? [stream(chunk({ tool_calls: [call] }), chunk({ tool_calls: [end] }, 'tool_calls')), chunk({ content: 'Read it.' }, 'stop')]
    : [stream(part({ functionCall: { name: 'docs.lookup', args: JSON.parse(args) }, thoughtSignature: 'c2ln' })), part({ text: 'Read it.' })];
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => stream(answer));
  post.mockResolvedValueOnce(first);
  const runtime = await open({ apiModels: [model] });
  const { id } = await runtime.create({ model });
  await runtime.submit(id, 'Read the file', 'one', { expectedModel: model });
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Read it.');
  const [url, init] = post.mock.calls[1]!;
  const body = await new Request(url, init).text();
  expect(body).toMatch(/"arguments":"{}"|"args":{}/);
  if (model === gemini) {
    expect(body.match(/"name":"docs\.lookup"/g)).toHaveLength(2); // Call and response.
    expect(body).toContain('"thoughtSignature":"c2ln"');
  }
});

it('builds requests that providers accept after odd replies', async () => {
  const sse = (events: { type?: string }[]) => new Response(events.map(event =>
    (event.type ? `event: ${event.type}\n` : '') + 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
  const kimi = (delta: object, finish_reason = 'stop') => sse([{ choices: [{ index: 0, delta, finish_reason }] } as object]);
  // Another model name than the requested one keeps Pi from continuing a thread, so each request holds the whole chat.
  const anthropic = (content_block: object, stop_reason: string) => sse([
    { type: 'message_start', message: { id: 'msg_1', model: 'other', usage: {} } }, { type: 'content_block_start', index: 0, content_block },
    { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason } }, { type: 'message_stop' }
  ] as object[]);
  const call = (index: number, id: string, name: string) => ({ index, id, type: 'function', function: { name, arguments: '{"a":"\\ud83d","b":"\\\\ud83d 😀"}' } });
  const bodies: { messages: { role: string; content: Record<string, unknown>[]; tool_calls?: { id: string; function: { name: string } }[]; tool_call_id?: string }[] }[] = [];
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    bodies.push(JSON.parse(String(init!.body)));
    return String(url).includes('anthropic') ? anthropic({ type: 'text', text: 'Done.' }, 'end_turn') : kimi({ content: 'Done.' });
  });
  const router = 'openrouter/google/gemini-3.5-flash';
  const runtime = await open({ apiModels: [go, claude, router] });
  const { id } = await runtime.create({ model: go });
  const send = async (text: string, model: string) => {
    await runtime.submit(id, text, text, { expectedModel: model });
    expect((await settled(runtime, id)).status).toBe('idle');
    return bodies.at(-1)!.messages;
  };
  post.mockImplementationOnce(async () => kimi({ tool_calls: [call(0, '', 'multi_tool_use.parallel'), call(1, '', '')] }, 'tool_calls'));
  const calls = (await send('one', go)).flatMap(m => m.tool_calls ?? []);
  expect(calls.map(c => c.function.name)).toEqual(['multi_tool_use_parallel', 'unknown_tool']);
  expect(calls.map(c => c.id)).toEqual(bodies.at(-1)!.messages.flatMap(m => m.tool_call_id ?? []));
  expect(new Set(calls.map(c => c.id)).size).toBe(2);
  for (const text of ['two', 'three']) {
    post.mockImplementationOnce(async () => kimi({ tool_calls: [call(0, 'read:0', 'read')] }, 'tool_calls'));
    await send(text, go);
  }
  await runtime.configure(id, { model: claude });
  post.mockImplementationOnce(async () => anthropic({ type: 'thinking', thinking: 'Hm', signature: 'c2ln' }, 'max_tokens'));
  await send('four', claude);
  const blocks = (await send('five', claude)).filter(m => Array.isArray(m.content)).flatMap(m => m.content);
  const used = blocks.filter(block => block.type === 'tool_use');
  expect(used.map(block => block.input)).toEqual(Array(4).fill({ a: '\ufffd', b: '\\ud83d 😀' }));
  expect(new Set(used.map(block => block.id)).size).toBe(4);
  expect(blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id)).toEqual(used.map(block => block.id));
  expect(blocks.filter(block => block.type === 'thinking')).toEqual([]);

  // Chat Completions can stream the signature after the call it belongs to.
  await runtime.configure(id, { model: router });
  const details = [{ type: 'reasoning.encrypted', format: 'google-gemini-v1', data: 'c2ln', index: 0 }];
  post.mockImplementationOnce(async () => sse([
    { choices: [{ index: 0, delta: { tool_calls: [call(0, 'call_1', 'read')] } }] },
    { choices: [{ index: 0, delta: { reasoning_details: details }, finish_reason: 'tool_calls' }] }
  ] as object[]));
  expect((await send('six', router)).findLast(m => m.tool_calls)).toMatchObject({ reasoning_details: details });
});

it.each(['answer', 'summary'])('waits for explicit resume after a restart during a Go %s', async step => {
  const apiModels = [go];
  let runtime = await open({ apiModels });
  const { id } = await runtime.create({ model: go });
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const { signal } = new Request(url, init);
    return new Response(new ReadableStream({ start(controller) {
      const part = JSON.stringify({ choices: [{ index: 0, delta: { content: 'First draft' }, finish_reason: null }] });
      controller.enqueue(new TextEncoder().encode('data: ' + part + '\n\n'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  if (step === 'summary') {
    // Leave enough history to summarize and report a nearly full context window.
    const chunk = { choices: [{ index: 0, delta: { content: 'word '.repeat(17_000) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1_020_000, completion_tokens: 22_000, total_tokens: 1_042_000 } };
    post.mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }));
    await runtime.submit(id, 'Review the project', 'initial', { expectedModel: go });
    expect((await settled(runtime, id)).status).toBe('idle');
    post.mockClear();
  }
  const { id: steerId } = await runtime.submit(id, 'Write a note', 'one', { expectedModel: go });
  await vi.waitFor(async () => {
    if (step === 'summary') expect(post.mock.calls[0]?.[1]?.body).toContain('context summarization assistant');
    else expect((await runtime.get(id)).partial).toBe('First draft');
  }, { timeout: 4000 });
  const next = await runtime.submit(id, 'Translate it', 'two', { expectedModel: go, steerId, followUp: true });
  await runtime.close();
  runtime = await open({ dataDir: roots[0], apiModels });
  const stopped = await eventually(async () => {
    const chat = await runtime.get(id);
    expect(chat.status).toBe('stopped');
    return chat;
  });
  expect(stopped.messages.at(-1)?.text).toBe(step === 'summary' ? 'Write a note' : 'First draft');
  expect(stopped.resumableRunId).toBeTruthy();
  expect(stopped.undelivered).toEqual([{ id: next.id, text: 'Translate it' }]);
  await expect(runtime.resume(id, stopped.resumableRunId!)).rejects.toMatchObject({ status: 409 });
  expect(post).toHaveBeenCalledOnce();
  await runtime.resume(id, stopped.resumableRunId!, { expectedModel: go });
  expect((await runtime.get(id)).messages.at(-1)?.text).toContain('Translate it');
});

it('keeps Go out of the agent default and automatic Telegram replies', async () => {
  await expect(open({ apiModels: [go], agent: { model: go, instructions: 'Review code.' } })).rejects.toThrow('Select OpenCode Go');
  using post = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected inference'));
  const send = vi.fn().mockResolvedValue(undefined);
  const runtime = await open({ apiModels: [go], directMessenger: { destination: 'test', send } });
  const chat = await runtime.create({ title: 'Telegram' }, 'test');
  await runtime.configure(chat.id, { model: go });
  await runtime.receiveDirectMessage(2, 'Automated check');
  await eventually(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    messageId: 2, text: expect.stringContaining('user-started chat')
  }), expect.anything()));
  expect(post).not.toHaveBeenCalled();
  expect((await runtime.get(chat.id)).messages).toEqual([]);
});

it('requires a pause before switching scheduled chats to Go and another model to resume', async () => {
  const runtime = await open({ apiModels: [go, claude] });
  expect(runtime.agent.model).toBe(claude);
  const { id } = await runtime.create();
  const input = { name: 'Check', prompt: 'Run checks', schedule: { kind: 'cron' as const, expression: '0 9 1 1 *', timezone: 'UTC' } };
  const task = await runtime.routines.create(id, input);
  await expect(runtime.configure(id, { model: go })).rejects.toMatchObject({ status: 409 });
  await runtime.routines.setPaused(id, task.id, true);
  await runtime.configure(id, { model: go });
  await expect(runtime.routines.setPaused(id, task.id, false)).rejects.toMatchObject({ status: 409 });
  await expect(runtime.routines.create(id, input)).rejects.toMatchObject({ status: 409 });
  expect(await runtime.routines.list(id)).toMatchObject([{ state: 'paused' }]);
  await runtime.configure(id, { model: claude });
  expect(await runtime.routines.setPaused(id, task.id, false)).toMatchObject({ state: 'active' });
});
