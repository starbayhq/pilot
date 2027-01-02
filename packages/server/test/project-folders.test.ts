import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FolderListing, WorkspaceSettings } from '@starbayhq/pilot-core/contracts';
import type { PilotRuntime } from '@starbayhq/pilot-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createLocalTools } from '../src/development-workspace.ts';
import { workspaceTools } from './fixtures/workspace.ts';

const origin = 'http://localhost', token = 'project-folders-test';
const localTest = it.skipIf(!['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0);
const { open: openWorkspace, run, start, approval, settled } = workspaceTools();
let root: string, home: string, dataDir: string, site: string, runtime: PilotRuntime, app: ReturnType<typeof createApp>, cookie: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-folders-')));
  home = join(root, 'home');
  dataDir = join(home, 'pilot', 'data');
  site = join(home, 'Code', 'my.site');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(join(site, '.git'), { recursive: true });
  await mkdir(join(site, 'src'));
  await writeFile(join(site, 'src', 'index.txt'), 'original');
  vi.stubEnv('HOME', home);
});
afterEach(async () => {
  try { await runtime?.close(); }
  finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

function request(method: string, path: string, data?: unknown) {
  return app.request(origin + '/api/v1' + path, { method, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
}
localTest('keeps a folder removed while another chat was opening it', async () => {
  const tools = await createLocalTools(join(dataDir, 'projects'), dataDir, {}, { site });
  const opening = tools.openProject('site');
  tools.removeProject('site');
  await expect(opening).rejects.toMatchObject({ status: 409 });
  expect(tools.projects.some(project => project.id === 'site')).toBe(false);
});

async function open(enable = true) {
  runtime = await openWorkspace(dataDir);
  app = createApp({ runtime, dataDir, token, origin });
  cookie = '';
  cookie = (await request('POST', '/session', { token })).headers.get('set-cookie')!.split(';')[0];
  if (enable) await runtime.setWorkspaceSettings({ revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local' });
}
const add = (path: string) => request('POST', '/settings/workspace/folders', { path });
async function refused(path: string) {
  const response = await add(path);
  expect(response.status, path).toBe(400);
  return (await response.json() as { error: string }).error;
}
async function browse(path?: string) {
  const response = await request('GET', '/settings/workspace/browse' + (path ? '?path=' + encodeURIComponent(path) : ''));
  return { status: response.status, body: await response.json() as FolderListing & { error?: string } };
}

localTest('works on an existing checkout in place and keeps its chats through a restart, a move and a removal', async () => {
  await open(false);
  expect((await app.request(origin + '/api/v1/settings/workspace/browse')).status).toBe(401);
  expect((await add(site)).status).toBe(409);
  await runtime.setWorkspaceSettings({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
  const added = await add('~/Code/my.site/src');
  expect(added.status).toBe(201);
  expect(await added.json()).toEqual({ name: 'my-site', directory: site });
  expect(runtime.agent.locations).toMatchObject([{ id: 'local', projects: ['my-site'], folders: [{ name: 'my-site', directory: site }] }]);

  const chat = await runtime.create({ project: 'my-site' });
  expect(await run(chat.id, 'read', { path: 'src/index.txt' })).toBe('original');
  await start(chat.id, 'write', { path: 'src/index.txt', content: 'edited' });
  const pending = await approval(chat.id);
  expect(await readFile(join(site, 'src', 'index.txt'), 'utf8')).toBe('original');
  await runtime.approveWorkspace(chat.id, pending.taskId, true, pending.park);
  await settled(chat.id);
  expect(await readFile(join(site, 'src', 'index.txt'), 'utf8')).toBe('edited');
  const yolo = await runtime.create({ project: 'my-site', yolo: true });
  expect(await run(yolo.id, 'bash', { command: 'pwd' })).toContain(site);

  // A folder that shares the name gets its own, and a link leads back to the first.
  const other = join(home, 'Work', 'my.site');
  await mkdir(other, { recursive: true });
  expect(await (await add(other)).json()).toEqual({ name: 'my-site-2', directory: other });
  await symlink(site, join(home, 'link'));
  expect(await (await add(join(home, 'link'))).json()).toEqual({ name: 'my-site', directory: site });

  // Saving other settings keeps the folders. A missing one must not take the other down.
  await runtime.setAssistantName('Ada');
  await runtime.close();
  await rename(site, site + '-moved');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await open();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('my-site unavailable'));
  warn.mockRestore();
  expect(runtime.workspaceSettings!.folders).toEqual([
    { name: 'my-site', directory: site, unavailable: true }, { name: 'my-site-2', directory: other }
  ]);
  expect(await runtime.create({ project: 'my-site-2' })).toMatchObject({ project: 'my-site-2' });
  await expect(runtime.create({ project: 'my-site' })).rejects.toMatchObject({ status: 503 });
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBe(true);
  await rename(site + '-moved', site);
  await runtime.create({ project: 'my-site' });
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBeUndefined();

  const removed = await request('DELETE', '/settings/workspace/folders/my-site');
  expect((await removed.json() as WorkspaceSettings).folders).toEqual([{ name: 'my-site-2', directory: other }]);
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBe(true);
  // The next chat must not start in an empty project that happens to have the same name.
  await expect(runtime.create({ project: 'my-site' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Open folder') });
  await runtime.close();
  await open();
  await expect(runtime.create({ project: 'my-site' })).rejects.toMatchObject({ status: 409 });
  expect(existsSync(join(dataDir, 'projects', 'my-site'))).toBe(false);
  expect(await readFile(join(site, 'src', 'index.txt'), 'utf8')).toBe('edited');
  expect(await (await add(site)).json()).toMatchObject({ name: 'my-site' });
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBeUndefined();
}, 60_000);

localTest('uses files outside the project after approval or in YOLO mode, but never Pilot’s own data', async () => {
  const other = join(home, 'discourse'), notes = join(other, 'lib', 'notes.txt');
  await mkdir(join(other, '.git'), { recursive: true });
  await mkdir(join(other, 'lib'));
  await writeFile(notes, 'needle one');
  await writeFile(join(other, 'lib', 'skipped.log'), 'needle');
  await writeFile(join(other, '.gitignore'), '*.log\n');
  // A home folder that ignores everything, as some dotfile repositories do, has no say in another repository.
  await writeFile(join(home, '.gitignore'), '*\n');
  await mkdir(join(home, '.git'));
  await symlink(other, join(home, 'link'));
  await symlink(notes, join(home, 'link.txt'));
  await open();
  await add(site);

  const asking = await runtime.create({ project: 'my-site', yolo: false });
  await start(asking.id, 'read', { path: notes });
  const pending = await approval(asking.id);
  expect(pending.outsideProject).toBe(true);
  await runtime.approveWorkspace(asking.id, pending.taskId, true, pending.park);
  expect((await settled(asking.id)).messages.findLast(message => message.role === 'tool')).toMatchObject({ failed: false, text: 'needle one' });

  const { id } = await runtime.create({ project: 'my-site', yolo: true });
  expect(await run(id, 'read', { path: '../../discourse/lib/notes.txt' })).toBe('needle one');
  await run(id, 'edit', { path: notes, edits: [{ oldText: 'one', newText: 'two' }] });
  await run(id, 'write', { path: join(other, 'new', 'file.txt'), content: 'needle three' });
  expect(await readFile(notes, 'utf8')).toBe('needle two');
  expect((await run(id, 'grep', { pattern: 'needle', path: other })).trim().split('\n'))
    .toEqual([`${notes}:1:needle two`, `${join(other, 'new', 'file.txt')}:1:needle three`]);
  expect((await run(id, 'find', { pattern: '*.txt', path: join(other, 'lib') })).trim()).toBe(notes);
  expect((await run(id, 'grep', { pattern: 'two', path: notes })).trim()).toBe(`${notes}:1:needle two`);
  expect((await run(id, 'ls', { path: other })).trim().split('\n')).toEqual(['.gitignore', 'lib/', 'new/']);

  expect(await run(id, 'bash', { command: 'pwd; cat lib/notes.txt', working_dir: other })).toContain(other + '\nneedle two');
  await run(id, 'bash_background', { command: 'pwd > job.log', working_dir: other });
  await vi.waitFor(async () => expect(await readFile(join(other, 'job.log'), 'utf8')).toBe(other + '\n'), 10_000);
  // The folder that the command ran in must not pass for the project.
  expect(await run(id, 'bash', { command: 'pwd' })).toContain(site);

  const failed = { failed: true };
  expect(await run(id, 'read', { path: '~/discourse/lib/notes.txt' }, failed)).toContain('instead of ~: ' + notes);
  expect(await run(id, 'ls', { path: '~/discourse' }, failed)).toContain('instead of ~: ' + other);
  expect(await run(id, 'read', { path: join(home, 'link', 'lib', 'notes.txt') }, failed)).toContain('Use the real path instead: ' + notes);
  expect(await run(id, 'read', { path: join(home, 'link.txt') }, failed)).toContain('Use the real path instead: ' + notes);
  expect(await run(id, 'ls', { path: join(home, 'link', 'lib') }, failed)).toContain('Use the real path instead: ' + join(other, 'lib'));
  expect(await run(id, 'read', { path: join(other, '.git', 'config') }, failed)).toContain('outside .git');

  const secret = join(dataDir, 'secret.txt');
  await writeFile(secret, 'needle secret');
  for (const [name, args] of [['read', { path: secret }], ['write', { path: secret, content: 'changed' }],
    ['ls', { path: dataDir }], ['grep', { path: secret, pattern: 'needle' }]] as const) {
    expect(await run(id, name, args, failed), name).toContain('Pilot’s own data');
  }
  // A search from above walks past the folder.
  await writeFile(join(home, 'pilot', 'readme.txt'), 'needle');
  await mkdir(join(home, 'pilot', '.git'));
  expect((await run(id, 'grep', { pattern: 'needle', path: join(home, 'pilot') })).trim()).toBe(join(home, 'pilot', 'readme.txt') + ':1:needle');
  expect(await readFile(secret, 'utf8')).toBe('needle secret');
}, 120_000);

localTest('refuses folders that would expose Pilot’s data or the whole home folder', async () => {
  await open();
  expect(await refused(join(dataDir, 'projects'))).toContain('outside Pilot’s data');
  await mkdir(join(home, 'pilot', '.git'));
  await mkdir(join(home, 'pilot', 'packages'));
  // A subfolder would open the checkout around it, which holds the data directory.
  for (const path of [join(home, 'pilot'), join(home, 'pilot', 'packages')]) expect(await refused(path)).toContain('Pilot’s own data');
  await symlink(join(home, 'pilot'), join(home, 'Code', 'alias'));
  expect(await refused('~/Code/alias')).toContain('Pilot’s own data');
  for (const path of ['~', root, '/']) expect(await refused(path)).toContain('home folder');
  for (const path of ['Code', '$HOME/Code', '~other']) expect(await refused(path)).toContain('full path');
  expect(await refused('~/missing')).toContain('doesn’t exist');
  expect(await refused(join(site, 'src', 'index.txt'))).toContain('isn’t a folder');
  expect(runtime.workspaceSettings!.folders).toEqual([]);
});

localTest('names projects safely and never widens a choice to dotfiles or another worktree', async () => {
  await open();
  await mkdir(join(home, '.git'));
  const names = [['plain', 'plain'], ['Café déjà', 'Cafe deja'], ['.hidden', 'hidden'], ['日本', 'project'], ['pilot-scratch', 'pilot-scratch-2'], ['taken', 'taken-2']];
  await mkdir(join(dataDir, 'projects', 'taken'));
  for (const [folder, name] of names) {
    const path = join(home, 'Notes', folder);
    await mkdir(path, { recursive: true });
    const created = await (await add(path)).json() as { name: string; directory: string };
    expect(created.name).toBe(name);
    expect(await realpath(created.directory)).toBe(await realpath(path));
  }
  const worktree = join(home, 'worktrees', 'fix');
  await mkdir(join(worktree, 'src'), { recursive: true });
  await writeFile(join(worktree, '.git'), 'gitdir: ' + join(site, '.git', 'worktrees', 'fix'));
  expect(await (await add(join(worktree, 'src'))).json()).toEqual({ name: 'fix', directory: worktree });
}, 30_000);

localTest('lists only folders inside the home folder and opened projects', async () => {
  await open();
  const outside = join(root, 'elsewhere');
  await mkdir(join(outside, 'inner'), { recursive: true });
  await mkdir(join(home, 'Code', 'archive'));
  await mkdir(join(home, 'Code', '.cache'));
  await writeFile(join(home, 'Code', 'notes.txt'), '');
  await symlink(site, join(home, 'Code', 'site-link'));
  await symlink(outside, join(home, 'Code', 'way-out'));
  await add(site);
  const start = await browse();
  expect(start.body).toMatchObject({ path: home, home, folders: [{ name: 'Code' }, { name: 'pilot' }] });
  expect(start.body.parent).toBeUndefined();
  expect((await browse('~/Code')).body).toEqual({ path: join(home, 'Code'), home, parent: home, folders: [
    { name: 'my.site', path: site, git: true, opened: true },
    { name: 'site-link', path: join(home, 'Code', 'site-link'), git: true, opened: true },
    { name: 'archive', path: join(home, 'Code', 'archive') },
    { name: 'way-out', path: join(home, 'Code', 'way-out') }
  ] });
  for (const path of [outside, '~/Code/way-out', '/']) expect(await browse(path)).toMatchObject({ status: 400, body: { error: expect.stringContaining('home folder') } });
  expect((await add(outside)).status).toBe(201);
  expect((await browse(outside)).body).toEqual({ path: outside, home, folders: [{ name: 'inner', path: join(outside, 'inner') }] });
});
