import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PilotRuntime } from '@starbayhq/pilot-core';
import type { ProjectChanges } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { workspaceTools } from './fixtures/workspace.ts';

const origin = 'http://localhost', token = 'last-reply-test';
const localTest = it.skipIf(!['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0);
const { open: openWorkspace, run, start, approval, settled } = workspaceTools();
let dataDir: string, project: string, runtime: PilotRuntime, id: string;

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'pilot-last-reply-')); });
afterEach(async () => {
  try { await runtime?.close(); }
  finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); }
});

const git = async (...args: string[]) => (await promisify(execFile)('git', ['-c', 'user.name=Pilot', '-c', 'user.email=test@example.org', ...args], {
  cwd: project, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout;
const file = (name: string, text: string) => writeFile(join(project, name), text);
const reply = () => runtime.projectChanges(id, 0, AbortSignal.timeout(8000), { view: 'reply' });
const chat = () => runtime.projectChanges(id, 0, AbortSignal.timeout(8000), { view: 'chat' });
const shown = ({ files }: ProjectChanges) => files.map(({ path, lines }) => [path, ...lines.map(line => line[2]).filter(text => /^[+-]/.test(text))]);
/** The snapshot at the end of a reply is saved just after the reply. */
const ended = () => vi.waitFor(async () => {
  expect(JSON.parse(await readFile(join(dataDir, 'changes', id, 'reply.json'), 'utf8')).after).toBeDefined();
}, { timeout: 5000 });

async function open() {
  runtime = await openWorkspace(dataDir);
  if (!runtime.workspaceSettings!.enabled.length) {
    await runtime.setWorkspaceSettings({ revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local' });
  }
}
async function repository() {
  await open();
  ({ id } = await runtime.create({ project: 'site', yolo: true }));
  project = join(dataDir, 'projects', 'site');
  await git('init', '-q');
  await file('.gitignore', 'ignored\n');
  await file('one.txt', 'one\n');
  await file('two.txt', 'two\n');
  await git('add', '.');
  await git('commit', '-qm', 'initial');
}

localTest('shows only what the last reply changed, also by a command, and leaves the repository alone', async () => {
  await repository();
  for (const view of [reply, chat]) expect(await view()).toEqual({ files: [], omitted: false, unavailable: true });
  await file('one.txt', 'one\nmine\n');
  await file('draft.txt', 'untracked\n');
  await file('two.txt', 'staged\n');
  await git('add', 'two.txt');
  const state = async () => [await git('status', '--porcelain'), await git('count-objects'), await readFile(join(project, '.git/index'), 'hex')];
  const before = await state();

  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'mine', newText: 'yours' }] });
  await ended();
  expect(shown(await reply())).toEqual([['one.txt', '-mine', '+yours']]);
  expect((await state()).slice(1)).toEqual(before.slice(1));

  await run(id, 'bash', { command: 'echo more >> draft.txt; echo new > new.txt; rm two.txt; echo x > ignored' });
  await ended();
  const second = [['draft.txt', '+more'], ['new.txt', '+new'], ['two.txt', '-staged']];
  expect(shown(await reply())).toEqual(second);
  // Later work by the user, a commit and a restart leave the reply as it was.
  await file('new.txt', 'edited later\n');
  await git('add', '-A');
  await git('commit', '-qm', 'later');
  await runtime.close();
  await open();
  expect(shown(await reply())).toEqual(second);
  expect((await runtime.projectChanges(id, 0, AbortSignal.timeout(8000))).files).toEqual([]);

  // A reply that changes nothing leaves nothing to show.
  await run(id, 'read', { path: 'one.txt' });
  expect(await reply()).toEqual({ files: [], omitted: false });
  expect(await readdir(join(dataDir, 'changes'))).toEqual([id, id + '.first']);
}, 20_000);

localTest('shows what changed since the chat first changed a file, across replies, commits and a restart', async () => {
  await repository();
  await file('one.txt', 'one\nmine\n');
  await run(id, 'edit', { path: 'two.txt', edits: [{ oldText: 'two', newText: 'second' }] });
  await ended();
  // Edits from before the first change were there already.
  expect(shown(await chat())).toEqual([['two.txt', '-two', '+second']]);
  await git('commit', '-qam', 'later');
  await run(id, 'bash', { command: 'echo new > new.txt' });
  await ended();
  await run(id, 'edit', { path: 'two.txt', edits: [{ oldText: 'second', newText: 'third' }] });
  await ended();
  expect(shown(await reply())).toEqual([['two.txt', '-second', '+third']]);
  const all = [['new.txt', '+new'], ['two.txt', '-two', '+third']];
  expect(shown(await chat())).toEqual(all);
  await runtime.close();
  await open();
  await file('one.txt', 'one\n');
  expect(shown(await chat())).toEqual([all[0], ['one.txt', '-mine'], all[1]]);
  // Another chat in the same project has a start of its own.
  ({ id } = await runtime.create({ project: 'site', yolo: true }));
  expect(await chat()).toEqual({ files: [], omitted: false, unavailable: true });
  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'one', newText: 'other' }] });
  await ended();
  expect(shown(await chat())).toEqual([['one.txt', '-one', '+other']]);
}, 20_000);

localTest('starts at the first change after approval, follows a running reply and says when a hidden file changed', async () => {
  await repository();
  await runtime.configure(id, { yolo: false });
  await start(id, 'bash', { command: 'echo secret > .env; echo two > one.txt; mkdir ignored; touch ignored/started; until [ -e ignored/go ]; do sleep .05; done; echo three > one.txt' });
  const { taskId, park } = await approval(id);
  expect(existsSync(join(dataDir, 'changes'))).toBe(false);
  await file('two.txt', 'typed while Pilot waited\n');
  await runtime.approveWorkspace(id, taskId, true, park);
  await vi.waitFor(() => expect(existsSync(join(project, 'ignored/started'))).toBe(true), { timeout: 5000 });
  const running = await reply();
  expect(shown(running)).toEqual([['one.txt', '-one', '+two']]);
  expect(running.omitted).toBe(true);
  await file('ignored/go', '');
  await settled(id);
  await ended();
  const done = await reply();
  expect(shown(done)).toEqual([['one.txt', '-one', '+three']]);
  expect(done.omitted).toBe(true);
}, 20_000);

localTest('runs the tool and says so when it cannot save the project first', async () => {
  await repository();
  for (let i = 0; i < 40; i++) await file(`asset-${i}.txt`, 'x'.repeat(2 ** 21 - 1));
  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'one', newText: 'changed' }] });
  expect(await readFile(join(project, 'one.txt'), 'utf8')).toBe('changed\n');
  expect(await reply()).toEqual({ files: [], omitted: false, unavailable: true });
  await rm(join(project, '.git'), { recursive: true });
  await run(id, 'bash', { command: 'echo two > one.txt' });
  expect(await reply()).toMatchObject({ files: [], noGit: true });
}, 20_000);

localTest('offers the view through the API of a signed-in browser', async () => {
  await repository();
  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'one', newText: 'changed' }] });
  const app = createApp({ runtime, dataDir, token, origin });
  const request = (path: string, init: RequestInit = {}) => app.request(origin + '/api/v1' + path,
    { ...init, headers: { Origin: origin, 'Content-Type': 'application/json', ...init.headers } });
  const path = `/conversations/${id}/changes?view=chat`;
  expect((await request(path)).status).toBe(401);
  const login = await request('/session', { method: 'POST', body: JSON.stringify({ token }) });
  const response = await request(path, { headers: { Cookie: login.headers.get('set-cookie')!.split(';')[0] } });
  expect(shown(await response.json())).toEqual([['one.txt', '-one', '+changed']]);
}, 20_000);
