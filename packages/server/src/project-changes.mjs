// Runs in the pinned project, never in Pilot's server process.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

function stat(path) {
  try { return lstatSync(path, { throwIfNoEntry: false }); }
  catch (error) { if (error.code !== 'ENOTDIR') throw error; } // A file replaced a parent directory.
}
const root = process.cwd(), files = [];
const maxFile = 2 ** 21, maxFiles = 40;
let omitted = false, changed;

/** Git's own folder for this checkout, and the one it shares with the repository's other worktrees. */
function metadata() {
  const info = stat('.git');
  let own = join(root, '.git'), shared = own;
  if (info.isFile() && info.size < 8192) {
    // A linked worktree. Follow the link only if the repository links back here, as Git leaves it.
    const read = path => readFileSync(path, 'utf8').trimEnd();
    own = realpathSync(resolve(/^gitdir: ([^\n]+)$/.exec(read(own))[1]));
    shared = dirname(dirname(own));
    if (basename(dirname(own)) !== 'worktrees' || resolve(own, read(join(own, 'commondir'))) !== shared
        || realpathSync(resolve(own, read(join(own, 'gitdir')))) !== join(root, '.git')) throw Error();
  } else if (!info.isDirectory() || stat('.git/commondir')) throw Error();
  return { own, shared };
}

/** Git with only the metadata it needs. `store` is Pilot's own folder for the objects of a snapshot, so the checkout gets none. */
function repository(dir, { store, keep, treesOnly, limitMs = 4000 } = {}) {
  // Never load the checkout's config (including filters, includes, fsmonitor and lazy fetch).
  // Give read-only Git plumbing only the metadata it needs. Don't override safe.directory.
  const { own, shared } = metadata();
  const head = stat(join(own, 'HEAD'));
  if ([stat('.'), stat('.git'), stat(own), stat(shared), head].some(item => item?.uid !== process.getuid()) || !head.isFile() || head.size > 1024 ||
      stat(join(shared, 'objects/info/alternates')) || stat(join(own, 'index'))?.size > 32 * 1024 * 1024) throw Error();
  copyFileSync(join(own, 'HEAD'), join(dir, 'HEAD'));
  for (const name of ['refs', 'packed-refs', 'objects', 'index']) {
    const path = join(name === 'index' ? own : shared, name), info = stat(path);
    if (info?.isSymbolicLink()) throw Error();
    const target = join(dir, name);
    if (store && name === 'index' && !treesOnly) {
      if (!info) continue;
      copyFileSync(path, target);
      // Git rechecks same-size edits made in the same second as the index only if the index is that old too.
      const time = info.mtimeMs / 1000;
      utimesSync(target, time, time);
    } else if (!store || name !== 'objects') symlinkSync(path, target);
  }
  // Attributes decide the line endings, and tell which files Git LFS or git-crypt store in another form.
  const attributes = join(shared, 'info/attributes'), ignored = join(shared, 'info/exclude');
  if (stat(attributes)?.isFile()) {
    mkdirSync(join(dir, 'info'));
    copyFileSync(attributes, join(dir, 'info/attributes'));
  }
  if (store) {
    const saved = join(store, 'objects'), objects = keep ? saved : join(dir, 'objects');
    // The saved objects name the checkout as their own alternate.
    const source = keep ? join(shared, 'objects') : saved;
    if (source.includes('\n')) throw Error();
    mkdirSync(join(objects, 'info'), { recursive: true, mode: 0o700 });
    writeFileSync(join(objects, 'info/alternates'), source + '\n');
    if (keep) symlinkSync(saved, join(dir, 'objects'));
  }
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_DIR: dir, GIT_WORK_TREE: '.', GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_ALLOC_LIMIT: '128m' };
  const end = Date.now() + limitMs;
  function git(args, { input, maxBuffer = 256 * 1024 } = {}) {
    const { error, status, stdout } = spawnSync('git', ['--no-pager', '--literal-pathspecs', '-c', 'core.bigFileThreshold=2m', ...args], {
      env, input, timeout: Math.max(1, end - Date.now()), killSignal: 'SIGKILL', maxBuffer
    });
    if (error || (status !== 0 && !(args[0] === 'diff' && status === 1))) throw Error();
    return new TextDecoder('utf8', { fatal: !args.includes('-z'), ignoreBOM: true }).decode(stdout);
  }
  const list = (args, options) => new Set(git(args, options).split('\0').slice(0, -1));
  const exclude = stat(ignored)?.isFile() ? ['--exclude-from=' + ignored] : [];
  return { git, list, late: () => Date.now() >= end,
    untracked: options => list(['ls-files', '--others', '--exclude-standard', ...exclude, '-z'], options) };
}

const unlisted = path => path.includes('\uFFFD') || path.split('/').some(part => !part || part.startsWith('.'));
function readable(path, info) {
  return !info || (info.isFile() && info.nlink === 1 && info.size <= maxFile && realpathSync(path) === join(root, path));
}

/** Read each patch until a limit cuts the list short. */
function collect(paths, late, patchOf) {
  let remaining = 128 * 1024, checked = 0;
  for (const path of paths) {
    if (unlisted(path)) { omitted = true; continue; }
    if (++checked > 80 || files.length === maxFiles || late() || remaining <= 0) { omitted = true; break; }
    try {
      const patch = patchOf(path);
      if (!patch) continue; // A timestamp alone can put a file on the list.
      if (!patch.startsWith('diff --git ') || patch.includes('\ndiff --git ')) throw Error();
      const lines = [];
      let plus = 0, minus = 0, old, next;
      for (const line of patch.split('\n')) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) {
          if (lines.length) lines.push([0, 0, '…']);
          old = +hunk[1]; next = +hunk[2];
        } else if (old !== undefined && line) {
          const sign = line[0];
          if (sign === '+') plus++; else if (sign === '-') minus++;
          lines.push(sign === '\\' ? [0, 0, line] : [sign === '+' ? 0 : old++, sign === '-' ? 0 : next++, line]);
        }
      }
      const file = { path, plus, minus, lines, binary: !lines.length && patch.includes('\nBinary files ') };
      const size = Buffer.byteLength(JSON.stringify(file));
      if (size > remaining || patch.includes('\0')) throw Error();
      remaining -= size;
      files.push(file);
    } catch { omitted = true; }
  }
}
const patchFlags = ['-U3', '--no-ext-diff', '--no-textconv'];
const treeFlags = ['--ignore-submodules=all', '--no-renames'];
const large = { maxBuffer: 16 * 1024 * 1024 };

/** With no renames each raw record is a mode/change header and one literal path. */
function trackedChanges(git, diff, trees, excluded) {
  const fields = git([...diff, '--raw', '-z', ...trees, '--'], large).split('\0');
  const changes = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const header = fields[i], path = fields[i + 1];
    // Only regular files or their absence, including when a link was already staged.
    if (!/^:(?:100\d{3}|000000) (?:100\d{3}|000000) /.test(header) || unlisted(path) || excluded?.has(path)) omitted = true;
    else {
      const [beforeMode, afterMode, beforeId, afterId, status] = header.slice(1).split(' ');
      changes.set(path, { status, before: beforeMode + ' ' + beforeId, after: afterMode + ' ' + afterId });
    }
  }
  return changes;
}

function sinceCommit(dir) {
  const { git, late, untracked } = repository(dir);
  const tracked = ['diff-index', ...treeFlags];
  const paths = trackedChanges(git, tracked, ['HEAD']), added = untracked();
  collect(new Set([...paths.keys(), ...added]), late, path => {
    if (paths.has(path) && added.has(path)) throw Error(); // Removed from the index but still on disk.
    const info = stat(path);
    if (info?.isDirectory() ? paths.get(path)?.status !== 'D' : !readable(path, info)) throw Error();
    return added.has(path) ? git(['diff', '--no-index', ...patchFlags, '--', '/dev/null', './' + path])
      : git([...tracked, ...patchFlags, '--diff-filter=' + paths.get(path).status, 'HEAD', '--', path]);
  });
}

/** Write the working files as a tree. Files that the panel never shows are left out, but a change to one still counts as omitted. */
function snapshot({ git, list, untracked }) {
  const paths = new Set([...list(['diff-files', '--ignore-submodules=all', '--name-only', '-z'], large), ...untracked(large)]);
  if (paths.size > 5000) throw Error();
  const saved = [], skipped = [];
  let size = 0;
  for (const path of paths) {
    const info = stat(path);
    // A tracked file replaced by a directory is a deletion. Its children are separate additions.
    if (unlisted(path) || (!info?.isDirectory() && !readable(path, info))) skipped.push([path, info?.ctimeMs, info?.size]);
    else {
      size += info?.size ?? 0;
      saved.push(path);
    }
  }
  if (size > 64 * 1024 * 1024) throw Error();
  if (saved.length) git(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: saved.join('\0') + '\0' });
  // A skipped path retains its staged version in the tree. Never show that as a reversion.
  const excluded = skipped.map(([path]) => path).filter(path => !unlisted(path));
  return { tree: git(['write-tree', '--missing-ok']).trim(), skipped: createHash('sha256').update(JSON.stringify(skipped.sort())).digest('hex'),
    ...(excluded.length && { excluded }) };
}

function sinceSnapshot(dir, { store, before, after }) {
  const repo = repository(dir, { store, treesOnly: !!after });
  const { git, late } = repo;
  after ??= snapshot(repo);
  if (before.skipped !== after.skipped) omitted = true;
  const trees = [before.tree, after.tree], diff = ['diff-tree', '-r', ...treeFlags];
  const paths = trackedChanges(git, diff, trees, new Set([...(before.excluded ?? []), ...(after.excluded ?? [])]));
  changed = paths.size > 0;
  const patch = (names, filter = []) => git([...diff, '-p', ...patchFlags, ...filter, ...trees, '--', ...names]);
  // Both trees are immutable. Git walks them in the same order for the names and the patches.
  // Fall back to individual reads for oversized output or a type change that emits two patches.
  let patches, index = 0;
  if (paths.size > 1) {
    try {
      const batch = [...paths.keys().take(maxFiles)];
      const parts = patch(batch).split(/(?<=\n)(?=diff --git )/);
      if (parts.length === batch.length) patches = parts;
    } catch { /* A single unreadable file should not hide the others. */ }
  }
  // A file path also selects children on the other side of a file/directory replacement.
  collect(paths.keys(), late, path => patches?.[index++] ?? patch([path], ['--diff-filter=' + paths.get(path).status]));
}

const sameFile = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.size === b.size;

/** Go to the folder of a file one part at a time, so that a link never leads out of the project. */
function enter(folders, create) {
  for (const part of folders) {
    if (create && !stat(part)) mkdirSync(part);
    const info = lstatSync(part);
    if (!info.isDirectory()) throw Error();
    process.chdir(part);
    const pinned = lstatSync('.');
    if (pinned.dev !== info.dev || pinned.ino !== info.ino) throw Error();
  }
}

/** Put the files that differ between two snapshots back as they were in the first. A file that no longer is as in the
 * second stays as it is. Only an error before the first change may leave this function. */
function undo(dir, { store, before, after }) {
  const { git, list } = repository(dir, { store, keep: true, limitMs: 20_000 });
  if (before.skipped !== after.skipped) omitted = true;
  const changes = trackedChanges(git, ['diff-tree', '-r', ...treeFlags], [before.tree, after.tree],
    new Set([...(before.excluded ?? []), ...(after.excluded ?? [])]));
  const paths = [...changes.keys()], lines = items => items.map(item => item + '\0').join('');
  const exists = (path, side) => !changes.get(path)[side].startsWith('000000');
  // Read before Git does, so that any later change shows.
  const seen = new Map(paths.map(path => [path, stat(path)]));
  // Without case sensitivity, the old name of a file also finds the new one.
  const files = new Set(paths.filter(path => exists(path, 'after')).map(path => seen.get(path)?.ino));
  const index = (items, side) => items.length && git(['update-index', '-z', '--replace', '--index-info'],
    { input: lines(items.map(path => changes.get(path)[side] + '\t' + path)) });
  /** Loads one side into the private index, and finds the paths that are on disk as they were then. */
  function matching(side) {
    index(paths, side);
    git(['update-index', '-q', '--unmerged', '--ignore-submodules', '--refresh']);
    const different = list(['diff-files', '--ignore-submodules=all', '--name-only', '-z'], large);
    return new Set(paths.filter(path => {
      const info = seen.get(path);
      if (!exists(path, side)) return !info || info.isDirectory() || (side === 'after' && files.has(info.ino));
      return info && !different.has(path) && readable(path, info);
    }));
  }
  const attributes = paths.length ? git(['check-attr', '-z', '--stdin', 'filter'], { ...large, input: lines(paths) }).split('\0') : [];
  // Such a snapshot can hold a Git LFS pointer or an encrypted file, and Pilot runs no filters.
  const filtered = new Set(paths.filter((_, i) => !['unspecified', 'unset'].includes(attributes[3 * i + 2])));
  // Next to the files, so that each one can move into place at once.
  const stage = mkdtempSync('.pilot-undo-'), staged = (side, path) => join(root, stage, side, path);
  const write = (side, items) => items.length && git(['checkout-index', '-z', '--stdin', '--prefix=' + stage + '/' + side + '/'], { input: lines(items) });
  const windows = bytes => Buffer.from(bytes.toString('latin1').replace(/(?<!\r)\n/g, '\r\n'), 'latin1');
  const kept = [], crlf = new Set();
  let undone;
  try {
    const unchanged = matching('after');
    const compared = paths.filter(path => unchanged.has(path) && !filtered.has(path) && exists(path, 'before') && exists(path, 'after'));
    write('after', compared);
    undone = matching('before');
    const changed = paths.filter(path => {
      if (undone.has(path)) return false;
      if (unchanged.has(path) && !exists(path, 'before')) return true;
      if (unchanged.has(path) && !filtered.has(path)) {
        if (!exists(path, 'after')) return true;
        // Git can store LF for a file with CRLF. Go back only if the file on disk follows from what Git has.
        const stored = readFileSync(staged('after', path)), now = readFileSync(path);
        if (stored.equals(now)) return true;
        if (windows(stored).equals(now)) return crlf.add(path);
      }
      kept.push(path);
      return false;
    });
    const back = changed.filter(path => exists(path, 'before'));
    write('before', back);
    const change = (path, operation) => {
      const folders = path.split('/'), name = folders.pop();
      try {
        enter(folders, exists(path, 'before'));
        const info = stat(name);
        if (exists(path, 'after') ? !sameFile(seen.get(path), info) : info) throw Error();
        operation(name, info, folders);
        undone.add(path);
      } catch { kept.push(path); }
      finally { process.chdir(root); }
    };
    // A file can be in the place of a folder, or the other way around.
    for (const path of changed) if (!exists(path, 'before')) change(path, (name, _, folders) => {
      unlinkSync(name);
      try {
        for (const folder of folders.reverse()) {
          process.chdir('..');
          rmdirSync(folder);
        }
      } catch { /* It has other files. */ }
    });
    for (const path of back) change(path, (name, info) => {
      const file = staged('before', path);
      if (crlf.has(path)) writeFileSync(file, windows(readFileSync(file)));
      if (info) {
        // The rename would replace even a file that Pilot may not write.
        accessSync(name, constants.W_OK);
        const mode = info.mode & 0o777, { before, after } = changes.get(path);
        chmodSync(file, before.slice(0, 6) === after.slice(0, 6) ? mode
          : before.startsWith('100755') ? mode | (mode & 0o444) >> 2 : mode & ~0o111);
      }
      renameSync(file, name);
    });
  } finally {
    try { rmSync(join(root, stage), { recursive: true, force: true }); } catch { /* It holds only copies. */ }
  }
  let tree;
  try {
    // Files that stay as they are keep their place in the comparison.
    git(['read-tree', after.tree]);
    index([...undone], 'before');
    tree = git(['write-tree', '--missing-ok']).trim();
  } catch { /* Undoing once more finds these files as they were before. */ }
  const some = items => ({ count: items.length, paths: items.slice(0, maxFiles) });
  return { tree, restored: some(paths.filter(path => undone.has(path))), kept: some(kept.sort()), omitted };
}

const request = JSON.parse(readFileSync(0, 'utf8'));
const repo = stat('.git');
let saved;
if (repo && !request.probe) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-changes-'));
  try {
    if (request.snapshot) saved = snapshot(repository(dir, { store: request.store, keep: true, limitMs: 10_000 }));
    else if (request.undo) saved = undo(dir, request);
    else if (request.before) sinceSnapshot(dir, request);
    else sinceCommit(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log(JSON.stringify(saved ?? { files, omitted, changed, noGit: repo ? undefined : true }));
