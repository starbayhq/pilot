import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PilotRuntime } from '@starbayhq/pilot-core';
import type { ProjectCommit } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { projectGit, pullRequestPage } from '../src/project-git.ts';
import { workspaceTools } from './fixtures/workspace.ts';

const origin = 'http://localhost', token = 'project-git-test';
const localTest = it.skipIf(!['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0);
const { open: openWorkspace, start, approval } = workspaceTools();
let root: string, site: string, runtime: PilotRuntime, app: ReturnType<typeof createApp>, cookie: string, id: string;

const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: site, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
const write = (name: string, text: string) => writeFile(join(site, name), text);
async function request(method: string, path: string, data?: object) {
  const response = await app.request(`${origin}/api/v1${path}`, { method, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
  return { status: response.status, headers: response.headers, body: await response.json() };
}
const post = (path: string, data: object = {}) => request('POST', `/conversations/${id}/${path}`, data);
const commit = (files: string[], message = 'Change it') => post('commit', { files, message });
async function status(): Promise<ProjectCommit> {
  const { status, body } = await request('GET', `/conversations/${id}/commit`);
  expect(status, body.error).toBe(200);
  return body;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-git-')));
  site = join(root, 'site');
  const dataDir = join(root, 'data');
  await Promise.all([dataDir, site].map(path => mkdir(path, { mode: 0o700 })));
  // Your own Git configuration must not decide how these tests end.
  vi.stubEnv('HOME', root);
  await writeFile(join(root, '.gitconfig'), '[user]\n\tname = Owner\n\temail = owner@example.org\n');
  await git('init', '-q', '-b', 'main');
  for (const name of ['one', 'two', 'three']) await write(name + '.txt', name + '\n');
  await write('.gitignore', 'ignored\n');
  await git('add', '.');
  await git('commit', '-qm', 'initial');
  runtime = await openWorkspace(dataDir);
  app = createApp({ runtime, dataDir, token, origin });
  cookie = '';
  cookie = (await request('POST', '/session', { token })).headers.get('set-cookie')!.split(';')[0];
  await runtime.setWorkspaceSettings({ revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local' });
  await runtime.openFolder(site);
  id = (await runtime.create({ project: 'site' })).id;
});
afterEach(async () => {
  try { await runtime?.close(); }
  finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

localTest('commits the chosen files and leaves everything else as it is', async () => {
  expect(await status()).toEqual({ branch: 'main', files: [] });
  await write('one.txt', 'changed\n');
  await rm(join(site, 'two.txt'));
  await write('three.txt', 'staged\n');
  await write('new [file] *.txt', 'new\n');
  await write('new f.txt', 'matches the pattern\n');
  await write('ünï "x"\n.txt', 'odd\n');
  await write('ignored', 'x');
  await mkdir(join(site, 'nested'));
  await git('init', '-q', 'nested');
  await git('add', 'three.txt');
  await write('staged.txt', 'staged, then changed\n');
  await git('add', 'staged.txt');
  await write('gone.txt', '');
  await git('add', 'gone.txt');
  await rm(join(site, 'gone.txt'));
  const { files } = await status();
  expect(files.sort((a, b) => a.path < b.path ? -1 : 1)).toEqual([
    { path: 'new [file] *.txt', change: 'new' }, { path: 'new f.txt', change: 'new' }, { path: 'one.txt', change: 'changed' }, { path: 'staged.txt', change: 'new' },
    { path: 'three.txt', change: 'changed' }, { path: 'two.txt', change: 'deleted' }, { path: 'ünï "x"\n.txt', change: 'new' }
  ]);

  const message = '# Fix “it”\n\n- $(touch pwned) `id`\n# not a comment';
  const { status: code, body } = await commit(['one.txt', 'two.txt', 'new [file] *.txt', 'ünï "x"\n.txt'], message + '\n\n');
  expect([code, body]).toEqual([200, { id: await git('rev-parse', '--short', 'HEAD') }]);
  expect(await git('log', '-1', '--format=%an <%ae>%n%B')).toBe('Owner <owner@example.org>\n' + message);
  expect((await git('-c', 'core.quotePath=false', 'show', '--format=', '--name-status', '-z')).split('\0').filter(Boolean)).toEqual(
    ['A', 'new [file] *.txt', 'M', 'one.txt', 'D', 'two.txt', 'A', 'ünï "x"\n.txt']);
  // What was staged stays staged, and nothing else joined it.
  expect((await git('diff', '--cached', '--name-only')).split('\n')).toEqual(['gone.txt', 'staged.txt', 'three.txt']);
  expect((await status()).files.map(file => file.path).sort()).toEqual(['new f.txt', 'staged.txt', 'three.txt']);
});

localTest('runs the hooks of the repository, and changes nothing if one of them refuses', async () => {
  const hook = join(site, '.git/hooks/pre-commit');
  // Hooks use patterns and their own options, so those of Pilot must not reach them.
  await writeFile(hook, '#!/bin/sh\ngit diff --cached --name-only -- "*.txt" > .git/seen\necho "Line 3 is too long" >&2\nexit 1\n');
  await chmod(hook, 0o755);
  await write('one.txt', 'changed\n');
  await write('new.txt', 'new\n');
  const before = await git('status', '--porcelain');
  expect(await commit(['one.txt', 'new.txt'])).toMatchObject({ status: 409, body: { error: 'Nothing was committed. Line 3 is too long' } });
  expect(await readFile(join(site, '.git/seen'), 'utf8')).toBe('new.txt\none.txt\n');
  expect(await git('status', '--porcelain')).toBe(before);
  expect(await git('log', '--format=%s')).toBe('initial');

  await writeFile(hook, '#!/bin/sh\nexit 0\n');
  await writeFile(join(root, '.gitconfig'), '[user]\n\tuseConfigOnly = true\n');
  expect(await commit(['one.txt'])).toMatchObject({ status: 409, body: { error: expect.stringContaining('Git doesn’t know who you are yet') } });
  expect(await commit(['missing.txt'])).toMatchObject({ status: 409, body: { error: expect.stringContaining('missing.txt') } });
  expect(await git('status', '--porcelain')).toBe(before);
});

localTest('commits a file that left the index as deleted, and reads nothing of what is still on disk', async () => {
  await write('.env', 'KEY=old-secret\n');
  await git('add', '.env');
  await git('commit', '-qm', 'env');
  await write('.env', 'KEY=real-secret\n');
  await write('three.txt', 'staged\n');
  await git('add', 'three.txt');
  await git('rm', '-q', '--cached', '.env', 'one.txt');
  await write('.gitignore', 'ignored\n.env\n');
  // A folder in the place of a chosen file brings in nothing either.
  await rm(join(site, 'two.txt'));
  await mkdir(join(site, 'two.txt'));
  await write('two.txt/private', 'KEY=real-secret\n');
  const { files } = await status();
  expect(files).toEqual([{ path: '.env', change: 'deleted' }, { path: '.gitignore', change: 'changed' }, { path: 'one.txt', change: 'deleted' },
    { path: 'three.txt', change: 'changed' }, { path: 'two.txt', change: 'deleted' }, { path: 'two.txt/private', change: 'new' }]);

  const chosen = ['.env', '.gitignore', 'one.txt', 'two.txt'];
  const draft = await projectGit(async (_, script, ...args) => ({ code: 0, ...await promisify(execFile)('bash', ['-c', script, 'bash', ...args], { cwd: site }) }))
    .describe(chosen, {} as never);
  expect(draft).toContain('.env');
  expect(draft).not.toContain('secret');
  expect((await commit(chosen)).status).toBe(200);
  expect((await git('show', '--format=', '--name-status')).split('\n')).toEqual(['D\t.env', 'M\t.gitignore', 'D\tone.txt', 'D\ttwo.txt']);
  expect(await git('cat-file', '--batch-all-objects', '--batch')).not.toContain('real-secret');
  expect(await git('status', '--porcelain')).toBe('M  three.txt\n?? one.txt\n?? two.txt/');
  expect(await readFile(join(site, '.env'), 'utf8')).toBe('KEY=real-secret\n');
});

localTest('runs nothing that the repository configures until the owner commits', async () => {
  const ran = join(root, 'ran');
  await writeFile(join(site, '.git/hooks/post-index-change'), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
  // Git would fetch the commit of this remote, which is missing here.
  for (const [name, value] of Object.entries({ 'filter.any.clean': `touch "${ran}"; cat`, 'core.fsmonitor': `touch "${ran}"`, 'core.repositoryFormatVersion': '1',
    'extensions.partialClone': 'origin', 'remote.origin.promisor': 'true', 'remote.origin.url': `ext::sh -c touch% ${ran}`, 'protocol.ext.allow': 'always' })) await git('config', name, value);
  await mkdir(join(site, '.git/refs/remotes/origin'), { recursive: true });
  await write('.git/refs/remotes/origin/main', '1'.repeat(40) + '\n');
  await write('.gitattributes', '*.txt filter=any\n');
  await write('one.txt', 'changed\n');
  await utimes(join(site, 'two.txt'), 1, 1);
  expect((await status()).files).toEqual([{ path: 'one.txt', change: 'changed' }, { path: '.gitattributes', change: 'new' }]);
  expect(existsSync(ran)).toBe(false);
  expect((await commit(['one.txt'])).status).toBe(200);
  expect(existsSync(ran)).toBe(true);
});

localTest('leaves no lock behind when a commit is killed, and keeps what a hook adds', async () => {
  await write('one.txt', 'changed\n');
  await write('new.txt', 'new\n');
  const before = await git('status', '--porcelain');
  const hook = join(site, '.git/hooks/pre-commit');
  await writeFile(hook, '#!/bin/sh\nkill -9 0\n', { mode: 0o755 });
  expect((await commit(['one.txt', 'new.txt'])).status).toBe(409);
  expect(await git('status', '--porcelain')).toBe(before);
  await writeFile(hook, '#!/bin/sh\necho made > made.txt\ngit add made.txt\n');
  expect((await commit(['one.txt', 'new.txt'])).status).toBe(200);
  expect((await git('show', '--format=', '--name-status')).split('\n')).toEqual(['A\tmade.txt', 'A\tnew.txt', 'M\tone.txt']);
  expect(await git('status', '--porcelain')).toBe('');
});

localTest('makes the first commit, and shows conflicts', async () => {
  await rm(join(site, '.git'), { recursive: true });
  expect(await request('GET', `/conversations/${id}/commit`)).toMatchObject({ status: 409, body: { error: 'This project needs a Git repository of its own.' } });
  await git('init', '-q', '-b', 'main');
  expect((await status()).files).toHaveLength(4);
  expect((await commit(['one.txt'], 'First')).status).toBe(200);
  expect(await git('log', '--format=%s', '--name-only')).toBe('First\n\none.txt');

  await git('switch', '-qc', 'other');
  await write('one.txt', 'theirs\n');
  await git('commit', '-qam', 'theirs');
  await git('switch', '-q', 'main');
  await write('one.txt', 'ours\n');
  await git('commit', '-qam', 'ours');
  await expect(git('merge', 'other')).rejects.toThrow();
  expect((await status()).files).toContainEqual({ path: 'one.txt', change: 'conflict' });
  expect((await commit(['one.txt'])).status).toBe(409);
});

localTest('pushes a branch to the one of the same name', async () => {
  const remote = join(root, 'remote.git');
  await git('init', '-q', '--bare', '-b', 'main', remote);
  expect(await post('push')).toMatchObject({ status: 409, body: { error: 'There is no branch or no remote repository to push to.' } });
  await git('remote', 'add', 'origin', remote);
  expect((await status()).push).toEqual({ to: 'origin/main', commits: 1 });
  expect((await post('push')).status).toBe(200);
  expect(await status()).toEqual({ branch: 'main', files: [] });
  expect(await git('rev-parse', '--abbrev-ref', 'main@{upstream}')).toBe('origin/main');

  // A branch that follows main still gets its own, and keeps what it follows.
  await git('switch', '-qc', 'fix/it', '--track', 'origin/main');
  await write('one.txt', 'changed\n');
  expect((await commit(['one.txt'])).status).toBe(200);
  expect((await status()).push).toEqual({ to: 'origin/fix/it', commits: 1 });
  expect((await post('push')).status).toBe(200);
  expect(await status()).toEqual({ branch: 'fix/it', files: [] });
  expect(await git('rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main');
  expect(await git('ls-remote', '--heads', 'origin')).toBe(`${await git('rev-parse', 'main')}\trefs/heads/main`.replace(/^/, `${await git('rev-parse', 'HEAD')}\trefs/heads/fix/it\n`));

  // The host makes pull requests, once the branch there has something new.
  await git('remote', 'set-url', '--push', 'origin', 'https://someone:secret@github.com/acme/site.git');
  expect((await status()).pullRequest).toBe('https://github.com/acme/site/compare/main...fix/it?expand=1');
  await git('remote', 'set-url', '--delete', '--push', 'origin', 'https://.*');

  await git('commit', '-q', '--amend', '-m', 'Another way');
  expect((await status()).push).toEqual({ to: 'origin/fix/it', commits: 1 });
  expect(await post('push')).toMatchObject({ status: 409, body: { error: expect.stringContaining('has commits that this project doesn’t have') } });
  await git('remote', 'set-url', 'origin', 'git@example.org:acme/site.git');
  await git('config', 'core.sshCommand', 'echo "git@example.org: Permission denied (publickey)." >&2; exit 255; :');
  expect(await post('push')).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^Git couldn’t sign in there\. .* git@example\.org: Permission denied/) } });
  await git('switch', '-q', '--detach');
  expect(await status()).toEqual({ files: [] });
  expect((await post('push')).status).toBe(409);
});

localTest('drafts a message from the chosen files, and waits for the reply before it commits', async () => {
  await write('one.txt', 'changed\n');
  await write('new.txt', 'new\n');
  const before = await git('status', '--porcelain');
  expect(await post('commit/message', { files: ['one.txt', 'new.txt'] })).toMatchObject({ status: 200, body: { message: 'Finished.' } });
  expect(await git('status', '--porcelain')).toBe(before);

  await start(id, 'bash', { command: 'true' });
  await approval(id);
  expect((await status()).files).toHaveLength(2);
  for (const answer of [await commit(['one.txt']), await post('push')]) {
    expect(answer).toMatchObject({ status: 409, body: { error: 'Finish or stop the current reply and all delegated tasks first.' } });
  }
  await runtime.stop(id);
  for (const data of [{ files: [], message: 'x' }, { files: ['one.txt'], message: ' ' }, { files: ['one.txt'], message: 'x', workspaceRevision: 9 }]) {
    expect((await post('commit', data)).status).toBeGreaterThanOrEqual(400);
  }
  expect(await git('log', '--format=%s')).toBe('initial');
});

it('opens the page of the host for a pull request', () => {
  const page = (remote: string) => pullRequestPage(remote, 'main', 'pilot/fix #1');
  const github = 'https://github.com/acme/site/compare/main...pilot/fix%20%231?expand=1';
  for (const remote of ['git@github.com:acme/site.git', 'https://github.com/acme/site', 'https://user:secret@github.com/acme/site.git/', 'ssh://git@github.com:22/acme/site.git']) {
    expect(page(remote)).toBe(github);
  }
  expect(page('git@codeberg.org:acme/site.git')).toBe('https://codeberg.org/acme/site/compare/main...pilot/fix%20%231?expand=1');
  expect(page('git@gitlab.example.org:group/sub/site.git')).toBe(
    'https://gitlab.example.org/group/sub/site/-/merge_requests/new?merge_request%5Bsource_branch%5D=pilot%2Ffix+%231&merge_request%5Btarget_branch%5D=main');
  for (const remote of ['', '/srv/git/site.git', 'file:///srv/site.git', 'git@example.org:acme/site.git', 'javascript://github.com/a']) expect(page(remote)).toBeUndefined();
});
