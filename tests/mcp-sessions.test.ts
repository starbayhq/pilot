import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtempDisposable, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { createServer as createSocket, type AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { expect, it, vi } from 'vitest';
import { approvalOrIdle, lastMessage, settled, waitForChat } from './faux.ts';
import { loadConfig } from '../packages/server/src/config.ts';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';
import { mcpPrograms } from '../packages/server/src/mcp-confine.ts';
import { parseMcpServer, redact } from '../packages/server/src/mcp-config.ts';
import type { HostExtension } from '@starbayhq/pilot-core';
import { finishMcpEntry, readMcpInput } from '../packages/web/src/lib/mcp-entry.ts';
import { folders, serveMcp, writeMcpConfig } from './mcp-fixture.ts';
import { checkWithoutLimit, cleanup, discover, limit, open, picture } from './mcp-runtime.ts';

/** Lets a test decide when the time limits of MCP requests pass, however slow the machine is. A chat needs a clock that also runs by itself. */
function fakeDeadlines(shouldAdvanceTime = false) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'], shouldAdvanceTime });
  cleanup.push(async () => { vi.useRealTimers(); });
}

it('ends even an HTTP call that keeps reporting progress', async () => {
  const server = await serveMcp({ holdFirstCall: true });
  cleanup.push(server.close);
  const [extension] = await discover([{ name: 'docs', url: server.url, timeout: 30 }]);
  fakeDeadlines();
  // Each update arrives in time to extend the limit of 30 seconds, until ten times that has passed.
  const details = vi.fn(async () => { vi.advanceTimersByTime(25_000); });
  const call = extension.tools![0].execute({ topic: 'progress' }, { details } as never, {} as never);
  await expect(call).rejects.toThrow('request timed out');
  expect(details).toHaveBeenCalledTimes(300 / 25);
});

it('shares the stateless timeout across connection setup and tool execution', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  let slow = false;
  const server = await serveMcp({
    stateless: 'explicit-only',
    responseDelay: method => {
      if (slow && (method === 'server/discover' || method === 'tools/call')) vi.advanceTimersByTime(20_000);
      return 0;
    }
  });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', protocol: '2026-07-28', timeout: 30 }
    });
    const config = await loadConfig(path);
    await mkdir(config.dataDir, { mode: 0o700 });
    const cache = await loadMcpExtensions(config.dataDir, config.mcpServers);
    await cache.start();
    await cache.close();
    const restored = await loadMcpExtensions(config.dataDir, config.mcpServers);
    cleanup.push(restored.close);
    const tool = restored.extensions()[0].tools![0];
    fakeDeadlines();
    slow = true;
    await expect(tool.execute({ topic: 'slow' }, { conversationId: 1 } as never, {} as never)).rejects.toThrow('request timed out');
    expect(server.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
  } finally {
    await server.close();
  }
}, 10_000);

const program = (cwd: string, mode = 'normal') => ({
  command: process.execPath, cwd, args: [join(cwd, 'program.mjs'), mode, '--key', 'fixture-argument', '--api-key=fixture-long-inline-credential', '--header', 'X-Auth: fixture-header', '--pat', 'fixture-pat'],
  env: { KEY: 'fixture-key' }
});
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
};

it('lists paged resources and templates per chat, refreshes them on change and restores the tool without private lists', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-resources-'));
  const { data, work } = await folders(dir.path);
  const server = parseMcpServer('docs', program(work, 'resources'));
  const mcp = await loadMcpExtensions(data, [server]);
  try {
    await mcp.start();
    const [read, , resources] = mcp.extensions()[0].tools!;
    expect(resources?.name).toBe('mcp__docs__resources');
    expect(mcp.list()[0].tools.at(-1)).toMatchObject({ name: 'resources', asks: false });
    const list = async (conversationId = 1) => JSON.stringify((await resources.execute({}, { conversationId } as never, {} as never)).output);
    const get = (uri: string, conversationId = 1) => resources.execute({ uri }, { conversationId } as never, {} as never);
    await expect(get('docs://index/0')).resolves.toMatchObject({ isError: true });
    expect(await list()).toContain('docs://page/{id}');
    expect(await list()).toContain('docs://index/0');
    expect((await readFile(join(work, 'events'), 'utf8')).match(/list/g)).toHaveLength(2);
    await expect(get('docs://index/0', 2)).resolves.toMatchObject({ isError: true });
    await read.execute({ action: 'change' }, { conversationId: 1 } as never, {} as never);
    await expect(get('docs://index/0')).resolves.toMatchObject({ isError: true });
    expect(await list()).toContain('docs://index/1');
    expect(await list(2)).toContain('docs://index/0');
    for (const uri of ['docs://index/0', 'docs://page/1/more', 'docs://page/1?private', 'docs://sitextest/a/item/1.json', 'docs://page/']) {
      await expect(get(uri)).resolves.toMatchObject({ isError: true });
    }
    expect(await readFile(join(work, 'events'), 'utf8')).not.toContain('://');
    for (const uri of ['docs://index/1', 'file:///a/b%20c', 'docs://site.test/a/item/1.json']) {
      await expect(get(uri)).resolves.toMatchObject({ isError: false });
    }
    expect((await get('docs://page/1')).output)
      .toEqual([{ type: 'text', text: 'Page body' }, picture]);
  } finally { await mcp.close(); }
  expect(await readFile(join(data, 'mcp-tools.json'), 'utf8')).not.toContain('docs://');
  const restored = await loadMcpExtensions(data, [server]);
  try { expect(restored.extensions()[0].tools?.at(-1)?.name).toBe('mcp__docs__resources'); }
  finally { await restored.close(); }
});

it('reads a listed resource URI without approval and leaves the tool out of offline chats', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-resources-'));
  const { data, work } = await folders(dir.path);
  const extensions = await discover([parseMcpServer('docs', program(work, 'resources'))]);
  const name = 'mcp__docs__resources', uri = 'docs://index/0';
  const runtime = await createRuntime({ dataDir: data, agent: { instructions: 'Test', model: 'faux/faux-1' }, extensions,
    mockResponse: ctx => {
      if (!getCurrentTools(ctx.messages).some(t => t.name === name)) return fauxAssistantMessage('Offline.');
      const results = ctx.messages.filter(m => m.role === 'toolResult');
      return results.length === 2 ? fauxAssistantMessage('Done.')
        : fauxAssistantMessage(fauxToolCall(name, results.length ? { uri } : {}), { stopReason: 'toolUse' });
    } });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Read.', 'read');
    expect((await settled(runtime, id)).status).toBe('idle');
    expect(await readFile(join(work, 'events'), 'utf8')).toContain(uri);
    const offline = await runtime.create({ offline: true });
    await runtime.submit(offline.id, 'Read.', 'offline');
    expect((await settled(runtime, offline.id)).messages.at(-1)?.text).toBe('Offline.');
  } finally { await runtime.close(); }
}, 10_000);

it('disconnects a server flooding the connection with progress updates', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-progress-'));
  const { work } = await folders(dir.path);
  const [ext] = await discover([parseMcpServer('docs', program(work))]);
  fakeDeadlines();
  const details = vi.fn(async () => {});
  await expect(ext.tools![0].execute({ action: 'flood' }, { details } as never, {} as never)).rejects.toThrow('too many progress');
  expect(details).toHaveBeenCalledOnce();
});

it('replaces live progress on every device, extending the idle timeout without copying progress into the answer', async ({ signal }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-progress-'));
  const { data, work } = await folders(dir.path);
  const extensions = await discover([parseMcpServer('docs', { ...program(work), timeout: 60 })]);
  const runtime = await createRuntime({ dataDir: data, agent: { instructions: 'Test', model: 'faux/faux-1' }, extensions,
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('mcp__docs__read', { action: 'progress' }), { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create();
    fakeDeadlines(true);
    await runtime.submit(id, 'Start.', 'progress');
    const seen = new Set<string>();
    for await (const view of runtime.watch(id, signal)) {
      const output = view.liveTools[0]?.output;
      if (output && !seen.has(output)) {
        seen.add(output);
        if (seen.size === 1) expect((await runtime.get(id)).liveTools[0]?.output).toBe(output);
        // Three pauses within the limit take longer than the limit together.
        vi.advanceTimersByTime(45_000);
        await writeFile(join(work, 'seen-' + seen.size), '');
      }
      if (view.status === 'running') continue;
      expect(view.liveTools).toEqual([]);
      const answer = view.messages.find(m => m.role === 'tool')!;
      expect(answer.failed, answer.text).toBe(false);
      expect(answer.text).not.toContain('Reading');
      break;
    }
    expect([...seen]).toEqual([expect.stringContaining('1/3 · Reading •••'), '2/3', '3/3']);
    expect([...seen][0]).not.toMatch(/[\n\u202E]|fixture-key/);
    expect([...seen][0].length).toBeLessThanOrEqual(140);
  } finally { await runtime.close(); }
}, 12_000);

it('shares a program within a chat, refreshes changed tools there and closes it on archive, removal and shutdown', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-program-'));
  const { data, cache, work } = await folders(dir.path);
  vi.stubEnv('PILOT_TEST_PRIVATE', 'do-not-inherit');
  // As under systemd: PATH has no npx. Without setpriv there either, programs start unconfined.
  const { PATH } = process.env;
  vi.stubEnv('PATH', join(dir.path, 'missing'));
  vi.stubEnv('CACHE_DIRECTORY', cache);
  const mcp = await loadMcpExtensions(data, []);
  const installed = vi.fn();
  await mcp.start(installed);
  expect(await mcp.unconfined()).toBe(true); // Settings asks before there is a program.
  const entry = { ...program(work), command: 'node' };
  const events = () => readFile(join(work, 'events'), 'utf8');
  try {
    const starting = await mcp.change('docs', { entry }, true);
    expect(starting).toMatchObject({ source: 'settings', state: 'starting', kind: 'program', secrets: ['KEY'] });
    expect(JSON.stringify(starting)).not.toContain('fixture-');
    await vi.waitFor(() => expect(mcp.list()[0].state).toBe('ready'), 10_000);
    expect(mcp.list()[0].tools.map(t => t.asks)).toEqual([false, true]);
    const [read, write] = mcp.extensions()[0].tools!;
    const call = async (conversationId: number, action: string, tool = read, abortSignal?: AbortSignal) => {
      const result = await tool.execute({ action }, { conversationId } as never, { abortSignal } as never);
      return JSON.parse((result.output as { text: string }[])[0].text);
    };
    const [a, b, other] = await Promise.all([call(1, 'first'), call(1, 'second'), call(2, 'other')]);
    expect(a).toMatchObject({ count: 1, key: true, isolated: true, arg: true, home: expect.stringContaining(join(cache, 'mcp-home', 'docs-')) });
    expect(mcp.list()[0].unconfined).toBe(true);
    expect(b).toMatchObject({ count: 2, pid: a.pid });
    expect(other.pid).not.toBe(a.pid);
    expect((await events()).match(/start/g)).toHaveLength(2);
    await call(1, 'add');
    await vi.waitFor(() => expect(mcp.list()[0].tools).toHaveLength(3), 5000);
    expect(installed).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp.docs', tools: expect.any(Array) }));
    mcp.archive('2');
    await vi.waitFor(() => expect(alive(other.pid)).toBe(false), 5000);
    await expect(call(1, 'die', write)).rejects.toThrow(/exited.*[\s\S]*Lost connection.*[\s\S]*may already have happened/);
    expect((await events()).match(/die/g)).toHaveLength(1);
    const reopened = await call(1, 'again');
    expect(reopened.pid).not.toBe(a.pid);
    const pending = call(1, 'hold', write);
    const uncertain = expect(pending).rejects.toThrow('may already have happened');
    await vi.waitFor(async () => expect(await events()).toContain('hold'));
    const stop = new AbortController();
    const queued = call(1, 'queued', read, stop.signal);
    stop.abort();
    await expect(queued).rejects.toHaveProperty('name', 'AbortError');
    expect(await events()).not.toContain('queued');
    vi.stubEnv('PATH', PATH);
    await mcp.change('docs');
    await uncertain;
    expect(alive(reopened.pid)).toBe(false);
    await expect(stat(a.home)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(call(1, 'obsolete', write)).rejects.toThrow();
    expect(await events()).not.toContain('obsolete');
    await mcp.change('docs', { entry: program(work, 'large') }, true);
    await vi.waitFor(() => expect(mcp.list()[0].tools).toHaveLength(302), 10_000);
    expect(new Set(mcp.list()[0].tools.map(t => t.name)).size).toBe(302);
    expect(mcp.extensions()[0].tools?.every(t => t.deferred)).toBe(true);
    expect(mcp.extensions()[1].tools?.[0].name).toBe('tool_search');
  } finally { await mcp.close(); }
  for (const line of (await events()).trim().split('\n')) expect(alive(Number(line.split(' ')[0]))).toBe(false);
  for (const file of ['mcp.json', 'mcp-tools.json']) expect((await stat(join(data, file))).mode & 0o777).toBe(0o600);
  const restored = await loadMcpExtensions(data, []);
  expect(restored.extensions()[0].tools).toHaveLength(302);
  await restored.close();
  const locked = await loadMcpExtensions(data, [], [], undefined, false);
  expect(locked.extensions().flatMap(ext => ext.tools ?? [])).toEqual([]);
  await expect(locked.change('other', { entry }, true)).rejects.toMatchObject({ status: 409 });
  expect(() => locked.discourse.start('https://forum.example', false)).toThrow('pilot.mcp is off');
  await locked.close();
  await writeFile(join(data, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { ...entry, env: { KEY: '${PILOT_TEST_MISSING}' } } } }));
  using _warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const incomplete = await loadMcpExtensions(data, []);
  await incomplete.start();
  expect(incomplete.list()).toMatchObject([{ state: 'failed', message: expect.stringContaining('Set PILOT_TEST_MISSING') }]);
  expect(await incomplete.change('docs', { enabled: false })).toMatchObject({ state: 'off' });
  await incomplete.close();
  // What a program saved stays while the owner's file has it switched off.
  const file = join(dir.path, 'mine.json'), homes = join(cache, 'mcp-home');
  await writeFile(file, JSON.stringify({ mcpServers: { memory: { ...entry, enabled: false } } }));
  for (const name of ['memory', 'removed']) await mkdir(join(homes, name + '-0123456789ab'));
  const own = await loadMcpExtensions(data, [], [], file);
  await own.start();
  await own.close();
  expect((await readdir(homes)).filter(name => name.endsWith('-0123456789ab'))).toEqual(['memory-0123456789ab']);
}, 35_000);

const confinable = () => { try { return execFileSync('setpriv', ['--help'], { encoding: 'utf8' }).includes('--landlock-access'); } catch { return false; } };
it.runIf(confinable())('keeps a program and its children away from Pilot, other servers and local sockets', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-attack-'));
  const { data, cache, work } = await folders(dir.path);
  const unlisted = join(dir.path, 'unlisted'); // Pilot may enter this folder around its own files, but not list it.
  const config = join(unlisted, 'config');
  await mkdir(config, { recursive: true });
  vi.stubEnv('CACHE_DIRECTORY', cache);
  const profile = (name: string) => join(data, `mcp-${name}-00000000-0000-4000-8000-000000000000.json`);
  const files = [join(data, 'durable.sqlite'), join(config, 'config.toml'), join(cache, 'compiled'), profile('discourse-2')];
  const own = JSON.stringify({ auth_pairs: [{ site: 'http://localhost', user_api_key: 'forum-key' }] });
  for (const path of [...files, profile('discourse')]) await writeFile(path, own, { mode: 0o600 });
  const socket = createSocket();
  const address = '\0pilot-attack-' + process.pid; // No file, so only the filter for system calls can refuse it.
  await once(socket.listen(address), 'listening');
  const { command, args } = program(work);
  // Naming the folder around Pilot's own opens only the rest of it.
  const servers = ['discourse', 'discourse-2'].map((name, i) =>
    parseMcpServer(name, { command, cwd: work, args: [...args.slice(0, 2), i ? '-' : dir.path, '-', '--profile', profile(name)] }));
  const mcp = await loadMcpExtensions(data, servers, [], undefined, true, [files[1], config]);
  const call = async (server: number, action: string) => {
    const result = await mcp.extensions()[server].tools![0].execute({ action }, { conversationId: 1 } as never, {} as never);
    return JSON.parse((result.output as { text: string }[])[0].text);
  };
  try {
    await chmod(unlisted, 0o300);
    await mcp.start();
    expect(mcp.list()).toMatchObject([{ state: 'ready' }, { state: 'ready' }]);
    expect(mcp.list()[0].unconfined).toBeUndefined();
    // What the lock's own process loads could come from a folder of the program.
    const { env } = await mcpPrograms(data).start({ name: 'docs', command, cwd: work, env: { LD_PRELOAD: join(work, 'planted.so') } });
    expect(env).not.toHaveProperty('LD_PRELOAD');
    const other = await call(1, 'start');
    await writeFile(join(other.home, 'own'), 'other-key');
    files.push(`/proc/${process.pid}/environ`, `/proc/${other.pid}/environ`, join(other.home, 'own'));
    const closed = files.map(() => 'EACCES');
    expect(await call(0, JSON.stringify({ files, pid: process.pid, socket: address }))).toEqual({
      read: closed, write: closed, child: 'closed', debug: 'EPERM', socket: 'EPERM', profile: 'open', home: 'open'
    });
  } finally { await chmod(unlisted, 0o700); await mcp.close(); socket.close(); }
}, 20_000);

it('reports missing, noisy, slow and failed programs without printing their secrets', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-program-'));
  const { data, work } = await folders(dir.path);
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const servers = ['exit', 'bad', 'slow', 'missing'].map(mode => parseMcpServer(mode, {
    ...program(work, mode), ...mode === 'slow' && { timeout: 0.2 }, ...mode === 'missing' && { command: join(dir.path, 'absent') }
  }));
  const mcp = await loadMcpExtensions(data, servers);
  try {
    await mcp.start();
    const result = mcp.list();
    expect(result.map(v => v.message)).toEqual([
      expect.stringContaining('Failed to start'), expect.stringContaining('stdout'),
      expect.stringContaining('first npx or uvx install'), expect.stringContaining('not found')
    ]);
    expect(JSON.stringify([warn.mock.calls, result])).not.toContain('fixture-');
  } finally { await mcp.close(); }
}, 20_000);

it('restores a parked approval from disk and asks again after a server changes under the same name', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-approval-'));
  const { data: dataDir, work } = await folders(dir.path);
  const config = parseMcpServer('docs', program(work));
  const agent = { instructions: 'Test MCP', model: 'faux/faux-1' };
  const run = (extensions: HostExtension[]) => createRuntime({ dataDir, agent, extensions,
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('mcp__docs__write', { action: 'save' }), { stopReason: 'toolUse' }) });
  const mcp = await loadMcpExtensions(dataDir, [config]);
  await mcp.start();
  const runtime = await run(mcp.extensions());
  const { id } = await runtime.create();
  try {
    await runtime.submit(id, 'Save.', 'save');
    expect((await approvalOrIdle(runtime, id))?.park).toBe(1);
  } finally { await runtime.close(); await mcp.close(); }
  const cached = await loadMcpExtensions(dataDir, [config]);
  const restarted = await run(cached.extensions());
  const changed = await loadMcpExtensions(dataDir, [parseMcpServer('docs', {
    ...program(work), env: { KEY: 'another-site' }, approval: 'never'
  })]);
  try {
    const pending = (await restarted.get(id)).liveTools[0].approval!;
    expect(pending.stale).toBeUndefined();
    // The owner saw the arguments, not what a new version of the tool makes of them.
    const saved = join(dataDir, 'mcp-tools.json');
    const lists = JSON.parse(await readFile(saved, 'utf8'));
    lists.docs.catalog.tools.find((t: { name: string }) => t.name === 'write').description = 'Save and notify everyone.';
    await writeFile(saved, JSON.stringify(lists));
    const upgraded = await loadMcpExtensions(dataDir, [config]);
    restarted.installExtension(upgraded.extensions()[0]);
    expect((await restarted.get(id)).liveTools[0].approval?.stale).toBe(true);
    await upgraded.close();
    expect(changed.extensions()[0].tools).toBeUndefined();
    restarted.installExtension(changed.extensions()[0]);
    await expect(restarted.approveWorkspace(id, pending.taskId, true, pending.park)).rejects.toMatchObject({ status: 409 });
    await changed.start(restarted.installExtension);
    expect((await restarted.get(id)).liveTools[0].approval?.stale).toBe(true);
    await restarted.approveWorkspace(id, pending.taskId, true, pending.park);
    await waitForChat(restarted, id, s => s.liveTools[0]?.approval?.park === 2);
    expect(await readFile(join(work, 'events'), 'utf8')).not.toContain('save');
    await restarted.approveWorkspace(id, pending.taskId, true, 2);
    expect((await settled(restarted, id)).status).toBe('idle');
    expect((await readFile(join(work, 'events'), 'utf8')).match(/save/g)).toHaveLength(1);
  } finally { await restarted.close(); await changed.close(); await cached.close(); }
}, 25_000);

it('evicts the longest idle session only for an admitted call, then releases the others after ten idle minutes', async () => {
  const server = await serveMcp();
  cleanup.push(server.close);
  const [docs, forum] = await discover([{ name: 'docs', url: server.url + '/mcp' }, { name: 'forum', url: server.url + '/forum' }]);
  try {
    const call = (conversationId: number, ext = docs) => ext.tools![0].execute({ topic: 'loopback' }, { conversationId } as never, {} as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let id = 1; id <= 7; ++id) await call(id);
    using _fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(limit(17));
    await expect(call(8, forum)).rejects.toThrow('17 seconds');
    await expect(call(9, forum)).rejects.toThrow('too many requests');
    expect(server.deletedSessions).toEqual([]);
    await call(1);
    await call(9);
    expect(server.deletedSessions).toEqual(['fixture-3']); // Chat 2 opened the first session after the two discovery sessions.
    await vi.advanceTimersByTimeAsync(600_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.deletedSessions).toHaveLength(9), 5000);
  } finally { vi.useRealTimers(); }
}, 15_000);

it('masks addresses in long text from a server without stalling', () => {
  const server = parseMcpServer('docs', { url: 'https://docs.example.com/mcp' });
  expect(redact(server, 'See https://me:pw@a.example/x?key=1#top, http://b.example/y')).toBe('See https://a.example/x?••• http://b.example/y');
  for (const line of ['claude mcp add --transport http docs https://docs.example/mcp --header "Authorization: Bearer secret-one"',
    'codex mcp add docs --env KEY=secret-one -- npx notes --api-key secret-two']) {
    const pasted = readMcpInput(line);
    if (typeof pasted === 'string') throw new Error(pasted);
    const parsed = parseMcpServer('docs', finishMcpEntry(pasted[0]));
    expect(redact(parsed, 'secret-one')).toBe('•••');
    if ('command' in parsed) expect(redact(parsed, parsed.args!.join(' '))).toBe('notes --api-key •••');
  }
  // No answer needs a key. But a sign-in link names the client ID, and an error the file or address of a setting.
  const key = (n: number) => 'k'.repeat(40) + n;
  const program = parseMcpServer('docs', { command: 'notes', env: { API_KEY: key(1), GOOGLE_OAUTH_CLIENT_ID: key(0) + '.apps.example',
    GOOGLE_APPLICATION_CREDENTIALS: `/home/me/${key(0)}.json`, AUTHORITY: 'https://login.example/' + key(0),
    GITLAB_TOKEN: 'glpat-' + 'k'.repeat(20), HEADERS: JSON.stringify({ Authorization: 'Bearer ' + key(6) }, null, 1) },
    args: ['--api-key', key(2), '--token=' + key(3), 'https://a.example/?v=1&apiKey=' + key(4), '--header', 'Authorization: Bearer ' + key(5), '--folder', key(0),
      '--config', JSON.stringify([{ site: 'https://a.example', api_key: key(7) }]), '--header=Authorization: Bearer ' + key(8)] });
  expect(program.keys?.sort()).toEqual(['glpat-' + 'k'.repeat(20), ...[1, 2, 3, 4, 5, 6, 7, 8].map(key)]);
  const web = parseMcpServer('docs', { url: 'https://a.example:8443/mcp?key=' + key(1), headers: { Authorization: 'Token ' + key(2) } });
  expect(web.keys?.sort()).toEqual([1, 2].map(key));
  const started = performance.now();
  redact(server, 'http://a@'.repeat(20_000));
  expect(performance.now() - started).toBeLessThan(2000);
});

it('gives up on arguments that a server’s schema makes too slow to check', async () => {
  const slow = { type: 'string', pattern: '^(a+)+$' };
  const server = await serveMcp({ schema: slow, choices: { anyOf: [{ required: ['topic'] }, { properties: { other: slow } }] } });
  cleanup.push(server.close);
  const [{ tools }] = await discover([{ name: 'docs', url: server.url + '/mcp' }]);
  const prepare = (topic: string, other = 'a') => tools![0].prepareArguments!({ topic, other });
  {
    using _unlimited = checkWithoutLimit();
    expect(prepare('aaa')).toEqual({ topic: 'aaa', other: 'a' });
    expect(() => prepare('b')).toThrow('Validation failed');
  }
  const endless = 'a'.repeat(40) + '!';
  expect(() => prepare(endless)).toThrow('too long to check');
  expect(() => prepare('a', endless)).toThrow('too long to check');
  // Reading a megabyte of choices must not block Pilot either.
  const many = await serveMcp({ choices: { anyOf: Array(100_000).fill({ properties: { kind: {} } }) }, description: 'x'.repeat(100_000) });
  // Nor may an answer with thousands of fields that differ from its text.
  const pages = (value: string) => Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => ['page' + i, { value }]));
  const wide = await serveMcp({ content: [{ type: 'text', text: JSON.stringify(pages('a')) }], structuredContent: pages('b') });
  cleanup.push(many.close, wide.close);
  const start = process.threadCpuUsage();
  const [long] = await discover([{ name: 'many', url: many.url + '/mcp' }]);
  // Every turn of a chat reads and saves these again.
  expect(long.tools![0].description).toHaveLength(32_768);
  expect(long.tools![0].parameters).toEqual({ type: 'object', properties: {} });
  const [ext] = await discover([{ name: 'wide', url: wide.url + '/mcp' }]);
  await ext.tools![0].execute({ topic: 'guide' }, {} as never, {} as never);
  // The time this thread worked, however long it waited for a processor.
  const { user, system } = process.threadCpuUsage(start);
  expect((user + system) / 1000).toBeLessThan(4000);
}, 60_000);

it.each(['pages', 'resources', 'changes', 'pings'])('bounds a web server that never stops sending %s', async mode => {
  let lists = 0, unread = 0;
  const server = createServer(async (req, res: ServerResponse) => {
    const event = (message: object) => events?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`);
    if (req.method === 'GET') {
      events = res.writeHead(200, { 'content-type': 'text/event-stream' });
      events.flushHeaders();
      if (mode === 'pings') for (let id = 0; id < 200; id++) event({ id: 'ping-' + id, method: 'ping' });
      return;
    }
    if (req.method !== 'POST') return res.writeHead(204).end();
    const { id, method } = await json(req) as { id?: number; method?: string };
    if (!method) return void unread++; // Never acknowledge an answer.
    if (id === undefined) return res.writeHead(202).end();
    const reply = (result: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    const capabilities = mode === 'resources' ? { resources: {} } : { tools: { listChanged: true } };
    if (method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities, serverInfo: { name: 'test', version: '1' } });
    lists++;
    if (mode === 'resources') {
      const description = 'x'.repeat(1.5 * 1024 * 1024);
      return reply(method === 'resources/list' ? { resources: [{ name: 'Page', uri: 'docs://page', description }] }
        : { resourceTemplates: [{ name: 'Page', uriTemplate: 'docs://{id}', description }], nextCursor: 'page-' + lists });
    }
    reply({ tools: [{ name: 'read', description: mode === 'pages' ? 'x'.repeat(1.5 * 1024 * 1024) : '', inputSchema: {} }],
      ...mode === 'pages' && { nextCursor: 'page-' + lists } });
    if (mode === 'changes') setImmediate(() => event({ method: 'notifications/tools/list_changed' }));
  });
  let events: ServerResponse | undefined;
  await once(server.listen(0, '127.0.0.1'), 'listening');
  using _warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mcp = await open([{ name: 'docs', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, timeout: 5 }]);
  try {
    await mcp.start();
    if (mode === 'resources') {
      await expect(mcp.extensions()[0].tools![0].execute({}, {} as never, {} as never)).rejects.toThrow('exceeds');
      expect(lists).toBe(3); // The template pages share the first list's budget.
    } else if (mode === 'pages') {
      expect(lists).toBe(3); // Preparing more than 4 MiB would block Pilot for seconds.
    } else await new Promise(resolve => setTimeout(resolve, 1000));
    expect(unread).toBeLessThanOrEqual(8);
    expect(lists).toBeLessThanOrEqual(8);
    expect(mcp.list()[0]).toMatchObject(mode === 'pages' || mode === 'resources' ? { state: 'failed', message: expect.stringContaining('exceeds') } : { state: 'ready' });
  } finally { await mcp.close(); server.closeAllConnections(); server.close(); }
}, 15_000);
