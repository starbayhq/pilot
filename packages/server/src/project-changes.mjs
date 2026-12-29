// Runs in the pinned project, never in Pilot's server process.
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const root = process.cwd(), files = [];
let omitted = false;

function changes(dir) {
  // Never load the checkout's config (including filters, includes, fsmonitor and lazy fetch).
  // Give read-only Git plumbing only the metadata it needs. Don't override safe.directory.
  const head = stat('.git/HEAD');
  if ([stat('.'), stat('.git'), head].some(item => item?.uid !== process.getuid()) || !head.isFile() || head.size > 1024 ||
      stat('.git/commondir') || stat('.git/objects/info/alternates') || stat('.git/index')?.size > 32 * 1024 * 1024) throw Error();
  copyFileSync('.git/HEAD', join(dir, 'HEAD'));
  for (const name of ['refs', 'packed-refs', 'objects', 'index']) {
    const path = join(root, '.git', name);
    if (stat(path)?.isSymbolicLink()) throw Error();
    symlinkSync(path, join(dir, name));
  }
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_DIR: dir, GIT_WORK_TREE: '.', GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_ALLOC_LIMIT: '128m' };
  const end = Date.now() + 4000;
  function git(...args) {
    const { error, status, stdout } = spawnSync('git', ['--no-pager', '--literal-pathspecs', '-c', 'core.bigFileThreshold=2m', ...args], {
      env, timeout: Math.max(1, end - Date.now()), killSignal: 'SIGKILL', maxBuffer: 256 * 1024
    });
    if (error || (status !== 0 && !(args[0] === 'diff' && status === 1))) throw Error();
    return new TextDecoder('utf8', { fatal: !args.includes('-z'), ignoreBOM: true }).decode(stdout);
  }
  const tracked = ['diff-index', '--ignore-submodules=all', '--no-renames'];
  const paths = new Set(git(...tracked, '--name-only', '-z', 'HEAD', '--').split('\0').slice(0, -1));
  const exclude = stat('.git/info/exclude')?.isFile() ? ['--exclude-from=.git/info/exclude'] : [];
  const added = new Set(git('ls-files', '--others', '--exclude-standard', ...exclude, '-z').split('\0').slice(0, -1));
  let remaining = 128 * 1024, checked = 0;
  for (const path of new Set([...paths, ...added])) {
    if (path.includes('\uFFFD') || path.split('/').some(part => !part || part.startsWith('.'))) { omitted = true; continue; }
    if (++checked > 80 || files.length === 40 || Date.now() >= end || remaining <= 0) { omitted = true; break; }
    try {
      if (paths.has(path) && added.has(path)) throw Error(); // Removed from the index but still on disk.
      const info = stat(path);
      if (info && (!info.isFile() || info.nlink !== 1 || info.size > 2 ** 21 || realpathSync(path) !== join(root, path))) throw Error();
      const flags = ['-U3', '--no-ext-diff', '--no-textconv'];
      const patch = added.has(path) ? git('diff', '--no-index', ...flags, '--', '/dev/null', './' + path)
        : git(...tracked, ...flags, 'HEAD', '--', path);
      if (!patch) continue; // A timestamp alone can put a file on the list.
      if (!patch.startsWith('diff --git ') || patch.includes('\ndiff --git ')) throw Error();
      const edits = [], lines = [];
      let plus = 0, minus = 0, side, old, next;
      for (const line of patch.split('\n')) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) {
          if (lines.length) lines.push([0, 0, '…']);
          old = +hunk[1]; next = +hunk[2]; side = undefined;
          continue;
        }
        if (old === undefined || !line) continue;
        const sign = line[0];
        if (sign === '\\') {
          if (side) edits.at(-1)[side] = edits.at(-1)[side].slice(0, -1);
          lines.push([0, 0, line]);
          continue;
        }
        lines.push([sign === '+' ? 0 : old++, sign === '-' ? 0 : next++, line]);
        if (sign === ' ') { side = undefined; continue; }
        if (!side) edits.push({ oldText: '', newText: '' });
        side = sign === '+' ? 'newText' : 'oldText';
        if (side === 'newText') plus++; else minus++;
        edits.at(-1)[side] += line.slice(1) + '\n';
      }
      const file = { path, plus, minus, edits, lines, binary: !edits.length && patch.includes('\nBinary files ') };
      const size = Buffer.byteLength(JSON.stringify(file));
      if (size > remaining || edits.length > 100 || patch.includes('\0')) throw Error();
      remaining -= size;
      files.push(file);
    } catch { omitted = true; }
  }
}

const repo = stat('.git');
if (repo) {
  if (!repo.isDirectory()) throw Error();
  const dir = mkdtempSync(join(tmpdir(), 'pilot-changes-'));
  try { changes(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log(JSON.stringify({ files, omitted, noGit: repo ? undefined : true }));
