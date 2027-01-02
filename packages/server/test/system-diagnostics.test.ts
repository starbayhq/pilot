import { compile } from '@earendil-works/pi-schema';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRuntime, type GuardedTool } from '@starbayhq/pilot-core';
import { approvalOrIdle, lastMessage, settled } from '../../../tests/faux.ts';
import { beforeEach, expect, it, vi } from 'vitest';
import { checkRoutineService, systemDiagnosticsExtension } from '../src/system-diagnostics.ts';

const { platform, runDiagnosticCommand } = vi.hoisted(() => ({
  platform: vi.fn(() => process.platform), runDiagnosticCommand: vi.fn<typeof import('../src/diagnostics-command.ts').runDiagnosticCommand>()
}));
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), platform }));
vi.mock('../src/diagnostics-command.ts', () => ({ runDiagnosticCommand }));

const signal = new AbortController().signal;
async function invoke(name: string, args: object = {}, stored = false) {
  const tool = systemDiagnosticsExtension.tools?.find(tool => tool.name === name)!;
  type Args = Parameters<typeof tool.execute>;
  // Pi prepares the arguments of a new call. A call that waited for approval runs with the ones it stored.
  if (!stored) args = tool.prepareArguments?.(args) ?? args;
  const result = await tool.execute(args as Args[0], {} as Args[1], { abortSignal: signal } as Args[2]);
  expect(result.output).toEqual([{ type: 'text', text: expect.any(String) }]);
  const part = result.output?.[0];
  if (part?.type !== 'text') throw new Error('Expected a text result.');
  return JSON.parse(part.text);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(platform).mockReturnValue(process.platform);
});

it('measures host memory, CPUs, uptime and the root volume', async () => {
  const host = await invoke('system_overview');
  expect(host.platform).toBe(process.platform);
  expect(host.memory.totalMiB).toBeGreaterThan(0);
  expect(host.memory.freeMiB).toBeLessThanOrEqual(host.memory.totalMiB);
  expect(host.logicalCpus).toBeGreaterThan(0);
  expect(host.uptimeSeconds).toBeGreaterThanOrEqual(0);
  expect(host.rootFilesystem.totalMiB).toBeGreaterThan(0);
  expect(host.rootFilesystem.availableMiB).toBeLessThanOrEqual(host.rootFilesystem.totalMiB);
  expect(runDiagnosticCommand).not.toHaveBeenCalled();
});

it('ranks the ten largest RSS values numerically and returns only executable basenames', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  const rows = Array.from({ length: 12 }, (_, i) => `${i + 1} ${512 * i} 0.1 /private/An App ${i + 1}`);
  vi.mocked(runDiagnosticCommand).mockResolvedValue(['malformed', ...rows].join('\n'));
  const top = await invoke('top_processes', { sort_by: 'memory' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/bin/ps', ['-A', '-o', 'pid=,rss=,pcpu=,comm='], signal);
  expect(top.sortedBy).toBe('rssKiB');
  expect(top.processes).toEqual(rows.slice(2).reverse().map((_, index) => ({
    pid: 12 - index, name: `An App ${12 - index}`, cpuPercent: 0.1, rssKiB: 512 * (11 - index)
  })));
});

it('reports launchd state without exposing arguments, environment, or nested service data', async () => {
  vi.mocked(platform).mockReturnValue('darwin');
  vi.mocked(runDiagnosticCommand).mockResolvedValue([
    'system/com.example.demo = {', '\tstate = running', '\tpid = 803',
    '\targuments = {', '\t\t/usr/bin/private', '\t}', '\tenvironment = {',
    '\t\tTOKEN => secret', '\t}', '\tgroup = {', '\t\tstate = waiting', '\t}', '}'
  ].join('\n'));
  const service = await invoke('service_status', { name: 'com.example.demo' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/bin/launchctl', ['print', 'system/com.example.demo'], signal);
  expect(service).toEqual({ manager: 'launchd', domain: 'system', name: 'com.example.demo', state: 'running', pid: 803 });
});

it('requests only four systemd properties for one exact unit in the selected manager', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('SubState=running\nMainPID=123\nLoadState=loaded\nActiveState=active\nEnvironment=TOKEN=secret');
  const service = await invoke('service_status', { name: 'worker@instance', scope: 'user' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/systemctl', [
    '--user', '--no-pager', 'show', '--property=LoadState,ActiveState,SubState,MainPID', '--', 'worker@instance.service'
  ], signal);
  expect(service).toEqual({
    manager: 'systemd', scope: 'user', name: 'worker@instance.service', SubState: 'running',
    MainPID: 123, LoadState: 'loaded', ActiveState: 'active'
  });
});

it('reports stable service states and distinguishes missing or transitional units from outages', async () => {
  const condition = { kind: 'service', name: 'worker', scope: 'user' } as const;
  for (const [os, results] of [
    ['linux', [
      ['LoadState=loaded\nActiveState=active', 'active'], ['LoadState=loaded\nActiveState=reloading', 'active'],
      ['LoadState=loaded\nActiveState=inactive', 'inactive'], ['LoadState=loaded\nActiveState=failed', 'inactive'],
      ['LoadState=loaded\nActiveState=activating', 'unavailable'], ['LoadState=not-found\nActiveState=inactive', 'unavailable']
    ]],
    ['darwin', [['\tstate = running', 'active'], ['\tstate = waiting', 'inactive'], ['\tstate = spawned', 'unavailable']]]
  ] as const) {
    vi.mocked(platform).mockReturnValue(os);
    for (const [raw, status] of results) {
      vi.mocked(runDiagnosticCommand).mockResolvedValueOnce(raw);
      expect(await checkRoutineService(condition, signal)).toBe(status);
    }
  }
});

it.each(['--all', 'system/foo', 'x\njournal'])(
  'rejects invalid service identifier %j in the tool schema', name => {
    for (const tool of systemDiagnosticsExtension.tools!.filter(tool => ['service_status', 'service_logs'].includes(tool.name))) {
      expect(compile(tool.parameters).check({ name })).toBe(false);
    }
  }
);

it('reports Linux listeners even when the owner is unavailable', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('LISTEN 0 128 [::1]:8080 [::]:*\n');
  expect(await invoke('listening_port', { port: 8080 })).toEqual({
    port: 8080, listeners: [{ address: '[::1]:8080', processes: [] }]
  });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/ss', ['-H', '-ltnp', 'sport = :8080'], signal);
});

it('bounds service logs to one named service with a line limit', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('service started\n');
  expect(await invoke('service_logs', { name: 'demo', scope: 'user', lines: 4 })).toEqual({ name: 'demo', log: 'service started' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/journalctl', [
    '--user', '--no-pager', '--output=short-iso', '--unit=demo.service', '--lines=4'
  ], signal);
});

it('refuses a stored request whose card promised something else', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  await expect(invoke('service_logs', { name: 'demo' }, true)).rejects.toThrow('made for another version of Pilot or another system');
  expect(runDiagnosticCommand).not.toHaveBeenCalled();
});

it('keeps the newest service log text in valid JSON within Pi’s byte limit', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  const name = 'x'.repeat(255);
  const exact = 'a'.repeat(50 * 1024 - Buffer.byteLength(JSON.stringify({ name, log: '' })));
  vi.mocked(runDiagnosticCommand).mockResolvedValueOnce(exact);
  expect(await invoke('service_logs', { name })).toEqual({ name, log: exact });
  for (const log of [exact, 'event '.repeat(9000), '🌿'.repeat(15000), '\u0001'.repeat(9000)]) {
    const text = log + '\nmost recent event';
    vi.mocked(runDiagnosticCommand).mockResolvedValueOnce(text);
    const result = await invoke('service_logs', { name });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50 * 1024);
    expect(result).toMatchObject({ name, truncated: true });
    expect(result.log.isWellFormed()).toBe(true);
    expect(result.log.endsWith('most recent event')).toBe(true);
    expect(text.endsWith(result.log)).toBe(true);
  }
});

it('reads service logs only after the user approves exactly what the call covers', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  // The tools take the name of the system when they load.
  vi.resetModules();
  const { systemDiagnosticsExtension } = await import('../src/system-diagnostics.ts');
  const asks = systemDiagnosticsExtension.tools!.flatMap(tool => (tool as GuardedTool).approval ? [[tool.name, (tool as GuardedTool).approval!.scope]] : []);
  // An approval from before the scope named the system does not count.
  expect(asks).toEqual([['service_logs', 'pilot.service-logs.linux']]);
  vi.mocked(runDiagnosticCommand).mockResolvedValue('header\nTOKEN=secret');
  const root = await mkdtemp(join(tmpdir(), 'pilot-logs-'));
  const runtime = await createRuntime({
    dataDir: join(root, 'data'), agent: { instructions: '', model: 'faux/faux-1' }, extensions: [systemDiagnosticsExtension],
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('service_logs', { name: 'demo' }), { stopReason: 'toolUse' })
  });
  try {
    const { id } = await runtime.create();
    for (const allow of [false, true]) {
      await runtime.submit(id, 'Check the logs.', 'logs-' + allow);
      const request = (await approvalOrIdle(runtime, id))!;
      expect(request).toMatchObject({ external: true, arguments: JSON.stringify({ name: 'demo', scope: 'system', lines: 30 }, null, 2) });
      expect(runDiagnosticCommand).not.toHaveBeenCalled();
      await runtime.approveWorkspace(id, request.taskId, allow, request.park);
      const { messages } = await settled(runtime, id);
      expect(messages.findLast(message => message.role === 'tool')).toMatchObject(allow
        ? { failed: false, text: expect.stringContaining('TOKEN=secret') }
        : { failed: true, text: expect.stringContaining('The user denied this action.') });
      // The time would include the wait for the owner.
      expect(messages.findLast(message => message.role === 'tool')).not.toHaveProperty('durationMs');
    }
    expect(runDiagnosticCommand).toHaveBeenCalledOnce();
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
