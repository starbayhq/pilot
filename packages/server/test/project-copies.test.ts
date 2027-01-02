import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PilotRuntime } from '@starbayhq/pilot-core';
import type { ProjectFolder, WorkspaceSettings } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { workspaceTools } from './fixtures/workspace.ts';

vi.mock('node:timers/promises', async original => (await import('./fixtures/quick-polls.ts')).quickPolls(await original()));

const origin = 'http://localhost', token = 'project-copies-test';
const localTest = it.skipIf(!['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0);
const { open: openWorkspace, run } = workspaceTools();
let root: string, dataDir: string, site: string, runtime: PilotRuntime, app: ReturnType<typeof createApp>, cookie: string;

const git = async (directory: string, ...args: string[]) => (await promisify(execFile)('git', ['-c', 'user.name=Pilot', '-c', 'user.email=test@example.org', ...args], {
  cwd: directory, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();
const read = (directory: string, name: string) => readFile(join(directory, name), 'utf8').catch(() => undefined);

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-copies-')));
  dataDir = join(root, 'data');
  site = join(root, 'site');
  await Promise.all([dataDir, site].map(path => mkdir(path, { mode: 0o700 })));
  // Your own Git configuration must not decide how these tests end.
  vi.stubEnv('HOME', root);
  await git(site, 'init', '-q', '-b', 'main');
  await writeFile(join(site, 'one.txt'), 'one\n');
  await writeFile(join(site, 'two.txt'), 'two\n');
  await writeFile(join(site, '.gitignore'), 'ignored\n');
  await git(site, 'add', '.');
  await git(site, 'commit', '-qm', 'initial');
  await open();
  await runtime.setWorkspaceSettings({ revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local' });
  await runtime.openFolder(site);
});
afterEach(async () => {
  try { await runtime?.close(); }
  finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});
async function open() {
  runtime = await openWorkspace(dataDir);
  app = createApp({ runtime, dataDir, token, origin });
  cookie = '';
  cookie = (await request('POST', '/session', { token })).headers.get('set-cookie')!.split(';')[0];
}
function request(method: string, path: string, data: unknown = {}) {
  return app.request(origin + '/api/v1' + path, { method, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}
const folder = (name: string) => '/settings/workspace/folders/' + name;
async function copy(title: string) {
  const response = await request('POST', folder('site') + '/copies', { title });
  expect(response.status).toBe(201);
  return await response.json() as ProjectFolder;
}
const move = async (name: string) => {
  const response = await request('POST', folder(name) + '/move');
  return [response.status, await response.json()];
};
const script = ({ directory }: ProjectFolder, command: string) => promisify(execFile)('/bin/bash', ['-c', command], { cwd: directory });

localTest('works on a copy, moves its changes into the original and deletes it', async () => {
  await writeFile(join(site, 'two.txt'), 'my own unfinished work\n');
  await writeFile(join(site, '.git/hooks/post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const made = await copy('Fix the “parser”, please!');
  expect(made).toEqual({ name: 'site-fix-the-parser-please', directory: join(root, 'site.worktrees/fix-the-parser-please'),
    copy: { source: 'site', branch: 'pilot/fix-the-parser-please' } });
  expect((await copy('Fix the parser please')).copy!.branch).toBe('pilot/fix-the-parser-please-2');
  // It starts at the last commit, and the original stays as it is.
  expect(await read(made.directory, 'two.txt')).toBe('two\n');
  await runtime.close();
  await open();
  expect(runtime.workspaceSettings!.folders).toContainEqual(made);

  await script(made, 'echo fixed > one.txt; git -c user.name=a -c user.email=a@example.org commit -qam fixed; echo new > "new file.txt"; echo x > ignored');
  expect(await read(site, 'one.txt')).toBe('one\n');
  expect(await move(made.name)).toEqual([200, { files: 2 }]);
  expect(await Promise.all(['one.txt', 'two.txt', 'new file.txt', 'ignored'].map(name => read(site, name)))).toEqual(['fixed\n', 'my own unfinished work\n', 'new\n', undefined]);
  expect(await git(site, 'log', '--format=%s')).toBe('initial');
  // The copy’s own index is as the last commit left it.
  expect(await git(made.directory, 'status', '--porcelain')).toBe('?? "new file.txt"');

  const settings = await (await request('DELETE', folder(made.name))).json() as WorkspaceSettings;
  expect(settings.folders!.map(item => item.name)).toEqual(['site', 'site-fix-the-parser-please-2']);
  expect(await read(made.directory, 'one.txt')).toBeUndefined();
  // Its commit is nowhere else, so the branch stays.
  expect(await git(site, 'branch', '--format=%(refname:short)')).toBe('main\npilot/fix-the-parser-please\npilot/fix-the-parser-please-2');
  await request('DELETE', folder('site-fix-the-parser-please-2'));
  expect(await git(site, 'branch', '--format=%(refname:short)')).toBe('main\npilot/fix-the-parser-please');
  expect(await git(site, 'worktree', 'list', '--porcelain')).not.toContain('site.worktrees');
});

localTest('moves nothing when the original has changed in the same place, and everything once the copy has caught up', async () => {
  const made = await copy('Rename');
  expect(await move(made.name)).toEqual([200, { files: 0 }]);
  await script(made, 'echo mine > one.txt; echo new > new.txt');
  await writeFile(join(site, 'one.txt'), 'theirs\n');
  const [status, { error }] = await move(made.name);
  expect(status).toBe(409);
  expect(error).toContain('“site” has other changes in the same places: one.txt. Nothing was moved.');
  expect([await read(site, 'one.txt'), await read(site, 'new.txt')]).toEqual(['theirs\n', undefined]);

  await git(site, 'commit', '-qam', 'theirs');
  const as = 'git -c user.name=a -c user.email=a@example.org';
  await script(made, `git add -A; ${as} commit -qm mine; ${as} merge -q -X ours main`);
  expect(await move(made.name)).toEqual([200, { files: 2 }]);
  expect([await read(site, 'one.txt'), await read(site, 'new.txt')]).toEqual(['mine\n', 'new\n']);
});

localTest('moves only what is new after an earlier move, whatever became of that one', async () => {
  const made = await copy('Steps');
  const files = async () => [await read(site, 'one.txt'), await read(site, 'two.txt'), await read(site, 'new.txt')];
  await script(made, 'echo first > one.txt; echo new > new.txt');
  expect(await move(made.name)).toEqual([200, { files: 2 }]);
  expect(await move(made.name)).toEqual([200, { files: 0 }]);
  // The same lines again, once the first move is committed.
  await git(site, 'add', '.');
  await git(site, 'commit', '-qm', 'moved');
  await script(made, 'echo third > one.txt');
  expect(await move(made.name)).toEqual([200, { files: 1 }]);
  expect(await files()).toEqual(['third\n', 'two\n', 'new\n']);

  // You went on with one of the files yourself. What is new elsewhere still arrives.
  await writeFile(join(site, 'one.txt'), 'yours\n');
  await script(made, 'echo fourth > two.txt');
  expect(await move(made.name)).toEqual([200, { files: 1 }]);
  expect(await files()).toEqual(['yours\n', 'fourth\n', 'new\n']);
  // After you threw everything away, it all comes back.
  await git(site, 'reset', '-q', '--hard', 'HEAD~1');
  expect(await move(made.name)).toEqual([200, { files: 3 }]);
  expect(await files()).toEqual(['third\n', 'fourth\n', 'new\n']);

  // A copy that is back at its start takes back what it moved, unless you did so already.
  await script(made, 'git checkout -q .; rm new.txt');
  expect(await move(made.name)).toEqual([200, { files: 3 }]);
  expect(await files()).toEqual(['one\n', 'two\n', undefined]);
  await script(made, 'echo fifth > one.txt');
  expect(await move(made.name)).toEqual([200, { files: 1 }]);
  for (const directory of [made.directory, site]) await git(directory, 'checkout', '-q', '.');
  expect(await move(made.name)).toEqual([200, { files: 0 }]);
  expect(await files()).toEqual(['one\n', 'two\n', undefined]);
});

localTest('moves nothing from a copy with another repository inside it', async () => {
  const made = await copy('Nested');
  await script(made, 'echo changed > one.txt; git init -q "lib/my tool"; echo x > "lib/my tool/file"');
  const refused = [409, { error: expect.stringContaining('another Git repository inside it, in “lib/my tool”') }];
  expect(await move(made.name)).toEqual(refused);
  // Git knows only its commit, even when it is part of one here.
  const as = 'git -c user.name=a -c user.email=a@example.org';
  await script(made, `cd "lib/my tool"; git add .; ${as} commit -qm tool; cd ../..; git add . 2> /dev/null; ${as} commit -qm all`);
  expect(await move(made.name)).toEqual(refused);
  expect([await read(site, 'one.txt'), existsSync(join(site, 'lib'))]).toEqual(['one\n', false]);
});

localTest('keeps commits that are on no branch when it deletes the copy', async () => {
  const commit = (text: string) => `git checkout -q --detach; echo ${text} > one.txt; git -c user.name=a -c user.email=a@example.org commit -qam ${text}`;
  await git(site, 'branch', 'pilot/loose-detached');
  const made = await copy('Loose'), gone = await copy('Gone'), same = await copy('Same');
  await script(made, commit('loose'));
  // Its folder may be gone already.
  await script(gone, commit('gone'));
  await rm(gone.directory, { recursive: true });
  await script(same, 'git checkout -q --detach');
  for (const { name } of [made, gone, same]) expect((await request('DELETE', folder(name))).status).toBe(200);
  expect(await git(site, 'branch', '--format=%(refname:short) %(subject)')).toBe(
    'main initial\npilot/gone-detached gone\npilot/loose-detached initial\npilot/loose-detached-2 loose');
});

localTest('goes on in the original, and nowhere else, once the copy is deleted', async () => {
  const made = await copy('Done');
  const { id } = await runtime.create({ project: made.name, yolo: true });
  const go = (project: string) => request('PATCH', '/conversations/' + id, { location: 'local', project, workspaceRevision: 0 });
  expect((await go('default')).status).toBe(409);
  const moved = await (await go('site')).json();
  expect([moved.project, moved.workspaceRevision, !!moved.yolo]).toEqual(['site', 1, false]);
  await request('DELETE', folder(made.name));
  expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();
  expect((await request('PATCH', '/conversations/' + id, { location: 'local', project: made.name, workspaceRevision: 1 })).status).toBe(409);
});

localTest('keeps a copy off the web like its original, and refuses what it can’t copy', async () => {
  await runtime.setOfflineDefault('local', 'site', true);
  const made = await copy('日本語');
  expect(made.copy!.branch).toBe('pilot/copy');
  expect((await runtime.create({ project: made.name })).offline).toBe(true);

  const plain = join(root, 'plain');
  await mkdir(plain);
  await runtime.openFolder(plain);
  const refused = await request('POST', folder('plain') + '/copies', { title: 'Try' });
  expect([refused.status, await refused.json()]).toEqual([409, { error: '“plain” needs its own Git repository with at least one commit before Pilot can work on a copy.' }]);
  expect((await request('POST', folder('missing') + '/copies', { title: 'Try' })).status).toBe(404);
  expect((await move('site'))[0]).toBe(400);
  // A folder that isn’t a copy keeps its files.
  await request('DELETE', folder('site'));
  expect(await read(site, 'one.txt')).toBe('one\n');
  expect((await move(made.name))[0]).toBe(404);
});

localTest('prepares a new copy with the command of its original, and stops it with the copy', async () => {
  const save = async (name: string, command: string) => {
    const response = await request('PUT', folder(name) + '/setup', { command });
    return [response.status, (await response.json() as WorkspaceSettings).folders?.find(item => item.name === name)?.setup];
  };
  await writeFile(join(site, 'ignored'), 'KEY=1\n');
  expect(await save('site', ' cp "$PILOT_ORIGINAL/ignored" . && pwd > "it\'s ready.txt" ')).toEqual([200, 'cp "$PILOT_ORIGINAL/ignored" . && pwd > "it\'s ready.txt"']);
  await runtime.close();
  await open();
  const made = await copy('Ready');
  const { id } = await runtime.create({ project: made.name, yolo: true });
  const job = JSON.parse(await run(id, 'background_jobs', { id: made.copy!.setup!, wait: 20 }));
  expect(job).toMatchObject({ outcome: 'succeeded', description: expect.stringContaining('Set up this copy: cp ') });
  expect([await read(made.directory, 'ignored'), await read(made.directory, "it's ready.txt")]).toEqual(['KEY=1\n', made.directory + '\n']);
  expect(await save(made.name, 'true')).toEqual([400, undefined]);
  expect(await save('missing', 'true')).toEqual([404, undefined]);

  // Deleting the copy ends what still runs in it.
  await save('site', 'echo $$ > started; while :; do date > "file-$RANDOM"; sleep 0.01; done');
  const busy = await copy('Busy');
  await expect.poll(() => read(busy.directory, 'started')).toBeTruthy();
  const pid = Number(await read(busy.directory, 'started'));
  expect((await request('DELETE', folder(busy.name))).status).toBe(200);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(existsSync(busy.directory)).toBe(false);

  expect(await save('site', '')).toEqual([200, undefined]);
  expect((await copy('Plain')).copy).toEqual({ source: 'site', branch: 'pilot/plain' });
});
