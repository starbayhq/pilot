import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRuntime, type PilotRuntime } from '@starbayhq/pilot-core';
import { settled } from '../../../tests/faux.ts';
import { modelFailure } from '../../core/src/model-failure.ts';
import { clockExtension } from '../src/clock.ts';
import { loadConfig } from '../src/config.ts';
import { chatExtensions, loadExtensionModules } from '../src/extensions.ts';
import { modelProvider } from '../src/model-provider.ts';

let root: string;
let runtime: PilotRuntime | undefined;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pilot-provider-')); });
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const model = {
  id: 'lab/chat', name: 'Lab chat', contextWindow: 100000, maxTokens: 16000, reasoning: true,
  thinkingLevelMap: { minimal: null, high: null, xhigh: 'xhigh' }, defaultThinkingLevel: 'xhigh',
  compat: { maxTokensField: 'max_tokens', thinkingFormat: 'chat-template',
    chatTemplateKwargs: { enable_thinking: { $var: 'thinking.enabled' } }, thinkingTokenBudgetField: 'thinking_token_budget' }
};
const spec = { id: 'example', name: 'Example', api: 'openai-completions', models: [model], thinkingBudgets: { high: 6000 } };
const id = 'example/lab/chat';
const provider = () => modelProvider({ ...spec, request: vi.fn() });

function stream(delta: object, finish_reason = 'stop') {
  const chunk = JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] });
  return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

it('binds compatible servers and credentials to host settings only', async () => {
  const path = join(root, 'config.toml');
  const entry = { id: 'lab', name: 'Lab', models: [model] };
  for (const base_url of ['http://remote.test', 'https://key@remote.test', 'https://remote.test/v1?key=private', 'https://remote.test/#private']) {
    await expect(loadConfig({ path, parsed: { runtime: { providers: [{ ...entry, base_url }] } } })).rejects.toThrow(/runtime.providers/);
  }
  const models = 'models = [{ id = "lab/chat", name = "Chat", contextWindow = 8192, maxTokens = 1024 }]';
  await writeFile(path, `[[runtime.providers]]
id = "lab"
name = "Lab"
base_url = "https://remote.test/v1/"
api_key_env = "PILOT_TEST_LAB_KEY"
${models}
[[runtime.providers]]
id = "local"
name = "Local"
base_url = "http://127.0.0.1:8080/v1"
${models}`);
  vi.stubEnv('PILOT_TEST_LAB_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', 'ambient');
  const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => stream({ content: 'OK' }));
  runtime = await createRuntime(await loadConfig(path));
  const connections = runtime.modelConnections;
  await expect(connections.change('lab', { apiKey: 'other', models: [model.id] })).rejects.toMatchObject({ status: 404 });
  await expect(connections.test('lab', model.id, AbortSignal.timeout(3000))).rejects.toThrow('could not read the API key');
  expect(post).not.toHaveBeenCalled();
  vi.stubEnv('PILOT_TEST_LAB_KEY', 'test-secret');
  await connections.test('lab', model.id, AbortSignal.timeout(3000));
  await connections.test('local', model.id, AbortSignal.timeout(3000));
  expect(post.mock.calls.map(([url]) => url)).toEqual(['https://remote.test/v1/chat/completions', 'http://127.0.0.1:8080/v1/chat/completions']);
  expect(post.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toEqual(['Bearer test-secret', null]);
  expect(JSON.stringify([runtime.models, connections.list()])).not.toMatch(/remote\.test|test-secret|PILOT_TEST_LAB_KEY/);
});

it('loads only selected providers, streams tools and keeps the chosen model through restart', async () => {
  const file = join(root, 'gateway.mjs');
  const path = join(root, 'config.toml');
  await writeFile(file, `export default () => ({ name: 'gateway', providers: [{
    ...${JSON.stringify(spec)}, destination: 'team', credential: '1password', mayRequireApproval: true,
    request: (init, send) => send('https://gateway.invalid/v1/chat/completions', init)
  }] });`);
  const mapping = '[extensions.modules]\ngateway="./gateway.mjs"';
  await writeFile(path, mapping);
  expect((await loadConfig(path)).extensionModules.some(mod => mod.name === 'gateway')).toBe(false);
  await writeFile(path, '[agent]\nmodel="' + id + '"\n[extensions]\nadd=["gateway"]\n' + mapping);
  const config = await loadConfig(path);
  expect(config.agentModel).toBe(id);
  const modules = await loadExtensionModules(config.extensionModules, root);
  expect(chatExtensions(modules)).toEqual([]);
  const modelProviders = modules.flatMap(mod => mod.providers ?? []);
  expect(modelProviders[0]).toMatchObject({ destination: 'gateway/team', credential: '1password', mayRequireApproval: true });
  const call = { index: 0, type: 'function', id: 'call_1', function: { name: 'current_time', arguments: '{}' } };
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(stream({ tool_calls: [call] }, 'tool_calls'))
    .mockImplementation(async () => stream({ content: 'Done' }));
  vi.stubEnv('OPENAI_ORG_ID', 'ambient-organization');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Unrelated: ambient-secret');
  runtime = await createRuntime({ dataDir: root }, async () => ({
    modelProviders, agent: { instructions: 'Test', model: config.agentModel }, extensions: [clockExtension]
  }));
  expect(runtime.agent).toMatchObject({ model: id, thinkingLevel: 'xhigh' });
  expect(runtime.models.find(m => m.id === id)).toEqual({
    id, name: 'Lab chat', provider: 'example', providerName: 'Example', destination: 'gateway/team', mayRequireApproval: true,
    reasoning: true, supportsImages: false, billing: 'unknown',
    thinkingLevels: ['off', 'low', 'medium', 'xhigh'], defaultThinkingLevel: 'xhigh'
  });
  const chat = await runtime.create();
  expect(chat).toMatchObject({ model: id, thinkingLevel: 'xhigh', contextWindow: { limit: model.contextWindow } });
  expect(post).not.toHaveBeenCalled();
  await runtime.submit(chat.id, 'Time?', 'first');
  expect((await settled(runtime, chat.id)).status).toBe('idle');
  expect(post).toHaveBeenCalledTimes(2);
  const [url, init] = post.mock.calls[0];
  expect(url).toBe('https://gateway.invalid/v1/chat/completions');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: 'text/event-stream', 'content-type': 'application/json' });
  expect(JSON.parse(String(init?.body))).toMatchObject({
    stream: true, model: model.id, max_tokens: 16000, chat_template_kwargs: { enable_thinking: true }, thinking_token_budget: 6000
  });
  expect(JSON.parse(String(post.mock.calls[1][1]?.body)).messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_1' }));
  await runtime.close();
  runtime = await createRuntime({ dataDir: root, modelProviders });
  expect(runtime.agent.model).toBe(id);
  expect(await runtime.get(chat.id)).toMatchObject({ model: id, thinkingLevel: 'xhigh' });
  await runtime.configure(chat.id, { thinkingLevel: 'off' });
  await runtime.submit(chat.id, 'Thanks', 'second');
  expect((await settled(runtime, chat.id)).status).toBe('idle');
  const body = JSON.parse(String(post.mock.calls[2][1]?.body));
  expect(body.chat_template_kwargs.enable_thinking).toBe(false);
  expect(body).not.toHaveProperty('thinking_token_budget');
  await runtime.close();
  runtime = await createRuntime({ dataDir: root });
  expect((await runtime.get(chat.id)).model).toBe(id);
  await expect(runtime.submit(chat.id, 'Resume', 'third')).rejects.toMatchObject({ status: 400 });
});

it('uses a model default on selection, preserving a compatible effort and explicit Auto', async () => {
  const other = modelProvider({ ...spec, id: 'other', request: vi.fn() });
  runtime = await createRuntime({ dataDir: root, modelProviders: [provider(), other] });
  const chat = await runtime.create({ model: 'faux/faux-1' });
  expect((await runtime.configure(chat.id, { model: id })).thinkingLevel).toBe('xhigh');
  await runtime.configure(chat.id, { thinkingLevel: 'low' });
  expect((await runtime.configure(chat.id, { model: 'other/lab/chat' })).thinkingLevel).toBe('low');
  expect((await runtime.configure(chat.id, { model: id, thinkingLevel: null })).thinkingLevel).toBeNull();
  expect((await runtime.configure(chat.id, { model: id })).thinkingLevel).toBeNull();
  await expect(runtime.create({ model: id, thinkingLevel: 'high' })).rejects.toMatchObject({ status: 400 });
});

it('reports a rejected credential once without exposing the gateway response', async () => {
  const request = vi.fn(async () => new Response('PRIVATE_MESSAGE', { status: 401 }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  runtime = await createRuntime({ dataDir: root, modelProviders: [modelProvider({ ...spec, request })] });
  const chat = await runtime.create({ model: id });
  await runtime.submit(chat.id, 'Test', 'one');
  const failed = await settled(runtime, chat.id);
  expect(failed).toMatchObject({ status: 'failed', failureReason: 'authentication' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([failed, log.mock.calls])).not.toContain('PRIVATE_MESSAGE');
});

async function providerError(request: () => Promise<Response>) {
  const { provider } = modelProvider({ ...spec, request });
  const models = createModels();
  models.setProvider(provider);
  const result = await models.completeSimple(provider.getModels()[0], { messages: [] }, { maxRetries: 0 });
  expect(result.errorMessage).not.toContain('PRIVATE');
  return modelFailure(result.errorMessage);
}

it.each([
  [401, 'credential_cli_missing', 'credential_cli_missing'],
  [401, 'credential_unavailable', 'credential_unavailable'],
  [503, 'service_discovery', 'service_discovery'],
  [401, 'service_discovery', 'authentication'],
  [503, 'credential_unavailable', 'unavailable'],
  [401, 'PRIVATE_HEADER', 'authentication']
] as const)('passes only known local diagnostics through Pi for %d %s', async (status, code, reason) => {
  const request = async () => new Response('PRIVATE_MESSAGE', { status, headers: { 'X-Pilot-Failure': code } });
  expect(await providerError(request)).toEqual({ status, reason });
});

it('discards private transport exceptions before Pi saves them', async () => {
  expect(await providerError(async () => { throw new Error('PRIVATE_DETAIL'); })).toEqual({ reason: 'unavailable' });
});

it('ignores local diagnostic codes on upstream responses', async () => {
  const request = async () => {
    const response = new Response(null, { status: 401, headers: { 'X-Pilot-Failure': 'credential_unavailable' } });
    Object.defineProperty(response, 'url', { value: 'https://gateway.invalid' });
    return response;
  };
  expect(await providerError(request)).toEqual({ status: 401, reason: 'authentication' });
});

it('recognizes a failed host key lookup before Pi contacts a provider', async () => {
  const request = vi.fn();
  const { provider } = modelProvider({ ...spec, request });
  const models = createModels();
  models.setProvider({ ...provider, auth: { apiKey: {
    name: 'Test', async resolve() { throw new Error('pilot/credential_unavailable'); }
  } } });
  const result = await models.completeSimple(provider.getModels()[0], { messages: [] }, { maxRetries: 0 });
  expect(modelFailure(result.errorMessage)).toEqual({ reason: 'credential_unavailable' });
  expect(request).not.toHaveBeenCalled();
});

it('observes the gateway retry delay through the supplied fetch function', async () => {
  const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const request = (init: RequestInit, send: typeof fetch) => send('https://gateway.invalid/v1/chat/completions', init);
  runtime = await createRuntime({ dataDir: root, modelProviders: [modelProvider({ ...spec, request })] });
  const chat = await runtime.create({ model: id });
  await runtime.submit(chat.id, 'Test', 'one');
  expect(await settled(runtime, chat.id)).toMatchObject({ status: 'failed', failureReason: 'rate_limit' });
  expect(post).toHaveBeenCalledTimes(1);
});

it('refuses ambiguous providers and malformed catalogs at startup', async () => {
  for (const reserved of ['openai', 'faux', 'deepseek', 'xai', 'openrouter', 'fireworks', 'opencode-go', 'anthropic', 'google']) {
    const item = modelProvider({ ...spec, id: reserved, request: vi.fn() });
    await expect(createRuntime({ dataDir: root, modelProviders: [item] })).rejects.toThrow(/reserved model provider/);
  }
  await expect(createRuntime({ dataDir: root, modelProviders: [provider(), provider()] })).rejects.toThrow(/Duplicate/);
  for (const invalid of [{ request: true }, { id: 'example/bad' }, { models: [] }, { models: [model, model] },
    { destination: 'another/team' }, { quality: 'Fast' }, { billing: 'free' }, { credential: 'op://example' }, { mayRequireApproval: 'sometimes' },
    { models: [{ ...model, contextWindow: 0 }] }, { models: [{ ...model, defaultThinkingLevel: 'high' }] },
    { models: [{ ...model, id: 'x'.repeat(157) }] }, { models: [{ ...model, maxTokens: 100001 }] }]) {
    expect(() => modelProvider({ ...spec, request: vi.fn(), ...invalid })).toThrow();
  }
});
