// Searches a project for the find, grep and ls tools. It runs on the machine that has the files, which needs only Node.
// Its parent enforces the final deadline, because a costly pattern can block this process.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';

let root = process.cwd();
/** Folders that hold Pilot's own data. A search neither enters nor reads them. */
let blocked = [];
// Pi cuts a result at 50 KiB, which must not cost it a notice at its end.
const maxLines = 200, perFile = 50, maxBytes = 48 * 1024;
// A browser picks from a list of names.
const maxNames = 10_000, maxNameBytes = 600 * 1024;
const maxFile = 2 * 1024 * 1024, maxNamedFile = 16 * 1024 * 1024, maxRules = 10_000;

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

/** `*` and `?` stay within one path segment. */
function globSource(glob, alternative = 0) {
  let source = '', star, directories;
  // Between two stars in a name, keep the first match. The next star can take
  // any extra characters. The same holds for `**/` and whole directories.
  // A lookahead captures that shortest match without allowing backtracking into it.
  function takeFirst(from, at) {
    if (from === undefined) return;
    const name = `s${alternative}_${at}`; // Brace alternatives share one RegExp.
    source = source.slice(0, from) + `(?=(?<${name}>${source.slice(from)}))\\k<${name}>`;
  }

  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      const start = i, segment = i === 0 || glob[i - 1] === '/';
      while (glob[i + 1] === '*') i++;
      if (i === start + 1 && segment && glob[i + 1] === '/') {
        takeFirst(directories, i);
        directories = source.length;
        star = undefined;
        source += '(?:.*?/)??';
        i++;
      } else if (i === start + 1 && segment && i + 1 === glob.length) source += '.*';
      else {
        takeFirst(star, i);
        star = source.length;
        source += '[^/]*?';
      }
    } else if (char === '/') { star = undefined; source += '/'; }
    else if (char === '?') source += '[^/]';
    else if (char === '[') {
      const found = bracket(glob, i);
      if (!found) throw new Error('This glob has a [ without its ].');
      source += found.source;
      i = found.end;
    } else source += (char === '\\' && i + 1 < glob.length ? glob[++i] : char).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  }
  return source;
}
/** Every glob that one with `{a,b}` stands for. Gitignore patterns have no braces. */
function alternatives(glob) {
  let depth = 0, start = 0;
  const parts = [];
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '\\') i++;
    else if (char === '{' && depth++ === 0) { parts.push(glob.slice(0, i)); start = i + 1; }
    else if (depth === 1 && (char === ',' || char === '}')) {
      parts.push(glob.slice(start, i));
      start = i + 1;
      if (char === '}') {
        const [before, ...options] = parts, after = alternatives(glob.slice(start)), choices = options.flatMap(alternatives);
        if (choices.length * after.length > 1000) throw new Error('This glob has too many alternatives.');
        return choices.flatMap(choice => after.map(rest => before + choice + rest));
      }
    } else if (char === '}' && depth) depth--;
  }
  return [glob];
}

/** Rules of the .gitignore and .ignore files in the current directory, last rule first. `directory` is its path in the project. */
function ignoreRules(directory, entries, failed) {
  const rules = [];
  for (const name of ['.gitignore', '.ignore']) {
    if (entries && !entries.some(entry => entry.name === name)) continue;
    const found = readText(name, maxFile);
    if (found?.failed) failed();
    const text = found?.text ?? '';
    for (let line of text.split(/\r?\n/)) {
      // A longer pattern cannot name a path, and could be too large to compile.
      if (line.startsWith('#') || line.length > 4096) continue;
      line = line.replace(/(?<!\\) +$/, '');
      const negated = line.startsWith('!');
      if (negated) line = line.slice(1);
      if (!line) continue;
      if (rules.length === maxRules) { failed(); break; }
      const directoryOnly = line.endsWith('/');
      if (directoryOnly) line = line.slice(0, -1);
      const anchored = line.includes('/');
      try { rules.push({ negated, directoryOnly, anchored, match: new RegExp('^' + globSource(line.replace(/^\//, '')) + '$', 's') }); }
      catch { /* Git also skips a pattern that it cannot read. */ }
    }
  }
  return rules.length ? { directory, rules: rules.reverse() } : undefined;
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
 * even if another process replaces a parent with a link meanwhile. Returns false for something else than a directory, and
 * for a blocked one.
 */
function enter(name) {
  const info = lstatSync(name);
  if (!info.isDirectory() || blocked.some(folder => same(folder, info))) return false;
  process.chdir(name);
  if (!same(lstatSync('.'), info)) throw new Error('The project changed during the search. Try again.');
  return true;
}
function enterAll(names) {
  if (!names.every(enter)) throw new Error('Use a regular project path without symbolic or hard links.');
}
/**
 * Why a search cannot enter `name`. A link can lead anywhere, so the caller has to name that place. Only tools on this
 * machine can leave the project.
 */
function refusal(name, rest, outside, local) {
  const info = lstatSync(name);
  if (info.isSymbolicLink()) {
    const place = posix.join(realpathSync(name), ...rest), inside = relative(root, place);
    const escapes = inside === '..' || inside.startsWith('../');
    if (escapes && !local) return new Error('This path contains a symbolic link that leads out of the project.');
    return new Error('This path contains a symbolic link. Use the real path instead: ' + (outside || escapes ? place : inside || '.'));
  }
  if (blocked.some(folder => same(folder, info))) return new Error('This folder holds Pilot’s own data. File tools cannot use it.');
  return new Error('Use a regular file or directory without hard links.');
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
    return { data, get text() { return data.toString('utf8').replace(/^\uFEFF/, ''); } };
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

function search({ mode, path = '.', pattern = '', glob = '', ignoreCase, filesOnly, context = 0, skip, visibleOnly, seconds = 10, outside = false, blocked: folders }) {
  blocked = (folders ?? []).map(folder => statSync(folder));
  // The path of a call outside the project is absolute. Follow it from the top of the file system.
  if (outside) process.chdir(root = '/');
  const label = file => shown(outside ? '/' + file : file);
  const target = resolve(root, path);
  const base = relative(root, target).split(sep).join('/');
  const parts = base ? base.split('/') : [];
  if (parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git') || path.includes('\0')) {
    throw new Error(outside ? 'Choose a path outside .git.' : 'Choose a path inside the project, outside .git.');
  }
  // A search below the project root still follows the rules above it.
  const above = [];
  let named = false, stopped = false, unread = 0;
  const failed = () => { unread++; };
  // Outside the project, only the rules of the innermost repository apply, not those of a home folder around it.
  let repository = !outside;
  function checkRepository() {
    if (!outside || !lstatSync('.git', { throwIfNoEntry: false })) return;
    above.length = 0;
    repository = true;
  }
  for (const [depth, part] of parts.entries()) {
    checkRepository();
    if (depth === parts.length - 1) {
      const info = lstatSync(part);
      named = info.isFile() && info.nlink === 1;
      if (named) break;
    }
    if (mode !== 'ls' && repository) above.push(ignoreRules(parts.slice(0, depth).join('/'), undefined, failed));
    if (!enter(part)) throw refusal(part, parts.slice(depth + 1), outside, !!folders);
  }
  if (!named) checkRepository();
  const lines = [], names = mode === 'names';
  let size = 0;
  const full = () => lines.length > (names ? maxNames : maxLines) || size > (names ? maxNameBytes : maxBytes);
  const add = line => { size += Buffer.byteLength(line) + 1; lines.push(line); };
  const deadline = Date.now() + seconds * 1000;

  if (mode === 'ls') {
    if (named) throw new Error('Choose a directory.');
    let omitted = false;
    for (const entry of entries()) {
      if (full()) break;
      const { name } = entry;
      if (name.toLowerCase() === '.git' || posix.join(base, name) === skip || (visibleOnly && name.startsWith('.') && name !== '.gitignore')) continue;
      if (entry.isDirectory() || entry.isFile()) add(shown(name) + (entry.isDirectory() ? '/' : ''));
      else omitted = true;
    }
    if (omitted) add('[Symbolic links or special files omitted.]');
    return finish('No files or directories to show.');
  }

  const inverted = glob.startsWith('!');
  const wanted = glob.replace(/^!/, '').replace(/^\.\//, '');
  const byPath = glob.includes('/');
  const globs = wanted && new RegExp('^(?:' + alternatives(wanted).map(globSource).join('|') + ')$', 'su');
  const from = (named ? parts.slice(0, -1) : parts).map(part => part + '/').join('').length;
  const selected = (file, name) => !globs || globs.test(byPath ? file.slice(from) : name) !== inverted;

  if (names) {
    walk(base, []);
    return { files: lines.slice(0, maxNames), ...((full() || stopped) && { truncated: true }) };
  }

  const inline = pattern.startsWith('(?i)');
  const flags = (ignoreCase || inline ? 'i' : '') + (/\\p\{/i.test(pattern) ? 'u' : '');
  const source = inline ? pattern.slice(4) : pattern;
  if (source.startsWith('*')) throw new Error('Use a JavaScript regular expression for grep pattern. Put file patterns such as *.ts in glob.');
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
      failed();
      return;
    }
    if (found.large) {
      if (named) throw new Error('This file exceeds the 16 MiB search limit. Use bash to search it.');
      return;
    }
    const { data } = found;
    if (data.includes(0)) {
      if (named) add(label(file) + ': [Binary content omitted.]');
      return;
    }
    if (literal && !data.includes(literal)) return;
    const { text } = found;
    let count = 0, through = 0;
    const before = [];
    function emit(number, line, at = -1) {
      if (++count > perFile) {
        add(`${label(file)}: [More than ${perFile} ${context ? 'result' : 'matching'} lines. Narrow the pattern.]`);
        return true;
      }
      const sep = at < 0 ? '-' : ':';
      add(`${label(file)}${sep}${number}${sep}${excerpt(line, at)}`);
      return full();
    }
    for (let start = 0, number = 1; start < text.length; number++) {
      if (number % 1000 === 0 && (stopped ||= Date.now() > deadline)) return;
      let end = text.indexOf('\n', start);
      if (end < 0) end = text.length;
      const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
      start = end + 1;
      const at = line.search(regex);
      if (at >= 0) {
        if (filesOnly) return add(label(file));
        through = number + context;
      } else if (number > through) {
        if (context) {
          if (before.length === context) before.shift();
          before.push(line);
        }
        continue;
      }
      // Only queue lines not already printed as context for a previous match.
      while (before.length) if (emit(number - before.length, before.shift())) return;
      if (emit(number, line, at)) return;
    }
  }

  /** Has the letters of the pattern in this order. Names that a message can’t show are left out. */
  function mentioned(file) {
    const path = file.toLowerCase();
    let at = -1;
    return !/[\p{Cc}\p{Cf}\uFFFD]/u.test(file) && Array.from(pattern.toLowerCase()).every(letter => (at = path.indexOf(letter, at + 1)) >= 0);
  }
  function walk(directory, stack) {
    const here = lstatSync('.'), list = entries();
    const rules = ignoreRules(directory, list, failed);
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
          if (unreadable(error, name)) failed();
        }
        if (entered) back(directory, here);
      } else if (!selected(file, name)) continue;
      else if (mode === 'grep') grep(file, name);
      else {
        const found = lstatSync(name, { throwIfNoEntry: false });
        if (found?.nlink === 1) { if (!names) add(label(file)); else if (mentioned(file)) add(file); }
        else if (!found && name.includes('\uFFFD')) failed();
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
  if (!named) walk(base, above.filter(Boolean));
  else if (selected(base, parts.at(-1))) {
    if (mode === 'grep') grep(base, parts.at(-1));
    else add(label(base));
  }
  return finish(named ? 'No matches.' : mode === 'find' ? 'No matches. Hidden and ignored files were skipped.'
    : 'No matches. Hidden, ignored and large files were skipped.');

  /** Every notice fits on the last line, so that the limit on the output cannot cut one off. */
  function finish(empty) {
    const cut = full() || (lines.length === maxLines && (stopped || unread));
    while (cut && (lines.length >= maxLines || size > maxBytes)) size -= Buffer.byteLength(lines.pop()) + 1;
    const notices = [
      cut && `Results truncated after ${lines.length} lines. ${mode === 'ls' ? 'Use find with a pattern' : 'Narrow the path or pattern'}.`,
      stopped && !cut && `Stopped after ${seconds} seconds, before the end of the search. Narrow the path.`,
      unread && `${unread} ${unread === 1 ? 'entry' : 'entries'} could not be read.`
    ].filter(Boolean).join(' ');
    return [lines.join('\n') || empty, notices].filter(Boolean).join('\n');
  }
}

try {
  const request = JSON.parse(process.argv[2] ?? readFileSync(0, 'utf8'));
  const result = search(request);
  console.log(JSON.stringify(typeof result === 'string' ? { text: result } : result));
} catch (error) {
  const message = { ENOENT: 'Project path not found.', EACCES: 'This path could not be read.', EPERM: 'This path could not be read.' }[error.code] ?? error.message;
  console.log(JSON.stringify({ error: message.slice(0, 500) }));
}
