import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ConversationSnapshot, PilotRuntime, WorkspaceLocation } from '@starbayhq/pilot-core';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { workspaceTools, type WorkspaceConfig } from './fixtures/workspace.ts';

const execute = promisify(execFile);
const origin = 'http://localhost';
const token = 'workspace-settings-test';
const localSupported = ['linux', 'darwin'].includes(process.platform) && process.getuid?.() !== 0;
const localTest = it.skipIf(!localSupported);
let dataDir: string, runtime: PilotRuntime, app: ReturnType<typeof createApp>, cookie: string;
const { open: openWorkspace, until, settled, promptFor, start, run, approval, toolNames, checkCommands } = workspaceTools();

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'pilot-settings-')); });
afterEach(async () => {
  try { await runtime?.close(); }
  finally { await rm(dataDir, { recursive: true, force: true }); }
});

function request(method: string, path: string, data?: unknown) {
  return app.request(origin + '/api/v1' + path, { method, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
}

async function open(config?: WorkspaceConfig) {
  runtime = await openWorkspace(dataDir, config);
  app = createApp({ runtime, dataDir, token, origin });
  cookie = '';
  const login = await request('POST', '/session', { token });
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
}

async function save(enabled: WorkspaceLocation[], defaultLocation: WorkspaceLocation | null, revision = runtime.workspaceSettings!.revision) {
  return request('PUT', '/settings/workspace', { revision, enabled, defaultLocation });
}

async function waitForJob(chat: string, id: string, expected: { state: string; exitCode?: number; outputTail?: string }) {
  const job = JSON.parse(await run(chat, 'background_jobs', { id, wait: expected.state === 'running' ? 1 : 5 }));
  expect(job).toMatchObject({ id, ...expected });
  return job;
}

it.skipIf(process.platform === 'win32')('does not connect to a configured SSH machine on a fresh install before the owner enables it', async () => {
  const ssh_config = join(dataDir, 'ssh.conf');
  const connectionAttempt = join(dataDir, 'attempted');
  await writeFile(ssh_config, 'Host configured-build\n  ProxyCommand /usr/bin/touch ' + JSON.stringify(connectionAttempt) + '\n');
  await open({ developmentWorkspace: { host: 'configured-build', user: 'test', ssh_config, projects_root: '/tmp' } });
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null, revision: 0 });
  expect(await runtime.create({})).toMatchObject({ location: 'none' });
  expect(existsSync(connectionAttempt)).toBe(false);
  expect((await save(['ssh'], 'ssh')).status).toBe(503);
  expect(existsSync(connectionAttempt)).toBe(true);
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null, revision: 0 });

  // Even a working login can fail before the directory probe returns JSON.
  vi.stubEnv('PATH', dataDir);
  try {
    for (const [reply, hint] of [
      ['echo "exec: node: not found" >&2; exit 127', /Node.js 18/],
      ['echo "[eval1]:12\nSyntaxError: Unexpected token ?" >&2; exit 1', /Node.js 18/],
      ['echo "sh: ts-node: not found" >&2; exit 127', /ts-node/],
      ['echo Welcome; echo "{}"', /standard output/]
    ] as const) {
      await writeFile(join(dataDir, 'ssh'), '#!/bin/sh\n' + reply, { mode: 0o700 });
      expect((await save(['ssh'], 'ssh')).status).toBe(503);
      expect(runtime.workspaceSettings!.locations.find(row => row.id === 'ssh')?.error).toMatch(hint);
    }
  } finally { vi.unstubAllEnvs(); }
});

localTest('does not infer a command or write result from a new SSH connection', async () => {
  await writeFile(join(dataDir, 'ssh'), `#!/bin/sh
read -r request
case "$request" in
  *'"operation":"inspect"'*) echo '{"identity":"test"}' ;;
  *'"operation":"listProjects"'*) echo '{"folders":[],"projects":[]}' ;;
  *'"operation":"probeGit"'*) echo '{"files":[],"omitted":false,"noGit":true}' ;;
  *'"rules":true'*) echo '{"error":"missing","code":"not_found"}' ;;
  *'"command":"fatal"'*) exit 250 ;;
  *'"content":"killed"'*) exit 137 ;;
  *'"command":"build"'*) echo 'build output' >&2; : > "\${0%/*}/building"; exec /bin/sleep 30 ;;
  *) exit 255 ;;
esac`, { mode: 0o700 });
  vi.stubEnv('PATH', dataDir);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await open({ developmentWorkspace: { host: 'build', user: 'dev', projects: { app: '/app' } } });
  expect((await save(['ssh'], 'ssh')).status).toBe(200);
  const { id } = await runtime.create({ project: 'app', yolo: true });
  expect(await runtime.projectChanges(id, 0, AbortSignal.timeout(5000), { probe: true })).toMatchObject({ noGit: true });
  const result = await run(id, 'bash', { command: 'deploy' }, { failed: true });
  expect(result).toContain('before retrying');
  expect(result).not.toContain('Project command exited');
  expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();
  expect(await run(id, 'bash', { command: 'fatal' }, { failed: true })).toContain('exited with code 255');
  // The file worker was killed, perhaps after it replaced the file. The connection still works.
  expect(await run(id, 'write', { path: 'note', content: 'killed' }, { failed: true })).toContain('The outcome is unknown.');
  expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();

  // A failure in one chat ends the calls of the others.
  const other = await runtime.create({ project: 'app', yolo: true });
  const build = run(other.id, 'bash', { command: 'build' }, { failed: true });
  await vi.waitFor(() => expect(existsSync(join(dataDir, 'building'))).toBe(true), 5000);
  expect(await run(id, 'write', { path: 'note', content: 'saved' }, { failed: true })).toContain('before retrying');
  expect((await runtime.get(id)).workspaceUnavailable).toBe(true);
  expect(await build).toContain('before retrying');
});

localTest('enables local execution through Settings, revokes outstanding approvals and restores the pinned project after restart', async () => {
  await open();
  expect((await app.request(origin + '/api/v1/settings/workspace')).status).toBe(401);
  const fresh = await request('GET', '/settings/workspace');
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toMatchObject({ enabled: [], defaultLocation: null, locations: expect.arrayContaining([
    { id: 'local', account: userInfo().username, host: hostname(), directory: join(await realpath(dataDir), 'projects') }
  ]) });
  const off = await runtime.create({});
  expect(await toolNames(off.id)).not.toContain('bash');

  const saved = await save(['local'], 'local');
  expect(saved.status).toBe(200);
  expect((await save([], null, 0)).status).toBe(409);
  const scratch = await runtime.create({});
  expect(scratch).toMatchObject({ location: 'local', project: 'pilot-scratch' });
  const project = join(dataDir, 'projects', 'Example App');
  await mkdir(project, { mode: 0o600 });
  await expect(runtime.create({ project: 'Example App' })).rejects.toMatchObject({
    status: 400, message: expect.stringMatching(/Permission denied.*Example App/)
  });
  await chmod(project, 0o700);
  const created = await request('POST', '/conversations', { location: 'local', project: 'Example App' });
  expect(created.status).toBe(201);
  const { id } = await created.json() as ConversationSnapshot;
  const changes = '/conversations/' + id + '/changes';
  expect((await app.request(origin + '/api/v1' + changes)).status).toBe(401);
  expect((await request('GET', changes + '?workspaceRevision=1')).status).toBe(409);
  expect(await (await request('GET', changes)).json()).toEqual({ files: [], omitted: false, noGit: true });
  const probe = async () => (await request('GET', changes + '?probe=1')).json();
  expect(await probe()).toEqual({ files: [], omitted: false, noGit: true });
  await start(id, 'bash', { command: 'printf hello > marker.txt' });
  const first = await approval(id);
  expect(first).toMatchObject({ location: 'local', workspaceName: 'This machine · Example App' });
  const file = join(dataDir, 'projects', 'Example App', 'marker.txt');
  expect(existsSync(file)).toBe(false);
  await runtime.approveWorkspace(id, first.taskId, true, first.park);
  expect((await settled(id)).messages.findLast(msg => msg.role === 'tool')).toMatchObject({ failed: false });
  expect(await readFile(file, 'utf8')).toBe('hello');

  const git = (...args: string[]) => execute('git', args, { cwd: project, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  await git('init', '-q');
  expect(await probe()).toEqual({ files: [], omitted: false }); // No HEAD to diff yet.
  for (const view of ['chat', 'reply']) {
    expect(await (await request('GET', changes + '?probe=1&view=' + view)).json()).toEqual({ files: [], omitted: false });
  }
  await writeFile(file, 'context\nhello');
  const hidden = join(project, '.yarn');
  await mkdir(hidden);
  for (let i = 0; i < 81; i++) await writeFile(join(hidden, String(i)), 'old');
  await git('add', 'marker.txt', '.yarn');
  await git('-c', 'user.name=Pilot', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial');
  await rm(hidden, { recursive: true });
  await writeFile(Buffer.concat([Buffer.from(project + '/caf'), Buffer.from([0xe9])]), 'new');
  await writeFile(file, 'staged\n');
  await git('add', 'marker.txt');
  await writeFile(file, 'context\nlatest\nline two\n');
  await writeFile(join(project, 'new\nname'), 'new');
  await writeFile(join(project, '.env'), 'secret');
  await symlink(file, join(project, 'link'));
  await writeFile(join(project, '.gitattributes'), '* filter=bad diff=bad\n');
  for (const key of ['core.fsmonitor', 'filter.bad.clean', 'diff.bad.textconv', 'diff.external']) await git('config', key, 'touch ran; exit 1');
  const index = join(project, '.git/index'), before = await readFile(index);
  expect(await probe()).toEqual({ files: [], omitted: false });
  expect(await (await request('GET', changes)).json()).toEqual({ omitted: true, files: [
    { path: 'marker.txt', plus: 2, minus: 1, binary: false, lines: [[1, 1, ' context'], [2, 0, '-hello'], [0, 0, '\\ No newline at end of file'], [0, 2, '+latest'], [0, 3, '+line two']] },
    { path: 'new\nname', plus: 1, minus: 0, binary: false, lines: [[0, 1, '+new'], [0, 0, '\\ No newline at end of file']] }
  ] });
  expect(existsSync(join(project, 'ran'))).toBe(false);
  expect(await readFile(index)).toEqual(before);
  await writeFile(file, 'hello');

  await start(id, 'write', { path: 'marker.txt', content: 'stale' });
  const pending = await approval(id);
  expect((await save([], null)).status).toBe(200);
  const blocked = await settled(id);
  expect((await request('GET', changes)).status).toBe(409);
  expect(blocked).toMatchObject({ location: 'local', project: 'Example App', workspaceUnavailable: true });
  expect(blocked.messages.some(msg => msg.role === 'tool' && msg.name === 'bash')).toBe(true);
  await expect(runtime.approveWorkspace(id, pending.taskId, true, pending.park)).rejects.toMatchObject({ status: 409 });
  expect((await request('POST', '/conversations', { location: 'local', project: 'Example App' })).status).toBe(409);
  await runtime.close();
  await open();
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null });
  expect((await save(['local'], 'local')).status).toBe(200);
  expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();
  expect(runtime.agent.locations?.find(l => l.id === 'local')?.projects).toEqual(expect.arrayContaining(['pilot-scratch', 'Example App']));
  expect(await run(id, 'read', { path: 'marker.txt' })).toBe('hello');
  expect(await toolNames(off.id)).not.toContain('bash');
  await runtime.close();
  await open();
  expect(await runtime.create({})).toMatchObject({ location: 'local', project: 'pilot-scratch' });
}, 60_000);

localTest('returns the output of a command whose detached process keeps its output open', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const { id } = await runtime.create({ yolo: true });
  const command = `"${process.execPath}" -e 'const child = require("child_process").spawn("sleep", ["60"], { detached: true, stdio: "inherit" }); console.log(child.pid); child.unref()'`;
  const output = await run(id, 'bash', { command, timeout: 10 });
  const pid = Number(output.match(/\d+/)?.[0]);
  onTestFinished(() => { process.kill(pid, 'SIGKILL'); });
  expect(pid).toBeGreaterThan(1);
  expect((await runtime.get(id)).status).toBe('idle');
  expect(await run(id, 'bash', { command: 'kill -KILL $$' }, { failed: true })).toContain('exited with code 137');
}, 60_000);

localTest('refuses an approved write when its file changed or appeared while the request waited, also across a restart', async () => {
  await open();
  await save(['local'], 'local');
  const { id } = await runtime.create({ location: 'local', project: 'app' });
  const project = join(dataDir, 'projects', 'app');
  const draft = join(project, 'draft.txt'), added = join(project, 'new', 'notes.txt');
  const write = (path: string) => start(id, 'write', { path, content: 'from the model' });
  async function approve() {
    const { taskId, park } = await approval(id);
    await runtime.approveWorkspace(id, taskId, true, park);
    return (await settled(id)).messages.findLast(msg => msg.role === 'tool')!;
  }
  const refused = { failed: true, text: expect.stringContaining('changed while the write waited for approval') };

  await writeFile(draft, 'first');
  await write('draft.txt');
  await approval(id);
  await writeFile(draft, 'owner');
  expect(await approve()).toMatchObject(refused);
  expect(await readFile(draft, 'utf8')).toBe('owner');

  await write('new/notes.txt');
  await approval(id);
  await runtime.close();
  await mkdir(join(project, 'new'));
  await writeFile(added, 'owner');
  await open();
  expect(await approve()).toMatchObject(refused);
  expect(await readFile(added, 'utf8')).toBe('owner');

  // Nothing else changed the file, so the approved write runs, also after a restart.
  await write('draft.txt');
  await approval(id);
  await runtime.close();
  await open();
  expect(await approve()).toMatchObject({ failed: false });
  await rm(join(project, 'new'), { recursive: true });
  await write('new/notes.txt');
  expect(await approve()).toMatchObject({ failed: false });
  for (const file of [draft, added]) expect(await readFile(file, 'utf8')).toBe('from the model');

  // A write that can never work fails without a request.
  await symlink(draft, join(project, 'link.txt'));
  await run(id, 'write', { path: 'link.txt', content: 'from the model' }, { failed: true });
}, 60_000);

localTest('persists the YOLO default and applies it only when creating eligible chats', async () => {
  await open();
  const update = (defaultYolo: boolean) => request('PUT', '/settings/workspace', {
    revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local', defaultYolo
  });
  const input = { requestId: randomUUID() };
  async function create(fields: Record<string, unknown>) {
    const response = await request('POST', '/conversations', fields);
    expect(response.status).toBe(201);
    return await response.json() as ConversationSnapshot;
  }

  expect(runtime.workspaceSettings?.defaultYolo).toBe(false);
  expect((await save(['local'], 'local')).status).toBe(200);
  const original = await create(input);
  expect(original.yolo).toBeUndefined();

  const enabled = await update(true);
  expect(enabled.status).toBe(200);
  expect(await enabled.json()).toMatchObject({ defaultYolo: true });
  expect((await save(['local'], 'local')).status).toBe(200);
  await runtime.close();
  await open();
  expect(runtime.workspaceSettings?.defaultYolo).toBe(true);
  expect(runtime.agent.defaultYolo).toBe(true);
  const retried = await create(input);
  expect(retried.id).toBe(original.id);
  expect(retried.yolo).toBeUndefined();
  expect((await create({ location: 'none' })).yolo).toBeUndefined();
  expect((await create({ yolo: false })).yolo).toBeUndefined();
  const inherited = { ...input, requestId: randomUUID() };
  const auto = await create(inherited);
  expect(auto.yolo).toBe(true);

  expect((await update(false)).status).toBe(200);
  expect((await create({})).yolo).toBeUndefined();
  expect(await create(inherited)).toMatchObject({ id: auto.id, yolo: true });
  expect((await request('POST', '/conversations', { ...inherited, yolo: false })).status).toBe(409);
}, 60_000);

localTest('starts new chats of a chosen project without web access, on every device and also when a create is retried', async () => {
  await open();
  await save(['local'], 'local');
  const start = (offline: boolean, project = 'secret') => request('PUT', '/settings/web-access', { location: 'local', project, offline });
  const secret = { location: 'local', project: 'secret' } as const;
  const requestId = randomUUID();
  const first = await runtime.create(secret, requestId);
  expect(first.offline).toBeUndefined();
  expect(await (await start(true)).json()).toMatchObject({ offline: ['local/secret'] });
  await start(true);
  expect((await runtime.create(secret, requestId)).id).toBe(first.id);
  expect((await request('PUT', '/settings/workspace', { revision: 0, enabled: [], defaultLocation: null, offline: [] })).status).toBe(400);
  expect((await save(['local'], 'local')).status).toBe(200);
  await runtime.close();
  await open();
  const inherited = randomUUID();
  const { id } = await runtime.create(secret, inherited);
  expect(await runtime.get(id)).toMatchObject({ offline: true });
  expect((await runtime.create({ ...secret, offline: false })).offline).toBeUndefined();
  expect((await runtime.create({ location: 'local', project: 'other' })).offline).toBeUndefined();
  const moved = await runtime.create({ location: 'none' });
  expect(moved.offline).toBeUndefined();
  expect(await runtime.configure(moved.id, secret)).toMatchObject({ offline: true });
  expect(await (await start(false)).json()).not.toHaveProperty('offline');
  expect(await runtime.create(secret, inherited)).toMatchObject({ id, offline: true });
  // The first message goes to the chat that the user was shown, not to one with other access.
  const message = { ...secret, model: first.model, thinkingLevel: first.thinkingLevel, yolo: false, offline: false, requestId: inherited, firstMessage: { text: 'Hello' } };
  expect((await request('POST', '/conversations', message)).status).toBe(409);
}, 60_000);

localTest('refuses an unreachable SSH location without saving it or redirecting a chat to a replaced local directory', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ location: 'local', project: 'Example', yolo: true });
  const before = runtime.workspaceSettings!.revision;
  await runtime.close();
  const ssh_config = join(dataDir, 'ssh.conf');
  await writeFile(ssh_config, 'Host unreachable\n  ProxyCommand /usr/bin/false\n');
  await open({ developmentWorkspace: { host: 'unreachable', user: 'test', ssh_config, projects_root: '/tmp' } });
  const failed = await save(['local', 'ssh'], 'ssh');
  expect(failed.status).toBeGreaterThanOrEqual(400);
  expect(await failed.json()).toMatchObject({ error: expect.stringMatching(/ssh|connection|directory/i) });
  expect(runtime.workspaceSettings).toMatchObject({ enabled: ['local'], defaultLocation: 'local', revision: before });
  expect((await save([], null)).status).toBe(200);
  await rename(join(dataDir, 'projects', 'Example'), join(dataDir, 'projects', 'Original'));
  expect((await save(['local'], 'local')).status).toBe(200);
  await runtime.create({ location: 'local', project: 'Example' });
  expect(await runtime.get(chat.id)).toMatchObject({ location: 'local', project: 'Example', workspaceUnavailable: true });
}, 60_000);

localTest('keeps the local project bound after failure and stop, and revokes it when the directory changes', async ({ signal }) => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ project: 'Example', yolo: true });
  const project = join(dataDir, 'projects', 'Example');
  await writeFile(join(project, 'marker'), 'local marker');
  await checkCommands(chat, 'local marker');
  const timedOut = await run(chat.id, 'bash', { command: 'exec sleep 30', timeout: 1 }, { failed: true });
  expect(timedOut).toContain('timed out after 1 second.');

  const observer = await runtime.create({ project: 'Example' });
  const updates = runtime.watch(observer.id, signal);
  expect((await updates.next()).value).toMatchObject({ id: observer.id });
  const lostProject = (async () => {
    for await (const state of updates) if (state.workspaceUnavailable) return state;
  })();
  await rename(project, project + '-before');
  await start(chat.id, 'bash', { command: 'echo old' });
  expect(await settled(chat.id)).toMatchObject({ workspaceUnavailable: true });
  expect(await lostProject).toMatchObject({ id: observer.id, workspaceUnavailable: true });
  expect(await runtime.create({ project: 'Example' })).toMatchObject({ project: 'Example' });
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBe(true);

  await rename(join(dataDir, 'projects'), join(dataDir, 'previous-projects'));
  await expect(runtime.create({ project: 'After' })).rejects.toMatchObject({ status: 503 });
  expect(runtime.workspaceSettings!.locations.find(item => item.id === 'local')?.error).toContain('projects directory changed');
  expect((await save(['local'], 'local')).status).toBe(200);
  expect(await runtime.create({ project: 'After' })).toMatchObject({ location: 'local' });
}, 60_000);

localTest('runs local project commands independently of the Pilot service build mode', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const chat = await runtime.create({ yolo: true });
    const output = await run(chat.id, 'bash', {
      command: 'node -p \'process.env.NODE_ENV ?? "unset"\' && NODE_ENV=production node -p process.env.NODE_ENV'
    });
    expect(output).toContain('unset\nproduction');
    expect(process.env.NODE_ENV).toBe('production');
  } finally { vi.unstubAllEnvs(); }
}, 60_000);

localTest('passes only project settings to local foreground and background commands', async () => {
  const shared = { HOME: dataDir, LANG: 'C', XDG_RUNTIME_DIR: dataDir, DOCKER_HOST: 'unix://' + join(dataDir, 'docker.sock') };
  const privateNames = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'PILOT_TELEGRAM_BOT_TOKEN', 'SSH_AUTH_SOCK', 'CUSTOM_CONNECTOR_VALUE'];
  try {
    for (const [name, value] of Object.entries(shared)) vi.stubEnv(name, value);
    for (const name of privateNames) vi.stubEnv(name, 'service-only');
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const chat = await runtime.create({ yolo: true });
    // Only inspect the fixture variables. Running node by name also exercises PATH.
    const keys = JSON.stringify([...Object.keys(shared), ...privateNames]);
    const command = `node -p 'JSON.stringify(process.env, ${keys})'`;
    expect(await run(chat.id, 'bash', { command })).toContain(JSON.stringify(shared));
    const { id } = JSON.parse(await run(chat.id, 'bash_background', { command }));
    const job = await waitForJob(chat.id, id, { state: 'exited', exitCode: 0 });
    expect(JSON.parse(job.outputTail)).toEqual(shared);
    for (const name of privateNames) expect(process.env[name]).toBe('service-only');
  } finally { vi.unstubAllEnvs(); }
}, 60_000);

localTest('disabling local execution terminates a running foreground process', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ yolo: true });
  await start(chat.id, 'bash', { command: 'echo pid=$$; exec sleep 60' });
  const live = await until(chat.id, s => s.liveTools.some(tool => /pid=\d+/.test(tool.output)));
  const pid = Number(live.liveTools.find(tool => /pid=\d+/.test(tool.output))!.output.match(/pid=(\d+)/)![1]);
  expect((await save([], null)).status).toBe(200);
  await settled(chat.id);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })), 5000);
}, 60_000);

localTest('approves and starts a local job, then inspects and stops it from another chat after restart', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const project = 'Background build';
  const first = await runtime.create({ project });
  const marker = join(dataDir, 'projects', project, 'started');
  await start(first.id, 'bash_background', {
    command: 'printf started > started; printf "building\\n"; exec sleep 45', description: 'Build the project', timeout: 45
  });
  const launch = await approval(first.id);
  expect(launch).toMatchObject({ location: 'local', workspaceName: 'This machine · Background build' });
  expect(existsSync(marker)).toBe(false);
  await runtime.approveWorkspace(first.id, launch.taskId, true, launch.park);
  const started = (await settled(first.id)).messages.findLast(msg => msg.role === 'tool');
  expect(started).toMatchObject({ name: 'bash_background', failed: false });
  const { id } = JSON.parse(started!.text) as { id: string };
  await runtime.close();

  await open();
  const second = await runtime.create({ project });
  const listed = JSON.parse(await run(second.id, 'background_jobs', {}));
  expect(listed.jobs).toEqual([expect.objectContaining({ id, description: 'Build the project' })]);
  await waitForJob(second.id, id, { state: 'running', outputTail: 'building\n' });

  const other = await runtime.create({ project: 'Another project' });
  expect(JSON.parse(await run(other.id, 'background_jobs', {}))).toEqual({ jobs: [] });
  expect(await run(other.id, 'background_jobs', { id }, { failed: true })).toContain('No such background job in this project');

  await start(second.id, 'stop_background_job', { id });
  const stop = await approval(second.id);
  await runtime.approveWorkspace(second.id, stop.taskId, true, stop.park);
  const result = (await settled(second.id)).messages.findLast(msg => msg.role === 'tool')!;
  expect(result.failed).toBe(false);
  const reply = JSON.parse(result.text);
  expect(reply).toMatchObject(reply.stopRequested
    ? { id, final: false, verify: 'background_jobs' } : { id, state: 'stopped' });
  await waitForJob(second.id, id, { state: 'stopped', outputTail: 'building\n' });
}, 60_000);

localTest('preserves the exit code and bounded tail of local jobs and enforces their lifetime', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const { id: chat } = await runtime.create({ yolo: true });
  expect(await run(chat, 'background_jobs', { wait: 5 }, { failed: true })).toContain('id');
  const finished = JSON.parse(await run(chat, 'bash_background', {
    command: 'printf "first line\\n%17000s\\nlast line\\n" x; exit 7'
  }));
  const status = await waitForJob(chat, finished.id, { state: 'exited', exitCode: 7 });
  expect(status).toMatchObject({ outcome: 'failed', outputTruncated: true });
  expect(status.outputTail).toContain('last line\n');
  expect(status.outputTail).not.toContain('first line');
  expect(Buffer.byteLength(status.outputTail)).toBe(16 * 1024);

  const stop = JSON.parse(await run(chat, 'stop_background_job', { id: finished.id }));
  expect(stop).toMatchObject({ state: 'exited', exitCode: 7, outcome: 'failed' });
  expect(stop).not.toHaveProperty('outputTail');

  const success = JSON.parse(await run(chat, 'bash_background', { command: 'printf "%16384s" x' }));
  const exact = await waitForJob(chat, success.id, { state: 'exited', exitCode: 0 });
  expect(exact.outcome).toBe('succeeded');
  expect(exact.outputTruncated).toBeUndefined();
  const { jobs } = JSON.parse(await run(chat, 'background_jobs', {}));
  expect(jobs).toMatchObject([{ id: success.id, outcome: 'succeeded' }, { id: finished.id, outcome: 'failed' }]);
  expect(jobs[0]).not.toHaveProperty('outputTail');

  const expired = JSON.parse(await run(chat, 'bash_background', { command: 'exec sleep 30', timeout: 1 }));
  await waitForJob(chat, expired.id, { state: 'timed-out' });
}, 60_000);

// Requires a preloaded node:22-bookworm-slim image. Publish only to a random loopback port.
const dockerTest = it.skipIf(!localSupported || process.env.PILOT_TEST_LOCAL_DOCKER !== '1');
dockerTest(
  'keeps a detached local Docker service alive through disable, restart and access from a new chat', async () => {
    const name = 'pilot-settings-' + randomUUID();
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const first = await runtime.create({ project: 'Service', yolo: true });
    try {
      const script = 'require("node:http").createServer((req,res)=>res.end("' + name + '")).listen(8080,"0.0.0.0")';
      await run(first.id, 'bash', { command: `docker run --rm -d --pull=never --name ${name} -p 127.0.0.1::8080 node:22-bookworm-slim node -e '${script}'` });
      const address = (await execute('docker', ['port', name, '8080/tcp'])).stdout.trim();
      expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
      const probe = async () => expect(await (await fetch('http://' + address, { signal: AbortSignal.timeout(1500) })).text()).toBe(name);
      await vi.waitFor(probe, { interval: 150, timeout: 10_000 });
      expect((await save([], null)).status).toBe(200);
      await runtime.close();
      await open();
      await probe();
      expect((await save(['local'], 'local')).status).toBe(200);
      const second = await runtime.create({ project: 'Service', yolo: true });
      expect(await run(second.id, 'bash', { command: 'curl -fsS --max-time 5 http://' + address })).toContain(name);
    } finally {
      const { stdout } = await execute('docker', ['ps', '-aq', '--filter', 'name=^/' + name + '$']);
      if (stdout.trim()) await execute('docker', ['rm', '-f', name]);
    }
  }, 60_000);

// Provision an empty project root on the SSH test machine. Never open the configured project's files.
const sshConfig = process.env.PILOT_TEST_DEVELOPMENT_CONFIG;
it.skipIf(!localSupported || !sshConfig)('pins chats and workers to identically named projects after changing the default to SSH', async () => {
  const config = (await loadConfig(sshConfig)).developmentWorkspace!;
  const ssh = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', ...(config.ssh_config ? ['-F', config.ssh_config] : []),
    '-l', config.user, '--', config.host];
  const directory = '/tmp/pilot-settings-' + randomUUID();
  await execute('ssh', [...ssh, 'mkdir -m 700 ' + directory]);
  try {
    const workingConfig = config.ssh_config ? 'Include ' + JSON.stringify(config.ssh_config) + '\n' : '';
    const ssh_config = join(dataDir, 'test-ssh.conf');
    await writeFile(ssh_config, workingConfig);
    const developmentWorkspace = { ...config, ssh_config, projects: undefined, projects_root: directory };
    await open({ developmentWorkspace });
    expect((await save(['ssh'], 'ssh')).status).toBe(200);
    const old = await runtime.create({ project: 'Same', yolo: true });
    expect((await save(['local', 'ssh'], 'local')).status).toBe(200);
    const local = await runtime.create({ project: 'Same', yolo: true });
    await run(local.id, 'write', { path: 'marker', content: 'local marker' });
    expect((await save(['local', 'ssh'], 'ssh')).status).toBe(200);
    const remote = await runtime.create({ project: 'Same', yolo: true });
    expect(remote.location).toBe('ssh');
    await run(remote.id, 'write', { path: 'marker', content: 'remote marker' });
    await checkCommands(remote, 'remote marker');
    expect((await run(old.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    const task = promptFor('read', { path: 'marker' });
    await run(local.id, 'delegate', { task });
    const parent = await until(local.id, state => state.delegations?.some(task => task.status === 'completed') === true);
    const worker = await runtime.get(parent.delegations![0].conversationId);
    expect(worker).toMatchObject({ project: 'Same', location: 'local' });
    expect(worker.messages.find(msg => msg.name === 'read' && msg.role === 'tool')?.text.trim()).toBe('local marker');
    expect((await run(remote.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    await writeFile(ssh_config, 'Host *\n  ProxyCommand /usr/bin/false\n' + workingConfig);
    await start(remote.id, 'read', { path: 'marker' });
    const outage = await settled(remote.id);
    expect(outage.messages.findLast(msg => msg.role === 'tool')).toMatchObject({ name: 'read', failed: true });
    expect(outage).toMatchObject({ location: 'ssh', workspaceUnavailable: true });
    expect((await run(local.id, 'read', { path: 'marker' })).trim()).toBe('local marker');
    await writeFile(ssh_config, workingConfig);
    expect((await save(['local', 'ssh'], 'ssh')).status).toBe(200);
    expect((await run(remote.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    expect((await save(['ssh'], 'ssh')).status).toBe(200);
    expect(await runtime.get(local.id)).toMatchObject({ location: 'local', workspaceUnavailable: true });
    expect((await runtime.get(remote.id)).workspaceUnavailable).toBeUndefined();
  } finally {
    await execute('ssh', [...ssh, `rm -f -- ${directory}/Same/marker && rmdir -- ${directory}/Same; rmdir -- ${directory}`]);
  }
}, 120_000);

localTest('switches an existing chat through the API and confines file tools to the selected project', async () => {
  await open();
  const { id } = await runtime.create({ location: 'none' });
  const path = '/conversations/' + id;
  const change = (data: unknown) => request('PATCH', path, data);
  expect((await change({ location: 'local' })).status).toBe(409);
  expect((await save(['local'], 'local')).status).toBe(200);
  expect((await change({ location: 'local', workspaceRevision: -1 })).status).toBe(400);
  const first = await change({ location: 'local', project: 'First', workspaceRevision: 0 });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ location: 'local', project: 'First', workspaceRevision: 1 });
  await start(id, 'write', { path: 'example.txt', content: 'original' });
  const pending = await approval(id);
  expect((await change({ location: 'none' })).status).toBe(409);
  await runtime.approveWorkspace(id, pending.taskId, true, pending.park);
  await settled(id);
  expect((await change({ location: 'none', workspaceRevision: 1 })).status).toBe(200);
  expect((await request('POST', path + '/messages', { text: 'list tools', requestId: randomUUID(), workspaceRevision: 1 })).status).toBe(409);
  expect(await toolNames(id)).not.toContain('read');
  expect((await change({ location: 'local', project: 'Second', workspaceRevision: 2 })).status).toBe(200);
  expect(existsSync(join(dataDir, 'projects', 'Second', 'example.txt'))).toBe(false);
  await run(id, 'read', { path: 'example.txt' }, { failed: true });
  expect(await run(id, 'grep', { pattern: 'original' })).toContain('No matches.');
  expect((await change({ location: 'none' })).status).toBe(200);
  expect((await change({ location: 'local', project: 'First' })).status).toBe(200);
  expect(await run(id, 'read', { path: 'example.txt' })).toBe('original');
  expect(await run(id, 'grep', { pattern: 'orig(inal)?$' })).toBe('example.txt:1:original');
  expect(await run(id, 'grep', { path: 'example.txt', pattern: 'original', glob: '*.md' })).toBe('No matches.');
  expect(await run(id, 'find', { pattern: '*.txt' })).toBe('example.txt');
  expect(runtime.workspaceSettings?.defaultLocation).toBe('local');
}, 60_000);
