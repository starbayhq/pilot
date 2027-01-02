import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { modelProvider } from '../src/model-provider.ts';

const { default: modelServers } = await import(new URL('../../../addons/model-servers/server.mjs', import.meta.url).href);
let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'pilot-model-servers-')); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dataDir, { recursive: true, force: true });
});

type Sent = { path: string; method: string; key: string | null; body: any };
/** The add-on, and a server that answers each path from `answers`. Everything else is not found there. */
async function open(answers: Record<string, (sent: Sent) => unknown>) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const request = { path: url, method: init.method!, key: new Headers(init.headers).get('authorization'), body: init.body && JSON.parse(String(init.body)) };
    sent.push(request);
    const answer = answers[init.method + ' ' + url]?.(request);
    return answer instanceof Response ? answer : answer ? Response.json(answer) : new Response('Not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetch);
  let addon: any;
  const reload = async () => { addon = await modelServers({ dataDir, reload }); addon.providers?.map((item: object) => modelProvider({ id: 'test', ...item })); };
  await reload();
  const confirm = vi.fn();
  return { sent, confirm, providers: () => addon.providers ?? [], async call(method: string, path: string, body?: object) {
    const response = await addon.fetch(new Request('http://pilot.test', { method, ...body && { body: JSON.stringify(body) } }), path, { confirm });
    return [response.status, await response.json()];
  } };
}

it('gives a model in Ollama a larger context window in a copy, and removes that copy with the server', async () => {
  const at = 'http://127.0.0.1:11434', made = new Map<string, number>();
  const pilot = await open({
    [`GET ${at}/v1/models`]: () => ({ data: ['qwen3:4b', 'embed:latest', 'old:7b', ...made.keys()].map(id => ({ id })) }),
    [`GET ${at}/api/ps`]: () => ({ models: [] }),
    [`POST ${at}/api/show`]: ({ body: { model } }) => model === 'embed:latest' ? { capabilities: ['embedding'] } : model === 'old:7b' ? { capabilities: ['completion'] }
      : { capabilities: ['completion', 'tools', 'thinking'], parameters: made.has(model) ? 'num_ctx                        ' + made.get(model) : 'temperature 1',
        model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 } },
    [`POST ${at}/api/create`]: ({ body: { model, from, parameters } }) => { expect(from).toBe('qwen3:4b'); made.set(model, parameters.num_ctx); return { status: 'success' }; },
    [`DELETE ${at}/api/delete`]: ({ body: { model } }) => ({ deleted: made.delete(model) })
  });
  const found = { url: at + '/v1', ollama: true, without: ['old:7b'], models: [{ id: 'qwen3:4b', context: 32768, images: false, thinks: true }] };
  expect(await pilot.call('POST', '/look', { url: at + '/' })).toEqual([200, found]);
  const [, [saved]] = await pilot.call('PUT', '/servers', { url: found.url, name: 'Ollama', models: found.models });
  expect(made).toEqual(new Map([['qwen3:4b-pilot', 32768]]));
  expect(saved).toEqual({ id: 'ollama', name: 'Ollama', url: found.url, hasKey: false, models: [{ id: 'qwen3:4b-pilot', from: 'qwen3:4b', context: 32768, images: false, thinks: true }] });
  expect(pilot.providers()).toMatchObject([{ id: 'ollama', models: [{ id: 'qwen3:4b-pilot', name: 'qwen3:4b', contextWindow: 32768, reasoning: true }] }]);

  // The copy is not offered as a model of its own, and a change goes to the same copy.
  expect(await pilot.call('POST', '/look', { id: 'ollama' })).toEqual([200, found]);
  await pilot.call('PUT', '/servers', { id: 'ollama', models: [{ ...found.models[0], context: 16384 }] });
  expect(made).toEqual(new Map([['qwen3:4b-pilot', 16384]]));
  expect(await pilot.call('DELETE', '/servers', { id: 'ollama' })).toEqual([200, []]);
  expect([made.size, pilot.providers()]).toEqual([0, []]);
});

it('takes the context window from a server that says it, and keeps the key for that server', async () => {
  const at = 'https://models.example.com/team', accepted = (answer: object) => ({ key }: Sent) => key === 'Bearer secret' ? answer : new Response(null, { status: 401 });
  const pilot = await open({
    [`GET ${at}/models`]: accepted({ data: [{ id: 'org/large', max_model_len: 131072 }, { id: 'org/sees', context_length: 64000, architecture: { input_modalities: ['text', 'image'] } }] }),
    [`GET ${at}/v1/models`]: () => undefined,
    'GET http://127.0.0.1:1/v1/models': () => { throw new TypeError('fetch failed'); }
  });
  expect(await pilot.call('POST', '/look', { url: at })).toEqual([400, { error: 'The server asks for a key.' }]);
  expect(await pilot.call('POST', '/look', { url: at, key: 'wrong' })).toEqual([400, { error: 'The server does not accept this key.' }]);
  expect(await pilot.call('POST', '/look', { url: 'http://127.0.0.1:1' })).toEqual([400, { error: expect.stringContaining('Pilot cannot reach this address.') }]);
  expect(await pilot.call('POST', '/look', { url: at + '/other' })).toEqual([400, { error: expect.stringContaining('There is no list of models') }]);
  expect(await pilot.call('POST', '/look', { url: 'ftp://models.example.com' })).toEqual([400, { error: expect.stringContaining('Enter an address') }]);
  const [, { url, models }] = await pilot.call('POST', '/look', { url: at + '/models', key: ' secret\n' });
  expect({ url, models }).toEqual({ url: at, models: [{ id: 'org/large', context: 131072, images: false, thinks: false }, { id: 'org/sees', context: 64000, images: true, thinks: false }] });

  const save = (change: object) => pilot.call('PUT', '/servers', { url, key: 'secret', name: 'Team gateway', models, ...change });
  expect(await save({ models: [{ id: 'org/large', context: 4096 }] })).toEqual([400, { error: 'org/large needs a context window of at least 8,192 tokens.' }]);
  expect(await save({})).toEqual([200, [expect.objectContaining({ id: 'team-gateway', hasKey: true })]]);
  expect(pilot.confirm).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(await pilot.call('GET', '/servers'))).not.toContain('secret');
  expect((await stat(join(dataDir, 'servers.json'))).mode & 0o777).toBe(0o600);

  const send = vi.fn(async () => new Response());
  await pilot.providers()[0].request({ method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }, send);
  const [to, init] = send.mock.calls[0] as unknown as [string, RequestInit];
  expect([to, new Headers(init.headers).get('authorization')]).toEqual([at + '/chat/completions', 'Bearer secret']);
  // Another address can't get the saved key.
  pilot.sent.length = 0;
  await pilot.call('POST', '/look', { id: 'team-gateway', url: 'https://elsewhere.example.com' });
  expect(pilot.sent.map(({ path, key }) => [path, key])).toContainEqual([at + '/models', 'Bearer secret']);
  expect(pilot.sent.some(({ path }) => path.includes('elsewhere'))).toBe(false);
  expect(JSON.parse(await readFile(join(dataDir, 'servers.json'), 'utf8'))).toMatchObject([{ key: 'secret', url: at }]);
});
