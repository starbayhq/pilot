// Searches a project for the find, grep and ls tools. It runs on the machine that has the files, which needs only Node.
// Its parent enforces the final deadline, because a costly pattern can block this process.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';

const root = realpathSync(process.cwd());
const maxLines = 200, perFile = 50;
const maxFile = 2 * 1024 * 1024, maxNamedFile = 16 * 1024 * 1024;

/** `*` and `?` stay within one path segment. Gitignore patterns have no `{a,b}`. */
function globSource(glob, braces) {
  let source = '', depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      const start = i, segment = i === 0 || glob[i - 1] === '/';
      while (glob[i + 1] === '*') i++;
      if (i === start + 1 && segment && glob[i + 1] === '/') { source += '(?:.*/)?'; i++; }
      else source += i === start + 1 && segment && i + 1 === glob.length ? '.*' : '[^/]*';
    } else if (char === '?') source += '[^/]';
    else if (char === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) source += '\\[';
      else {
        source += '(?!/)[' + glob.slice(i + 1, end).replace(/^!/, '^').replace(/[\\[]/g, '\\$&') + ']';
        i = end;
      }
    } else if (braces && char === '{' && glob.indexOf('}', i) > 0) { source += '(?:'; depth++; }
    else if (depth && char === '}') { source += ')'; depth--; }
    else if (depth && char === ',') source += '|';
    else source += (char === '\\' && i + 1 < glob.length ? glob[++i] : char).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  }
  return source;
}

/** Rules of the .gitignore and .ignore files in one directory, last rule first. */
function ignoreRules(directory, names) {
  const rules = [];
  for (const name of ['.gitignore', '.ignore']) {
    if (!names.has(name)) continue;
    const text = readText(posix.join(directory, name), maxFile)?.text ?? '';
    for (let line of text.split(/\r?\n/)) {
      line = line.replace(/(?<!\\)\s+$/, '');
      const negated = line.startsWith('!');
      if (negated) line = line.slice(1);
      if (!line || line.startsWith('#')) continue;
      const directoryOnly = line.endsWith('/');
      if (directoryOnly) line = line.slice(0, -1);
      const anchored = line.includes('/');
      try { rules.unshift({ negated, directoryOnly, anchored, match: new RegExp('^' + globSource(line.replace(/^\//, ''), false) + '$', 's') }); }
      catch { /* Git also skips a pattern that it cannot read. */ }
    }
  }
  return rules.length ? { directory, rules } : undefined;
}
function ignored(stack, path, name, isDirectory) {
  for (let i = stack.length - 1; i >= 0; i--) {
    const { directory, rules } = stack[i];
    for (const rule of rules) {
      if (rule.directoryOnly && !isDirectory) continue;
      if (rule.match.test(rule.anchored ? (directory ? path.slice(directory.length + 1) : path) : name)) return !rule.negated;
    }
  }
  return false;
}

/** The file must still be where the search found it, also if another process replaced a directory with a link meanwhile. */
function inProject(path, info) {
  try {
    if (realpathSync(path || '.') !== resolve(root, path)) return false;
    const current = lstatSync(path || '.');
    return !info || (current.dev === info.dev && current.ino === info.ino);
  } catch { return false; }
}

/** What a directory holds, by name, or nothing if it is no longer part of the project. */
function entriesOf(directory) {
  const entries = readdirSync(directory || '.', { withFileTypes: true });
  return inProject(directory) ? entries.sort((a, b) => a.name < b.name ? -1 : 1) : [];
}

/** The text of a regular file without other links, or undefined. */
function readText(path, limit) {
  let file;
  try { file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return undefined; }
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1) return undefined;
    if (info.size > limit) return { info, large: true };
    const bytes = Buffer.allocUnsafe(info.size);
    const data = bytes.subarray(0, readSync(file, bytes, 0, info.size, 0));
    return { info, data, get text() { return data.toString('utf8'); } };
  } catch { return undefined; }
  finally { closeSync(file); }
}

function excerpt(line, at) {
  if (line.length <= 300) return line;
  let start = Math.max(0, Math.min(at - 80, line.length - 300)), end = start + 300;
  if (/[\uDC00-\uDFFF]/.test(line[start])) start++;
  if (/[\uD800-\uDBFF]/.test(line[end - 1])) end--;
  return (start ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '');
}

function search({ mode, path = '.', pattern = '', glob = '', ignoreCase, skip, visibleOnly, seconds = 10 }) {
  const target = resolve(root, path);
  const base = relative(root, target).split(sep).join('/');
  const parts = base ? base.split('/') : [];
  if (parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git') || path.includes('\0')) {
    throw new Error('Choose a path inside the project, outside .git.');
  }
  const info = lstatSync(base || '.');
  if (!inProject(base) || !(info.isDirectory() || (info.isFile() && info.nlink === 1))) {
    throw new Error('Use a regular project path without symbolic or hard links.');
  }
  const lines = [];
  const full = () => lines.length > maxLines;
  const deadline = Date.now() + seconds * 1000;
  let stopped = false;

  if (mode === 'ls') {
    if (!info.isDirectory()) throw new Error('Choose a directory.');
    for (const entry of entriesOf(base)) {
      if (full()) break;
      const { name } = entry;
      if (name.toLowerCase() === '.git' || posix.join(base, name) === skip || (visibleOnly && name.startsWith('.') && name !== '.gitignore')) continue;
      if (entry.isDirectory() || entry.isFile()) lines.push(name + (entry.isDirectory() ? '/' : ''));
    }
    return finish('This directory is empty.');
  }

  const inverted = glob.startsWith('!');
  const wanted = glob.replace(/^!/, '').replace(/^\.\//, '');
  const byPath = glob.includes('/');
  const globs = wanted && new RegExp('^' + globSource(wanted, true) + '$', 's');
  const named = info.isFile();
  const from = named ? posix.dirname(base) : base;
  const selected = (file, name) => !globs || globs.test(byPath ? posix.relative(from, file) : name) !== inverted;

  const inline = pattern.startsWith('(?i)');
  const flags = (ignoreCase || inline ? 'i' : '') + (/\\p\{/i.test(pattern) ? 'u' : '');
  const source = inline ? pattern.slice(4) : pattern;
  const regex = new RegExp(source, flags);
  // Most searches look for plain words. Rule out files by their bytes before decoding them.
  const literal = !flags && !/[\\^$.*+?()[\]{}|]/.test(source) ? Buffer.from(source) : undefined;

  function grep(file) {
    const found = readText(file, named ? maxNamedFile : maxFile);
    if (!found) return;
    if (found.large) {
      if (named) throw new Error('This file exceeds the 16 MiB search limit. Use bash to search it.');
      return;
    }
    const { data } = found;
    if (literal && !data.includes(literal)) return;
    if (data.includes(0)) {
      if (named) lines.push(file + ': [Binary content omitted.]');
      return;
    }
    const { text } = found;
    let count = 0;
    for (let start = 0, number = 1; start < text.length; number++) {
      let end = text.indexOf('\n', start);
      if (end < 0) end = text.length;
      const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
      start = end + 1;
      const at = line.search(regex);
      if (at < 0) continue;
      // Check that the file is still in the project before the model gets any of it.
      if (!count && !inProject(file, found.info)) return;
      if (++count > perFile) { lines.push(`${file}: [More than ${perFile} matching lines. Narrow the pattern.]`); return; }
      lines.push(`${file}:${number}:${excerpt(line, at)}`);
      if (full()) return;
    }
  }

  function walk(directory, stack) {
    let entries;
    try { entries = entriesOf(directory); } catch { return; }
    const rules = ignoreRules(directory, new Set(entries.map(entry => entry.name)));
    if (rules) stack = [...stack, rules];
    for (const entry of entries) {
      if (full() || (stopped ||= Date.now() > deadline)) return;
      const { name } = entry, file = directory ? directory + '/' + name : name;
      const isDirectory = entry.isDirectory();
      if (name.startsWith('.') || file === skip || !(isDirectory || entry.isFile()) || ignored(stack, file, name, isDirectory)) continue;
      if (isDirectory) walk(file, stack);
      else if (!selected(file, name)) continue;
      else if (mode === 'grep') grep(file);
      else if (lstatSync(file, { throwIfNoEntry: false })?.nlink === 1) lines.push(file);
    }
  }
  if (named) {
    if (mode === 'grep') grep(base);
    else if (selected(base, posix.basename(base))) lines.push(base);
  } else {
    // A search below the project root still follows the rules above it.
    const stack = [];
    for (let i = 0; i < parts.length; i++) {
      const above = parts.slice(0, i).join('/');
      const rules = ignoreRules(above, new Set(readdirSync(above || '.')));
      if (rules) stack.push(rules);
    }
    walk(base, stack);
  }
  return finish(named ? 'No matches.' : 'No matches. Hidden, ignored and large files were skipped.');

  function finish(empty) {
    if (full()) {
      lines.length = maxLines - 1;
      lines.push(`Results truncated after ${maxLines - 1} lines. Narrow the path or pattern.`);
    } else if (stopped) lines.push(`Stopped after ${seconds} seconds, before the end of the project. Narrow the path.`);
    return lines.join('\n') || empty;
  }
}

try {
  const request = JSON.parse(process.argv[2] ?? readFileSync(0, 'utf8'));
  console.log(JSON.stringify({ text: search(request) }));
} catch (error) {
  console.log(JSON.stringify({ error: error.code === 'ENOENT' ? 'Project path not found.' : error.message }));
}
