import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import type { HostExtension } from '@starbayhq/pilot-core';
import { afterEach, expect, it, vi } from 'vitest';
import pilot from '../../../package.json' with { type: 'json' };

const { createServer, createRuntime, loadConfig, closeSandbox } = vi.hoisted(() => ({
  createServer: vi.fn(),
  createRuntime: vi.fn(),
  loadConfig: vi.fn(),
  closeSandbox: vi.fn()
}));

vi.mock('node:http', async importOriginal => ({ ...await importOriginal<typeof import('node:http')>(), createServer }));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  access: async () => {},
  mkdir: async () => {},
  realpath: async (path: string) => path,
  stat: async () => ({ isDirectory: () => true }),
  readFile: async () => '/'
}));
vi.mock('@starbayhq/pilot-core', async importOriginal => ({ ...await importOriginal<typeof import('@starbayhq/pilot-core')>(), createRuntime }));
vi.mock('../src/config.ts', () => ({ loadConfig }));
vi.mock('../src/auth.ts', async importOriginal => ({ ...await importOriginal<typeof import('../src/auth.ts')>(), loadAccessToken: async () => 'test-token' }));
vi.mock('../src/clock.ts', () => { throw new Error('Imported the disabled built-in clock.'); });
vi.mock('../src/codemode.ts', () => ({ openCodemode: () => ({ extension: { name: 'codemode' }, close: closeSandbox }) }));
vi.mock('../src/workspace-locations.ts', () => ({ loadWorkspaceLocations: async () => ({
  extensions: [{ name: 'pilot.bash' }], workspaceApproval: { scope: 'workspace-locations', extensions: ['pilot.bash'] }
}) }));
vi.mock('../src/mcp.ts', () => ({ loadMcpExtensions: async () => ({ extensions: () => [{ name: 'mcp.docs' }], close() {}, start() {} }) }));
vi.mock('../src/addons.ts', () => ({ openAddons: async () => ({ on: (id: string) => id !== 'computer-health', extensions: () => [{ name: 'addon.goal' }], skills: () => [], close() {}, start() {} }) }));
vi.mock('../src/app.ts', () => ({ createApp: () => ({ fetch: vi.fn(), closeProviderLogin: vi.fn() }) }));

const address = { origin: 'http://127.0.0.1:1969', localOrigin: 'http://127.0.0.1:1969' };

afterEach(() => {
  vi.restoreAllMocks();
  closeSandbox.mockClear();
  vi.unstubAllEnvs();
  vi.doUnmock('@earendil-works/pi-ai/api/openai-responses');
  vi.doUnmock('@earendil-works/pi-ai/api/openai-completions');
  vi.resetModules();
});

it.each([
  { models: { openaiModel: 'gpt-5.5', deepseekModel: 'deepseek-flash' }, connected: false, expected: [1, 1] },
  { models: {}, connected: 'Grok', expected: [1, 0] },
  { models: {}, connected: false, expected: [0, 0], terminal: true }
])('reports readiness and preloads only configured transports after listening ($models, connected=$connected)', async ({ models, connected, expected, terminal }) => {
  const responses = vi.fn(() => ({}));
  const completions = vi.fn(() => ({}));
  vi.doMock('@earendil-works/pi-ai/api/openai-responses', responses);
  vi.doMock('@earendil-works/pi-ai/api/openai-completions', completions);
  vi.stubEnv('PILOT_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  const ready = Promise.withResolvers<void>();
  vi.spyOn(process, 'stdout', 'get').mockReturnValue(Object.create(process.stdout, { isTTY: { value: terminal } }));
  const log = vi.spyOn(console, 'info').mockImplementation(() => ready.resolve());
  const starting = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const server = Object.assign(new EventEmitter(), { listen: () => starting.resolve() });
  const probe = Object.assign(new EventEmitter(), { listen() { queueMicrotask(() => probe.emit('listening')); return probe; }, close() {} });
  createServer.mockReturnValueOnce(probe).mockReturnValue(server);
  loadConfig.mockResolvedValue({
    ...models, ...address, dataDir: '/tmp/pilot-startup-store', enabledExtensions: [], extensionModules: [], mcpServers: [], modelProviders: [], authMode: 'token'
  });
  createRuntime.mockImplementation(async (_options, load) => {
    await load();
    return {
      chatgpt: { status: () => ({ connected: connected === 'ChatGPT' }) },
      grok: { status: () => ({ connected: connected === 'Grok' }) },
      closed: new Promise(() => {}), close: () => closed.resolve()
    };
  });

  const { start } = await import('../src/host.ts');
  const running = start();
  await starting.promise;
  try {
    expect([responses.mock.calls.length, completions.mock.calls.length]).toEqual([0, 0]);
    server.emit('listening');
    await ready.promise;
    if (terminal) {
      expect(log.mock.calls).toEqual([
        [expect.stringMatching(/^Open Pilot [\d.]+ at http:\/\/127\.0\.0\.1:1969\/#sign-in=[\w.-]+$/)],
        [expect.stringMatching(/^The link signs you in once.* pnpm sign-in, .*pilot-startup-store.*access-token"$/)]
      ]);
    } else expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'ready', version: pilot.version });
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
  const busy = Object.assign(new Error('address in use'), { code: 'EADDRINUSE', port: 1969 });
  const server = Object.assign(new EventEmitter(), { listen: () => { queueMicrotask(() => server.emit('error', busy)); return server; } });
  createServer.mockReturnValue(server);
  loadConfig.mockResolvedValue({ ...address, port: 1969, dataDir: '/tmp/pilot-startup-store', enabledExtensions: ['codemode'], extensionModules: [], mcpServers: [], modelProviders: [], authMode: 'token' });
  const work = vi.fn();
  createRuntime.mockImplementation(async (_options, load) => { await load(); work(); });
  const { start } = await import('../src/host.ts');
  await expect(start()).rejects.toThrow('Port 1969 is already in use. Stop the other service or change server.port.');
  expect(work).not.toHaveBeenCalled();
  expect(closeSandbox).toHaveBeenCalledOnce();
});

it('opens tools in host order and closes the runtime before Code Mode if listening fails', async () => {
  vi.stubEnv('PILOT_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  const probe = Object.assign(new EventEmitter(), {
    listen() { queueMicrotask(() => probe.emit('listening')); return probe; }, close() {}
  });
  createServer.mockReturnValueOnce(probe).mockImplementationOnce(() => { throw new Error('listener failed'); });
  const order = ['example.clock', 'addon.goal', 'pilot.system-diagnostics', 'pilot.web-artifacts', 'pilot.public-web', 'pilot.skills',
    'pilot.add-ons', 'pilot.other-chats', 'pilot.project-read', 'pilot.bash', 'pilot.workspace', 'codemode', 'mcp.docs'];
  loadConfig.mockResolvedValue({
    ...address,
    dataDir: '/tmp/pilot-startup-store', codingRoot: '/project', workspaceRoot: '/files', authMode: 'token',
    enabledExtensions: order.toReversed(), mcpServers: [{ name: 'docs' }], modelProviders: [],
    extensionModules: [{ name: 'example.clock', file: resolve('examples/tools/clock.mjs') }]
  });
  const close = vi.fn();
  createRuntime.mockImplementation(async (_options, load) => {
    const { extensions, routineServiceCheck } = await load();
    expect(extensions.map((ext: HostExtension) => ext.name)).toEqual(order);
    // Chats go without the one that the owner has turned off.
    const on = (name: string) => extensions.find((ext: HostExtension) => ext.name === name).available();
    expect([on('pilot.system-diagnostics'), on('pilot.web-artifacts')]).toEqual([false, true]);
    expect(!!routineServiceCheck).toBe(['linux', 'darwin'].includes(process.platform));
    return { close };
  });
  const { start } = await import('../src/host.ts');
  await expect(start()).rejects.toThrow('listener failed');
  expect(close).toHaveBeenCalledBefore(closeSandbox);
  expect(closeSandbox).toHaveBeenCalledOnce();
});

it.each(['SIGTERM', 'storage failure'])('drains work on %s and ends a stuck shutdown before systemd does', async trigger => {
  vi.stubEnv('PILOT_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  const handle = vi.spyOn(process, 'once');
  const limits = vi.spyOn(globalThis, 'setTimeout');
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  const stream = Promise.withResolvers<ServerResponse>();
  const server = http.createServer((_request, response) => { response.flushHeaders(); stream.resolve(response); });
  const disconnected = vi.fn();
  server.once('close', disconnected);
  createServer.mockReturnValue(server);
  loadConfig.mockResolvedValue({ ...address, dataDir: '/tmp/pilot-startup-store', enabledExtensions: [], mcpServers: [], modelProviders: [], authMode: 'token',
    host: '127.0.0.1', port: 0 });
  const drained = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const drain = vi.fn(() => drained.promise);
  // A tool that ignores its cancellation keeps the store open.
  const close = vi.fn(() => closed.promise);
  const end = Promise.withResolvers<{ kind: 'failed'; error: Error }>();
  const provider = { status: () => ({ connected: false }) };
  createRuntime.mockResolvedValue({ chatgpt: provider, grok: provider, closed: end.promise, drain, close });

  const { start } = await import('../src/host.ts');
  const running = start();
  await vi.waitFor(() => expect(handle.mock.calls.some(([event]) => event === 'SIGTERM')).toBe(true));
  // A browser keeps the connection of an event stream that has ended.
  http.get({ port: (server.address() as AddressInfo).port, agent: new http.Agent({ keepAlive: true }) }, response => response.resume());
  const response = await stream.promise;
  const events = [];
  if (trigger === 'SIGTERM') handle.mock.calls.find(([event]) => event === 'SIGTERM')![1]();
  else {
    const previous = process.exitCode;
    const full = Object.assign(new Error('private details'), { errstr: 'database or disk is full' });
    events.push({ event: 'storage_failed', reason: full.errstr });
    try {
      end.resolve({ kind: 'failed', error: new AggregateError([full, new Error('cannot rollback')]) });
      await end.promise;
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = previous; }
  }
  expect(drain).toHaveBeenCalledExactlyOnceWith(15_000);
  response.end();
  await vi.waitFor(() => expect(disconnected).toHaveBeenCalled());
  await new Promise(setImmediate);
  expect(close).not.toHaveBeenCalled();
  drained.resolve();
  await vi.waitFor(() => expect(close).toHaveBeenCalled());
  expect(exit).not.toHaveBeenCalled();
  const limit = limits.mock.calls.findIndex(([, delayMs]) => delayMs === 28_000);
  (limits.mock.calls[limit][0] as () => void)();
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  clearTimeout(limits.mock.results[limit].value);
  closed.resolve();
  await running;
  events.push({ event: 'shutdown_timeout' });
  expect(log.mock.calls).toEqual(events.map(event => [JSON.stringify(event)]));
});
