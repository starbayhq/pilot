import { afterEach, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { onceIn, runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({});
afterEach(() => vi.unstubAllEnvs());

it('connects Grok through Pi, refreshes after restart and never falls back to a developer key', async () => {
  vi.stubEnv('XAI_API_KEY', 'other-billing');
  vi.stubEnv('OPENAI_API_KEY', 'other-provider');
  vi.stubEnv('OPENAI_ORG_ID', 'other-org');
  vi.stubEnv('OPENAI_PROJECT_ID', 'other-project');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', undefined);
  const requests: Request[] = [];
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const request = new Request(url, init);
    if (request.url === 'https://auth.x.ai/oauth2/device/code') return Response.json({
      verification_uri: 'https://accounts.x.ai/device', user_code: 'EXAMPLE', device_code: 'device', interval: 1, expires_in: 600
    });
    if (request.url === 'https://auth.x.ai/oauth2/token') {
      const refresh = (await request.formData()).get('refresh_token');
      return Response.json(refresh ? { access_token: 'rotated', expires_in: 3600 }
        : { access_token: 'first', refresh_token: 'renew', expires_in: 240 });
    }
    requests.push(request);
    const item = { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed', content: [{ type: 'output_text', text: 'Report ready.' }] };
    const events = [
      { type: 'response.output_item.added', item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } }
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });

  const first = await open();
  expect(first.models.map(model => model.id)).toEqual(['faux/faux-1']);
  const notify = vi.fn();
  const signIn = async () => {
    // Pi asks for the token one second after it has shown the code.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const login = first.grok.login({ notify, async prompt() { throw new Error('Unexpected prompt'); } });
      const ended = login.then(() => true, () => true);
      while (!await Promise.race([ended, nextTurn(false)])) await vi.advanceTimersByTimeAsync(1000);
      await login;
    } finally { vi.useRealTimers(); }
  };
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Test: never-forward');
  await expect(signIn()).rejects.toThrow('OPENAI_CUSTOM_HEADERS');
  expect(post).not.toHaveBeenCalled();
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', undefined);
  await signIn();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'device_code', userCode: 'EXAMPLE' }));
  expect(first.grok.status()).toEqual({ connected: true, model: 'xai/grok-4.7' });
  expect(first.chatgpt.status().connected).toBe(false);
  expect(first.agent.model).toBe('xai/grok-4.7');
  const daily = await first.create({ model: 'faux/faux-1' });
  const report = { name: 'Morning', prompt: 'News', schedule: onceIn(60_000) };
  const morning = await first.routines.create(daily.id, report);
  const model = first.grok.status().model;
  await first.configure(daily.id, { model });
  const chat = await first.create({ model });
  const paused = await first.routines.create(chat.id, report);
  await first.routines.setPaused(chat.id, paused.id, true);
  await expect(first.submit(chat.id, 'Stale draft', 'stale', { expectedModel: 'faux/faux-1' })).rejects.toMatchObject({ status: 409 });
  await first.close();

  const next = await open({ dataDir: roots[0], apiModels: ['openai-api/gpt-5.5'] });
  expect(next.agent.model).toBe('openai-api/gpt-5.5');
  expect(next.models.find(model => model.id === chat.model)).toMatchObject({ name: 'Grok 4.7', supportsImages: true });
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Test: never-forward');
  await expect(next.submit(chat.id, 'Write the report.', 'one', { expectedModel: model })).rejects.toThrow('OPENAI_CUSTOM_HEADERS');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', undefined);
  await next.submit(chat.id, 'Write the report.', 'one', { expectedModel: model });
  const reply = await settled(next, chat.id);
  expect(reply.messages.at(-1)).toMatchObject({ text: 'Report ready.' });
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request.url).toBe('https://api.x.ai/v1/responses');
  expect(request.headers.get('authorization')).toBe('Bearer rotated');
  expect(request.headers.has('openai-organization')).toBe(false);
  expect(request.headers.has('openai-project')).toBe(false);
  const body = await request.json();
  expect(body).toMatchObject({ model: 'grok-4.7', store: false });
  expect(body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'create_routine' }), expect.objectContaining({ name: 'delegate' })]));
  await next.routines.run(daily.id, morning.id);
  expect((await settled(next, daily.id)).messages.at(-1)?.text).toBe('Report ready.');
  expect(requests[1].headers.get('authorization')).toBe('Bearer rotated');
  expect(await requests[1].json()).toMatchObject({ model: 'grok-4.7', store: false });
  await next.grok.logout();
  expect(next.models.some(model => model.provider === 'xai')).toBe(false);
  expect((await next.get(chat.id)).model).toBe(chat.model);
  await expect(next.submit(chat.id, 'Do it again.', 'two')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Reconnect Grok') });
  await expect(next.routines.setPaused(chat.id, paused.id, false)).rejects.toThrow('Reconnect Grok');
  await expect(next.routines.create(chat.id, report)).rejects.toThrow('Reconnect Grok');
  expect(post).toHaveBeenCalledTimes(5);
});

it('starts new chats on Grok only when no other model is set up', async () => {
  const claude = 'anthropic/claude-sonnet-4-6';
  vi.stubEnv('ANTHROPIC_API_KEY', 'test');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', undefined);
  using post = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  const empty = await open();
  const old = await empty.create();
  await empty.close();
  await writeFile(join(roots[0], 'grok-auth.json'), JSON.stringify({
    type: 'oauth', access: 'token', refresh: 'renew', expires: Date.now() + 3_600_000
  }), { mode: 0o600 });
  const configured = await open({ dataDir: roots[0], apiModels: [claude] });
  expect(configured.agent.model).toBe(claude);
  await configured.close();

  const runtime = await open({ dataDir: roots[0] });
  expect(await runtime.create()).toMatchObject({ model: 'xai/grok-4.7' });
  // Adding an API key in Settings must not move new chats from the subscription to paid requests.
  await runtime.modelConnections.change('anthropic', { models: ['claude-sonnet-4-6'], apiKey: 'saved' });
  expect(runtime.agent.model).toBe('xai/grok-4.7');
  await runtime.modelConnections.change('anthropic', { models: [], useHost: true });
  expect((await runtime.get(old.id)).model).toBe('faux/faux-1');
  // Grok refuses every request while the host sets these headers.
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Test: value');
  expect(runtime.agent.model).toBe('faux/faux-1');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', undefined);
  await runtime.grok.logout();
  expect(await runtime.create()).toMatchObject({ model: 'faux/faux-1' });
  expect(post).not.toHaveBeenCalled();
});

it('asks for Grok sign-in again when the provider rejects a refresh and keeps the details private', async () => {
  const empty = await open();
  await empty.close();
  await writeFile(join(roots[0], 'grok-auth.json'), JSON.stringify({
    type: 'oauth', access: 'old', refresh: 'expired', expires: 1
  }), { mode: 0o600 });
  vi.stubEnv('XAI_API_KEY', 'other-billing');
  using log = vi.spyOn(console, 'error').mockImplementation(() => {});
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ error: 'invalid_grant', error_description: 'private information' }, { status: 400 }));
  const runtime = await open({ dataDir: roots[0] });
  const { id } = await runtime.create({ model: 'xai/grok-4.7' });
  await runtime.submit(id, 'First draft.', 'one', { expectedModel: 'xai/grok-4.7' });
  const state = await settled(runtime, id);
  expect(state.failureReason).toBe('grok_reconnect');
  expect(post).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([state, log.mock.calls])).not.toContain('private information');
});
