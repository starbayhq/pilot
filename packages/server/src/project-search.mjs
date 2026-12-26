// Searches a project for the find, grep and ls tools. It runs on the machine that has the files, which needs only Node.
// Its parent enforces the final deadline, because a costly pattern can block this process.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';

const root = process.cwd();
const maxLines = 200, perFile = 50;
const maxFile = 2 * 1024 * 1024, maxNamedFile = 16 * 1024 * 1024;

const characterClasses = {
  alnum: 'a-zA-Z0-9', alpha: 'a-zA-Z', blank: ' \\t', cntrl: '\\x00-\\x1f\\x7f', digit: '0-9', graph: '!-~', lower: 'a-z',
  print: ' -~', punct: '!-\\/:-@\\[-`{-~', space: '\\s', upper: 'A-Z', xdigit: '0-9a-fA-F'
};
/** The `[a-z]` at `start` as a pattern, with the place where it ends, or nothing if it has no end. */
function bracket(glob, start) {
  const negated = /[!^]/.test(glob[start + 1] ?? '');
  const first = start + (negated ? 2 : 1);
  let source = '';
  for (let i = first; i < glob.length; i++) {
    if (glob[i] === ']' && i > first) return { source: `(?!/)[${negated ? '^' : ''}${source}]`, end: i };
    const named = /^\[:([a-z]+):\]/.exec(glob.slice(i, i + 12));
    if (named) {
      if (!characterClasses[named[1]]) throw new Error('Unknown character class.');
      source += characterClasses[named[1]];
      i += named[0].length - 1;
    } else if (glob[i] === '\\' && i + 1 < glob.length) source += glob[++i].replace(/[\\\]^-]/, '\\$&');
    else source += glob[i].replace(/[\\\]^]/, '\\$&');
  }
}

/** `*` and `?` stay within one path segment. Gitignore patterns have no `{a,b}`. */
function globSource(glob, braces) {
  let source = '';
  // For each open brace, whether its alternatives begin a path segment.
  const open = [];
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      const start = i, segment = segmentAt(i);
      while (glob[i + 1] === '*') i++;
      const last = i + 1 === glob.length || (open.length > 0 && /[,}]/.test(glob[i + 1]));
      if (i === start + 1 && segment && glob[i + 1] === '/') { source += '(?:.*/)?'; i++; }
      else source += i === start + 1 && segment && last ? '.*' : '[^/]*';
    } else if (char === '?') source += '[^/]';
    else if (char === '[') {
      const found = bracket(glob, i);
      // Git never matches a pattern with an open bracket.
      if (!found && !braces) throw new Error('Unclosed bracket.');
      source += found?.source ?? '\\[';
      i = found?.end ?? i;
    } else if (braces && char === '{' && glob.indexOf('}', i) > 0) { open.push(segmentAt(i)); source += '(?:'; }
    else if (open.length && char === '}') { open.pop(); source += ')'; }
    else if (open.length && char === ',') source += '|';
    else source += (char === '\\' && i + 1 < glob.length ? glob[++i] : char).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  }
  return source;

  function segmentAt(i) {
    return i === 0 || glob[i - 1] === '/' || (open.length > 0 && /[{,]/.test(glob[i - 1]) && open.at(-1));
  }
}

/** Rules of the .gitignore and .ignore files in the current directory, last rule first. `directory` is its path in the project. */
function ignoreRules(directory, entries) {
  const rules = [];
  for (const name of ['.gitignore', '.ignore']) {
    if (entries && !entries.some(entry => entry.name === name)) continue;
    const text = readText(name, maxFile)?.text ?? '';
    for (let line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      // A longer pattern cannot name a path, and could be too large to compile.
      if (line.startsWith('#') || line.length > 4096) continue;
      line = line.replace(/(?<!\\) +$/, '');
      const negated = line.startsWith('!');
      if (negated) line = line.slice(1);
      if (!line) continue;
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
      try { if (rule.match.test(rule.anchored ? (directory ? path.slice(directory.length + 1) : path) : name)) return !rule.negated; }
      catch { /* The engine compiles a pattern when it is first used, and can find it too large then. */ }
    }
  }
  return false;
}

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
/**
 * Moves into a directory of the current one. The search opens only names in the current directory, so it stays in the project
 * even if another process replaces a parent with a link meanwhile. Returns false for something else than a directory.
 */
function enter(name) {
  const info = lstatSync(name);
  if (!info.isDirectory()) return false;
  process.chdir(name);
  if (!same(lstatSync('.'), info)) throw new Error('The project changed during the search. Try again.');
  return true;
}
function enterAll(names) {
  if (!names.every(enter)) throw new Error('Use a regular project path without symbolic or hard links.');
}

/** Whether something that is in the project could not be read. It may also be gone, or a link by now. */
function unreadable(error, name) {
  // Node cannot open a name that is not valid UTF-8.
  return ['EACCES', 'EPERM', 'EIO'].includes(error.code) || (error.code === 'ENOENT' && name.includes('\uFFFD'));
}
/** A path on one line. A name with a line break could pass for another result. */
function shown(path) {
  return path.replace(/[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** A regular file in the current directory without other links, or undefined. */
function readText(name, limit) {
  let file;
  try { file = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { return unreadable(error, name) ? { failed: true } : undefined; }
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1) return undefined;
    if (info.size > limit) return { large: true };
    const bytes = Buffer.allocUnsafe(info.size);
    const data = bytes.subarray(0, readSync(file, bytes, 0, info.size, 0));
    return { data, get text() { return data.toString('utf8'); } };
  } catch { return { failed: true }; }
  finally { closeSync(file); }
}

function excerpt(line, at) {
  let start = Math.max(0, Math.min(at - 80, line.length - 300)), end = Math.min(start + 300, line.length);
  if (/[\uDC00-\uDFFF]/.test(line[start])) start++;
  if (/[\uD800-\uDBFF]/.test(line[end - 1])) end--;
  // A slice would keep the text of the whole file in memory.
  return Buffer.from((start ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '')).toString();
}

function search({ mode, path = '.', pattern = '', glob = '', ignoreCase, skip, visibleOnly, seconds = 10 }) {
  const target = resolve(root, path);
  const base = relative(root, target).split(sep).join('/');
  const parts = base ? base.split('/') : [];
  if (parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git') || path.includes('\0')) {
    throw new Error('Choose a path inside the project, outside .git.');
  }
  // A search below the project root still follows the rules above it.
  const above = [];
  let named = false;
  for (const [depth, part] of parts.entries()) {
    if (depth === parts.length - 1) {
      const info = lstatSync(part);
      named = info.isFile() && info.nlink === 1;
      if (named) break;
    }
    if (mode !== 'ls') above.push(ignoreRules(parts.slice(0, depth).join('/')));
    enterAll([part]);
  }
  const lines = [];
  const full = () => lines.length > maxLines;
  const deadline = Date.now() + seconds * 1000;
  let stopped = false, skipped = 0;

  if (mode === 'ls') {
    if (named) throw new Error('Choose a directory.');
    for (const entry of entries()) {
      if (full()) break;
      const { name } = entry;
      if (name.toLowerCase() === '.git' || posix.join(base, name) === skip || (visibleOnly && name.startsWith('.') && name !== '.gitignore')) continue;
      if (entry.isDirectory() || entry.isFile()) lines.push(shown(name) + (entry.isDirectory() ? '/' : ''));
    }
    return finish('This directory is empty.');
  }

  const inverted = glob.startsWith('!');
  const wanted = glob.replace(/^!/, '').replace(/^\.\//, '');
  const byPath = glob.includes('/');
  const globs = wanted && new RegExp('^' + globSource(wanted, true) + '$', 's');
  const from = (named ? parts.slice(0, -1) : parts).map(part => part + '/').join('').length;
  const selected = (file, name) => !globs || globs.test(byPath ? file.slice(from) : name) !== inverted;

  const inline = pattern.startsWith('(?i)');
  const flags = (ignoreCase || inline ? 'i' : '') + (/\\p\{/i.test(pattern) ? 'u' : '');
  const source = inline ? pattern.slice(4) : pattern;
  const regex = new RegExp(source, flags);
  // Most searches look for plain words. Rule out files by their bytes before decoding them.
  const literal = !flags && !/[\\^$.*+?()[\]{}|]/.test(source) ? Buffer.from(source) : undefined;

  function entries() {
    return readdirSync('.', { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1);
  }
  function grep(file, name) {
    const found = readText(name, named ? maxNamedFile : maxFile);
    if (!found) return;
    if (found.failed) {
      if (named) throw new Error('This file could not be read.');
      skipped++;
      return;
    }
    if (found.large) {
      if (named) throw new Error('This file exceeds the 16 MiB search limit. Use bash to search it.');
      return;
    }
    const { data } = found;
    if (literal && !data.includes(literal)) return;
    if (data.includes(0)) {
      if (named) lines.push(shown(file) + ': [Binary content omitted.]');
      return;
    }
    const { text } = found;
    let count = 0;
    for (let start = 0, number = 1; start < text.length; number++) {
      if (number % 1000 === 0 && (stopped ||= Date.now() > deadline)) return;
      let end = text.indexOf('\n', start);
      if (end < 0) end = text.length;
      const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
      start = end + 1;
      const at = line.search(regex);
      if (at < 0) continue;
      if (++count > perFile) { lines.push(`${shown(file)}: [More than ${perFile} matching lines. Narrow the pattern.]`); return; }
      lines.push(`${shown(file)}:${number}:${excerpt(line, at)}`);
      if (full()) return;
    }
  }

  function walk(directory, stack) {
    const here = lstatSync('.'), list = entries();
    const rules = ignoreRules(directory, list);
    if (rules) stack = [...stack, rules];
    for (const entry of list) {
      if (full() || (stopped ||= Date.now() > deadline)) return;
      const { name } = entry, file = directory ? directory + '/' + name : name;
      const isDirectory = entry.isDirectory();
      if (name.startsWith('.') || file === skip || !(isDirectory || entry.isFile()) || ignored(stack, file, name, isDirectory)) continue;
      if (isDirectory) {
        let entered = false;
        try {
          entered = enter(name);
          if (entered) walk(file, stack);
        } catch (error) {
          if (!error.code) throw error;
          if (unreadable(error, name)) skipped++;
        }
        if (entered) back(directory, here);
      } else if (!selected(file, name)) continue;
      else if (mode === 'grep') grep(file, name);
      else {
        const found = lstatSync(name, { throwIfNoEntry: false });
        if (found?.nlink === 1) lines.push(shown(file));
        else if (!found && name.includes('\uFFFD')) skipped++;
      }
    }
  }
  /** Returns to a directory of the walk, also if the one below it has been moved or removed. */
  function back(directory, info) {
    try {
      process.chdir('..');
      if (same(lstatSync('.'), info)) return;
    } catch { /* Start again from the project root. */ }
    process.chdir(root);
    if (directory) enterAll(directory.split('/'));
    if (!same(lstatSync('.'), info)) throw new Error('The project changed during the search. Try again.');
  }
  if (named) {
    if (mode === 'grep') grep(base, parts.at(-1));
    else if (selected(base, parts.at(-1))) lines.push(shown(base));
  } else walk(base, above.filter(Boolean));
  return finish(named ? 'No matches.' : 'No matches. Hidden, ignored and large files were skipped.');

  /** Every notice fits on the last line, so that the limit on the output cannot cut one off. */
  function finish(empty) {
    const cut = lines.length > maxLines - (stopped || skipped ? 1 : 0);
    if (cut) lines.length = maxLines - 1;
    const notices = [
      cut && `Results truncated after ${maxLines - 1} lines. Narrow the path or pattern.`,
      stopped && !cut && `Stopped after ${seconds} seconds, before the end of the search. Narrow the path.`,
      skipped && `${skipped} ${skipped === 1 ? 'entry' : 'entries'} could not be read.`
    ].filter(Boolean).join(' ');
    return [lines.join('\n') || empty, notices].filter(Boolean).join('\n');
  }
}

try {
  const request = JSON.parse(process.argv[2] ?? readFileSync(0, 'utf8'));
  console.log(JSON.stringify({ text: search(request) }));
} catch (error) {
  const message = { ENOENT: 'Project path not found.', EACCES: 'This path could not be read.', EPERM: 'This path could not be read.' }[error.code] ?? error.message;
  console.log(JSON.stringify({ error: message.slice(0, 500) }));
}
