import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import pilot from '../../../package.json' with { type: 'json' };

const { createServer, createRuntime, loadConfig } = vi.hoisted(() => ({
  createServer: vi.fn(),
  createRuntime: vi.fn(),
  loadConfig: vi.fn()
}));

vi.mock('node:http', async importOriginal => ({ ...await importOriginal<typeof import('node:http')>(), createServer }));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  access: async () => {},
  mkdir: async () => {},
  realpath: async (path: string) => path,
  readFile: async () => '/'
}));
vi.mock('@starbayhq/pilot-core', async importOriginal => ({ ...await importOriginal<typeof import('@starbayhq/pilot-core')>(), createRuntime }));
vi.mock('../src/config.ts', () => ({ loadConfig }));
vi.mock('../src/auth.ts', () => ({ loadAccessToken: async () => 'test-token' }));
vi.mock('../src/workspace-locations.ts', () => ({ loadWorkspaceLocations: async () => ({ extensions: [] }) }));
vi.mock('../src/app.ts', () => ({ createApp: () => ({ fetch: vi.fn(), closeProviderLogin: vi.fn() }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('@earendil-works/pi-ai/api/openai-responses');
  vi.doUnmock('@earendil-works/pi-ai/api/openai-completions');
  vi.resetModules();
});

it.each([
  { models: { openaiModel: 'gpt-5.5', deepseekModel: 'deepseek-flash' }, connected: false, expected: [1, 1] },
  { models: { deepseekModel: 'deepseek-flash' }, connected: false, expected: [0, 1] },
  { models: {}, connected: true, expected: [1, 0] },
  { models: {}, connected: false, expected: [0, 0] }
])('preloads only configured transports after listening ($models, connected=$connected)', async ({ models, connected, expected }) => {
  const responses = vi.fn(() => ({}));
  const completions = vi.fn(() => ({}));
  vi.doMock('@earendil-works/pi-ai/api/openai-responses', responses);
  vi.doMock('@earendil-works/pi-ai/api/openai-completions', completions);
  vi.stubEnv('PILOT_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  const ready = Promise.withResolvers<void>();
  const log = vi.spyOn(console, 'info').mockImplementation(() => ready.resolve());
  const starting = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const server = Object.assign(new EventEmitter(), { listen: () => starting.resolve() });
  createServer.mockReturnValue(server);
  loadConfig.mockResolvedValue({
    ...models, dataDir: '/tmp/pilot-startup-store', enabledExtensions: [], mcpServers: [], authMode: 'token'
  });
  createRuntime.mockResolvedValue({
    chatgpt: { status: () => ({ connected }) }, closed: new Promise(() => {}), close: () => closed.resolve()
  });

  const { start } = await import('../src/host.ts');
  const running = start();
  await starting.promise;
  try {
    expect([responses.mock.calls.length, completions.mock.calls.length]).toEqual([0, 0]);
    server.emit('listening');
    await ready.promise;
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'ready', version: pilot.version });
    await vi.dynamicImportSettled();
    expect([responses.mock.calls.length, completions.mock.calls.length]).toEqual(expected);
  } finally {
    server.emit('close');
    await closed.promise;
    await running;
  }
});

it('finds a taken port before unfinished or overdue work starts', async () => {
  vi.stubEnv('PILOT_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  const server = Object.assign(new EventEmitter(), { listen: () => { queueMicrotask(() => server.emit('error', new Error('address in use'))); return server; } });
  createServer.mockReturnValue(server);
  loadConfig.mockResolvedValue({ dataDir: '/tmp/pilot-startup-store', enabledExtensions: [], extensionModules: [], mcpServers: [], authMode: 'token' });
  const work = vi.fn();
  createRuntime.mockImplementation(async (_options, load) => { await load(); work(); });
  const { start } = await import('../src/host.ts');
  await expect(start()).rejects.toThrow('address in use');
  expect(work).not.toHaveBeenCalled();
});

it('lets running work finish before it closes the store, and ends a stop that hangs before systemd does', async () => {
  vi.stubEnv('PILOT_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  const handle = vi.spyOn(process, 'once');
  const limits = vi.spyOn(globalThis, 'setTimeout');
  const starting = Promise.withResolvers<void>();
  const server = Object.assign(new EventEmitter(), { listen: () => starting.resolve(), close: () => server.emit('close') });
  createServer.mockReturnValue(server);
  loadConfig.mockResolvedValue({ dataDir: '/tmp/pilot-startup-store', enabledExtensions: [], mcpServers: [], authMode: 'token' });
  const drained = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const drain = vi.fn(() => drained.promise);
  // A tool that ignores its cancellation keeps the store open.
  const close = vi.fn(() => closed.promise);
  createRuntime.mockResolvedValue({ chatgpt: { status: () => ({ connected: false }) }, closed: new Promise(() => {}), drain, close });

  const { start } = await import('../src/host.ts');
  const running = start();
  await starting.promise;
  server.emit('listening');
  await vi.waitFor(() => expect(handle.mock.calls.some(([event]) => event === 'SIGTERM')).toBe(true));
  handle.mock.calls.find(([event]) => event === 'SIGTERM')![1]();
  expect(drain).toHaveBeenCalledExactlyOnceWith(15_000);
  await new Promise(setImmediate);
  expect(close).not.toHaveBeenCalled();
  drained.resolve();
  await vi.waitFor(() => expect(close).toHaveBeenCalled());
  expect(exit).not.toHaveBeenCalled();
  const limit = limits.mock.calls.findIndex(([, delayMs]) => delayMs === 28_000);
  (limits.mock.calls[limit][0] as () => void)();
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(log.mock.calls).toEqual([[JSON.stringify({ event: 'shutdown_timeout' })]]);
  clearTimeout(limits.mock.results[limit].value);
  closed.resolve();
  await running;
});
