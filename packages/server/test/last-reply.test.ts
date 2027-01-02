import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { PilotRuntime } from '@starbayhq/pilot-core';
import type { ProjectChanges } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { workspaceTools } from './fixtures/workspace.ts';

const origin = 'http://localhost', token = 'last-reply-test';
const localTest = it.skipIf(!['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0);
const { open: openWorkspace, run, start, promptFor, approval, settled } = workspaceTools();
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
const undo = async () => (await runtime.undoReply(id, 0, (await reply()).undo!)).message;
const read = (name: string) => readFile(join(project, name), 'utf8').catch(() => undefined);
const shown = ({ files }: ProjectChanges) => files.map(({ path, lines }) => [path, ...lines.map(line => line[2]).filter(text => /^[+-]/.test(text))]);
/** The snapshot at the end of a reply is saved just after the reply. */
const saved = async () => {
  expect(JSON.parse(await readFile(join(dataDir, 'changes', id, 'reply.json'), 'utf8')).after).toBeDefined();
};
const ended = () => vi.waitFor(saved, { timeout: 20_000 });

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

localTest('shows and undoes changes in a linked worktree, but follows no link that its repository doesn’t return', async () => {
  await repository();
  const main = project, copy = join(dataDir, 'projects', 'copy');
  await git('worktree', 'add', '-q', '-b', 'fix', copy);
  await writeFile(join(main, 'two.txt'), 'unfinished work\n');
  await writeFile(join(main, '.git/info/exclude'), 'private\n');
  project = copy;
  ({ id } = await runtime.create({ project: 'copy', yolo: true }));
  const objects = await git('count-objects');
  await run(id, 'bash', { command: 'echo fixed > one.txt; echo new > new.txt; echo x > private' });
  await ended();
  const changed = [['new.txt', '+new'], ['one.txt', '-one', '+fixed']];
  expect(shown(await reply())).toEqual(changed);
  // This view lists tracked files first.
  expect(shown(await runtime.projectChanges(id, 0, AbortSignal.timeout(8000)))).toEqual(changed.toReversed());
  expect(await git('count-objects')).toBe(objects);
  expect(await undo()).toContain('2 files');
  expect([await read('one.txt'), await read('new.txt')]).toEqual(['one\n', undefined]);
  expect(await readFile(join(main, 'two.txt'), 'utf8')).toBe('unfinished work\n');

  const link = await readFile(join(copy, '.git'), 'utf8');
  const forged = join(dataDir, 'projects', 'forged');
  await mkdir(forged);
  await writeFile(join(forged, '.git'), link);
  ({ id } = await runtime.create({ project: 'forged', yolo: true }));
  await expect(runtime.projectChanges(id, 0, AbortSignal.timeout(8000))).rejects.toThrow();
});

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
  await runtime.configure(id, { location: 'none', workspaceRevision: 0 });
  await runtime.configure(id, { location: 'local', project: 'site', workspaceRevision: 1 });
  expect(await runtime.projectChanges(id, 2, AbortSignal.timeout(8000), { view: 'chat' })).toMatchObject({ unavailable: true });
}, 60_000);

localTest('keeps each patch with its file when a directory replaces a file or a patch is too large', async () => {
  await repository();
  await run(id, 'bash', { command: 'rm one.txt; mkdir one.txt; echo "diff --git fake" > one.txt/sub; echo last > two.txt' });
  await ended();
  const changed = [['one.txt', '-one'], ['one.txt/sub', '+diff --git fake'], ['two.txt', '-two', '+last']];
  expect(shown(await reply())).toEqual(changed);

  await git('add', '-A', 'one.txt');
  expect(shown(await runtime.projectChanges(id, 0, AbortSignal.timeout(8000)))).toEqual(changed);
  await run(id, 'bash', { command: 'rm -r one.txt; echo back > one.txt; printf "%0300000d" 1 > big; echo small > two.txt' });
  await ended();
  const partial = await reply();
  expect(partial.omitted).toBe(true);
  expect(shown(partial)).toEqual([['one.txt', '+back'], ['one.txt/sub', '-diff --git fake'], ['two.txt', '-last', '+small']]);

  // Neither a file that grew past the limit nor a staged link is a preview of the staged contents.
  await run(id, 'bash', { command: 'printf "%02100000d" 1 > two.txt; ln -s two.txt link; git add link' });
  await ended();
  expect(await reply()).toEqual({ files: [], omitted: true });
}, 60_000);

localTest('detects edits with the same size and modification time as the staged file', async () => {
  await repository();
  await run(id, 'bash', { command: 'true' });
  await ended();
  const at = 1_700_000_000;
  const one = join(project, 'one.txt');
  await utimes(one, at, at);
  await git('add', 'one.txt');
  await utimes(join(project, '.git/index'), at, at);
  await file('one.txt', 'two\n');
  await utimes(one, at, at);
  expect(shown(await chat())).toEqual([['one.txt', '-one', '+two']]);
});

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
  // Closing as soon as the answer arrives must finish writing the last snapshot before handing the store back.
  await runtime.close();
  await saved();
  await open();
  expect(shown(await reply())).toEqual([['two.txt', '-second', '+third']]);
  const all = [['new.txt', '+new'], ['two.txt', '-two', '+third']];
  expect(shown(await chat())).toEqual(all);
  await file('one.txt', 'one\n');
  expect(shown(await chat())).toEqual([all[0], ['one.txt', '-mine'], all[1]]);
  // Another chat in the same project has a start of its own.
  ({ id } = await runtime.create({ project: 'site', yolo: true }));
  expect(await chat()).toEqual({ files: [], omitted: false, unavailable: true });
  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'one', newText: 'other' }] });
  await ended();
  expect(shown(await chat())).toEqual([['one.txt', '-one', '+other']]);
}, 60_000);

localTest('starts at the first change after approval, follows a running reply and says when a hidden file changed', async () => {
  await repository();
  await runtime.configure(id, { yolo: false });
  await start(id, 'bash', { command: 'echo secret > .env; echo two > one.txt; mkdir ignored; touch ignored/started; until [ -e ignored/go ]; do sleep .05; done; echo three > one.txt' });
  const { taskId, park } = await approval(id);
  expect(existsSync(join(dataDir, 'changes'))).toBe(false);
  await file('two.txt', 'typed while Pilot waited\n');
  await runtime.approveWorkspace(id, taskId, true, park);
  await vi.waitFor(() => expect(existsSync(join(project, 'ignored/started'))).toBe(true), { timeout: 20_000 });
  const running = await reply();
  expect(shown(running)).toEqual([['one.txt', '-one', '+two']]);
  expect(running.omitted).toBe(true);
  await file('ignored/go', '');
  await settled(id);
  await ended();
  const done = await reply();
  expect(shown(done)).toEqual([['one.txt', '-one', '+three']]);
  expect(done.omitted).toBe(true);
}, 60_000);

localTest('runs the tool and says so when it cannot save the project first', async () => {
  await repository();
  for (let i = 0; i < 40; i++) await file(`asset-${i}.txt`, 'x'.repeat(2 ** 21 - 1));
  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'one', newText: 'changed' }] });
  expect(await readFile(join(project, 'one.txt'), 'utf8')).toBe('changed\n');
  expect(await reply()).toEqual({ files: [], omitted: false, unavailable: true });
  await rm(join(project, '.git'), { recursive: true });
  await run(id, 'bash', { command: 'echo two > one.txt' });
  expect(await reply()).toMatchObject({ files: [], noGit: true });
}, 60_000);

localTest('includes a delegated command through completion and keeps late approvals out of newer replies', async () => {
  await repository();
  const delegate = async (command: string) => {
    await run(id, 'delegate', { task: promptFor('bash', { command }) });
    return (await runtime.get(id)).delegations!.at(-1)!.conversationId;
  };
  const first = await delegate('echo started > one.txt; until [ -e ignored ]; do sleep .05; done; echo finished > one.txt');
  await vi.waitFor(async () => expect(await readFile(join(project, 'one.txt'), 'utf8')).toBe('started\n'), { timeout: 20_000 });
  expect(shown(await reply())).toEqual([['one.txt', '-one', '+started']]);
  await file('ignored', '');
  await settled(first);
  await ended();
  expect(shown(await reply())).toEqual([['one.txt', '-one', '+finished']]);

  await runtime.configure(id, { yolo: false });
  const second = await delegate('echo late > one.txt');
  const delayed = await approval(second);
  await start(id, 'bash', { command: 'echo new > two.txt' });
  const current = await approval(id);
  await runtime.approveWorkspace(id, current.taskId, true, current.park);
  await settled(id);
  await ended();
  await runtime.approveWorkspace(second, delayed.taskId, true, delayed.park);
  await settled(second);
  expect(shown(await reply())).toEqual([['two.txt', '-two', '+new']]);
  expect(shown(await chat())).toEqual([['one.txt', '-one', '+late'], ['two.txt', '-two', '+new']]);
}, 60_000);

localTest('undoes what the last reply did to files, and nothing else', async () => {
  await repository();
  await file('one.txt', 'one\nmine\n');
  await file('draft.txt', 'untracked\n');
  await file('run.sh', 'echo\n');
  await chmod(join(project, 'run.sh'), 0o750);
  await file('later.txt', 'start\n');
  await file('two.txt', 'staged\n');
  await git('add', 'two.txt');
  const state = async () => [await git('--no-optional-locks', 'status', '--porcelain'), await git('count-objects'), await readFile(join(project, '.git/index'), 'hex')];
  const before = await state();
  await run(id, 'bash', { command: `sed -i.bak s/mine/yours/ one.txt; rm one.txt.bak two.txt; echo more >> draft.txt; chmod 640 run.sh
    echo reply > later.txt; mkdir -p 'new folder/deep'; echo new > 'new folder/deep/a file.txt'; echo x > ignored` });
  await ended();
  await file('later.txt', 'edited after the reply\n');
  expect(await undo()).toBe('Undid the last reply’s changes to 5 files. Left 1 file alone, because it changed later or Pilot can’t restore it exactly: later.txt.');
  expect(await Promise.all(['one.txt', 'two.txt', 'draft.txt', 'later.txt', 'ignored'].map(read)))
    .toEqual(['one\nmine\n', 'staged\n', 'untracked\n', 'edited after the reply\n', 'x\n']);
  expect((await stat(join(project, 'run.sh'))).mode & 0o777).toBe(0o750);
  expect(existsSync(join(project, 'new folder'))).toBe(false);
  expect(await state()).toEqual(before);
  expect((await readdir(project)).filter(name => name.startsWith('.pilot'))).toEqual([]);
  expect((await runtime.get(id)).messages.at(-1)).toMatchObject({ role: 'system', workspaceChange: true, text: expect.stringContaining('Undid') });

  // Only the file left alone is still there to undo, and once more leaves later work alone.
  expect(shown(await reply())).toEqual([['later.txt', '-start', '+reply']]);
  await file('one.txt', 'typed after the undo\n');
  expect(await undo()).toMatch(/^No files were undone\. Left 1 file alone/);
  expect(await read('one.txt')).toBe('typed after the undo\n');
  // The reply's own version can go back, also after a commit and a restart.
  await file('later.txt', 'reply\n');
  await git('add', '-A');
  await git('commit', '-qm', 'later');
  await runtime.close();
  await open();
  expect(await undo()).toBe('Undid the last reply’s changes to 1 file.');
  expect(await read('later.txt')).toBe('start\n');
  expect(await reply()).toEqual({ files: [], omitted: false });
  // The next reply starts from here, and the whole chat shows only what is different from its start.
  expect(shown(await chat())).toEqual([['one.txt', '-one', '-mine', '+typed after the undo']]);
}, 60_000);

localTest('finishes an undo that stopped halfway and refuses one that is out of date', async () => {
  await repository();
  await run(id, 'bash', { command: 'echo changed > one.txt; rm two.txt; echo new > new.txt' });
  await ended();
  const path = join(dataDir, 'changes', id, 'reply.json');
  const saved = await readFile(path, 'utf8'), seen = (await reply()).undo!;
  await file('one.txt', 'one\n');
  await rm(join(project, 'new.txt'));
  expect(await undo()).toBe('Undid the last reply’s changes to 3 files.');
  expect(await read('two.txt')).toBe('two\n');
  await writeFile(path, saved);
  expect(await undo()).toBe('Undid the last reply’s changes to 3 files.');

  await expect(runtime.undoReply(id, 0, seen)).rejects.toMatchObject({ status: 409 });
  await expect(runtime.undoReply(id, 1, seen)).rejects.toMatchObject({ status: 409 });
  await run(id, 'bash', { command: 'echo again > one.txt' });
  await ended();
  await expect(runtime.undoReply(id, 0, seen)).rejects.toThrow('out of date');
  // An undone reply that goes on, here through a file tool, compares with the same start.
  await runtime.configure(id, { yolo: false });
  await start(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'again', newText: 'third' }] });
  const waiting = await approval(id), { undo: none } = await reply();
  expect(none).toBeUndefined();
  await expect(runtime.undoReply(id, 0, seen)).rejects.toThrow('Finish or stop the current reply');
  await runtime.approveWorkspace(id, waiting.taskId, false, waiting.park);
  await settled(id);
  await runtime.configure(id, { archived: true });
  await expect(runtime.undoReply(id, 0, seen)).rejects.toThrow('Restore this chat');
  expect(await read('one.txt')).toBe('again\n');
}, 60_000);

localTest('keeps line endings, and leaves alone what it cannot bring back exactly', async () => {
  await repository();
  await file('.gitattributes', '* text=auto\n*.big filter=lfs\n*.utf16 text working-tree-encoding=UTF-16LE\n');
  await file('.git/info/attributes', '*.key filter=git-crypt\n');
  const wide = Buffer.from('wide\n', 'utf16le');
  for (const name of ['edited.txt', 'deleted.txt', 'mixed.txt']) await file(name, 'a\r\nb\r\n');
  await file('asset.big', 'pointer\n');
  await file('secret.key', 'encrypted\n');
  await writeFile(join(project, 'wide.utf16'), wide);
  await git('add', '.');
  await git('commit', '-qm', 'attributes');
  await run(id, 'bash', { command: `printf 'a\\r\\nB\\r\\n' > edited.txt; printf 'a\\r\\nB\\n' > mixed.txt; rm deleted.txt
    echo real > asset.big; echo plain > secret.key; echo added > added.big; printf 'X\\0\\n\\0' > wide.utf16` });
  await ended();
  const message = await undo();
  expect(message).toContain('changes to 4 files. Left 3 files alone');
  expect(message).toMatch(/: asset\.big, mixed\.txt and secret\.key\.$/);
  expect(await read('edited.txt')).toBe('a\r\nb\r\n');
  // Git keeps only LF for this file, so this is also what Git itself would write.
  expect(await read('deleted.txt')).toBe('a\nb\n');
  expect(await readFile(join(project, 'wide.utf16'))).toEqual(wide);
  expect(await Promise.all(['mixed.txt', 'asset.big', 'secret.key', 'added.big'].map(read))).toEqual(['a\r\nB\n', 'real\n', 'plain\n', undefined]);
  // Without attributes a snapshot holds the exact bytes, so endings the reply changed go back as well.
  await git('rm', '-q', '.gitattributes');
  await git('commit', '-qm', 'no attributes');
  await file('windows.txt', 'a\r\n');
  await file('unix.txt', 'a\n');
  await run(id, 'bash', { command: `printf 'b\\n' > windows.txt; printf 'b\\r\\n' > unix.txt` });
  await ended();
  await undo();
  expect([await read('windows.txt'), await read('unix.txt')]).toEqual(['a\r\n', 'a\n']);
}, 60_000);

localTest('undoes swapped files and folders, but never follows a link or touches skipped files', async () => {
  await repository();
  const odd = 'odd “name”\n\\\t.txt';
  await mkdir(join(project, 'folder'));
  await file('folder/inner.txt', 'inner\n');
  await file('folder/linked.txt', 'inside\n');
  await file('.env', 'KEY=1\n');
  await file(odd, 'odd\n');
  await run(id, 'bash', { command: `rm one.txt; mkdir one.txt; echo sub > one.txt/sub; rm folder/inner.txt; echo new > folder/linked.txt
    echo KEY=2 > .env; for f in odd*; do echo changed > "$f"; done; ln -s one.txt link; rm two.txt; printf '%02100000d' 1 > large` });
  await ended();
  // A folder that leads elsewhere by now takes no file.
  const outside = join(dataDir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'linked.txt'), 'new\n');
  await rm(join(project, 'folder'), { recursive: true });
  await symlink(outside, join(project, 'folder'));
  await mkdir(join(project, 'two.txt'));
  await file('two.txt/kept', 'mine\n');
  const message = await undo();
  expect(message).toContain('changes to 3 files. Left 3 files alone');
  expect(message).toContain('folder/inner.txt, folder/linked.txt and two.txt. Pilot skipped hidden files');
  expect(await Promise.all(['one.txt', odd, 'two.txt/kept', '.env'].map(read))).toEqual(['one\n', 'odd\n', 'mine\n', 'KEY=2\n']);
  expect([await readdir(outside), await readFile(join(outside, 'linked.txt'), 'utf8')]).toEqual([['linked.txt'], 'new\n']);
  expect(['link', 'large'].map(name => existsSync(join(project, name)))).toEqual([true, true]);
}, 60_000);

localTest('changes nothing when it cannot prepare every file, and waits for delegated work', async () => {
  await repository();
  await run(id, 'bash', { command: 'echo changed > one.txt; rm two.txt' });
  await ended();
  const { undo: seen } = await reply();
  await chmod(project, 0o500);
  await expect(runtime.undoReply(id, 0, seen!)).rejects.toThrow('no file has changed');
  await chmod(project, 0o700);
  // Git dropped the only copy of a file.
  const object = (await git('rev-parse', 'HEAD:two.txt')).trim();
  const path = join(project, '.git/objects', object.slice(0, 2), object.slice(2)), bytes = await readFile(path);
  await rm(path);
  const message = await undo().catch((error: Error) => error.message);
  expect(message).toContain('no file has changed');
  expect([await read('one.txt'), await read('two.txt')]).toEqual(['changed\n', undefined]);
  expect((await runtime.get(id)).messages.some(item => item.workspaceChange)).toBe(false);
  await writeFile(path, bytes);

  await runtime.configure(id, { yolo: false });
  await run(id, 'delegate', { task: promptFor('bash', { command: 'echo late > one.txt' }) });
  const child = (await runtime.get(id)).delegations!.at(-1)!.conversationId;
  const late = await approval(child);
  await expect(runtime.undoReply(id, 0, seen!)).rejects.toThrow('all delegated tasks');
  await expect(runtime.undoReply(child, 0, seen!)).rejects.toMatchObject({ status: 409 });
  await runtime.approveWorkspace(child, late.taskId, true, late.park);
  await settled(child);
  await ended();
  await undo();
  expect(await read('one.txt')).toBe('changed\n');
}, 60_000);

localTest('offers the view through the API of a signed-in browser', async () => {
  await repository();
  await run(id, 'edit', { path: 'one.txt', edits: [{ oldText: 'one', newText: 'changed' }] });
  const app = createApp({ runtime, dataDir, token, origin });
  const request = (path: string, init: RequestInit = {}) => app.request(origin + '/api/v1' + path,
    { ...init, headers: { Origin: origin, 'Content-Type': 'application/json', ...init.headers } });
  const path = `/conversations/${id}/changes?view=chat`;
  expect((await request(path)).status).toBe(401);
  const login = await request('/session', { method: 'POST', body: JSON.stringify({ token }) });
  const headers = { Cookie: login.headers.get('set-cookie')!.split(';')[0], 'Accept-Encoding': 'gzip' };
  const response = await request(path, { headers });
  expect(response.headers.has('Content-Encoding')).toBe(false);
  expect(shown(await response.json())).toEqual([['one.txt', '-one', '+changed']]);
  const change = (body: object, cookie = headers.Cookie) =>
    request(`/conversations/${id}/changes/undo`, { method: 'POST', headers: { Cookie: cookie }, body: JSON.stringify(body) });
  const { undo: seen } = await reply();
  expect((await change({ undo: seen }, '')).status).toBe(401);
  for (const invalid of [{}, { undo: '' }, { undo: seen, path: 'one.txt' }]) expect((await change(invalid)).status).toBe(400);
  expect((await change({ undo: 'old' })).status).toBe(409);
  expect((await change({ undo: seen, workspaceRevision: 1 })).status).toBe(409);
  const undone = await change({ undo: seen, workspaceRevision: 0 });
  expect([undone.status, await undone.json()]).toEqual([200, { message: 'Undid the last reply’s changes to 1 file.' }]);
  expect(await read('one.txt')).toBe('one\n');
  const large = 'changed '.repeat(200);
  await file('one.txt', large + '\n');
  const zipped = await request(path, { headers });
  expect(zipped.headers.get('Content-Encoding')).toBe('gzip');
  expect(shown(JSON.parse(gunzipSync(await zipped.bytes()).toString()))).toEqual([['one.txt', '-one', '+' + large]]);
}, 60_000);
