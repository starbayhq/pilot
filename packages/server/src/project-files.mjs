import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const limit = 512 * 1024;
let root = process.cwd();
// Set for an absolute path outside the project, which this worker then follows from the top of the file system.
let outside = false;
/** Whether this is the computer that Pilot runs on. */
let local = false;
/** Folders that hold Pilot's own data. */
let blocked = [];

/** A link can lead anywhere, so the caller has to name the place it leads to. Only tools on this machine can leave the project. */
async function linkError(part, rest) {
  const place = join(await realpath(part), ...rest), inside = relative(root, place);
  const escapes = inside === '..' || inside.startsWith('../');
  if (escapes && !local) return new Error('This path contains a symbolic link that leads out of the project.');
  return new Error('This path contains a symbolic link. Use the real path instead: ' + (outside || escapes ? place : inside || '.'));
}

async function projectFile(path, createParents = false) {
  const target = resolve(root, path);
  const parts = relative(root, target).split(sep);
  if (!path.trim() || path.includes('\0') || !parts[0] || parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git')) {
    throw new Error(outside ? 'Choose a file outside .git.' : 'Choose a file inside the project, outside .git.');
  }
  // Each request has its own process. Pin each existing parent as its cwd
  // before resolving the next component, even if another process renames it.
  for (const [i, part] of parts.slice(0, -1).entries()) {
    if (createParents) await mkdir(part).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(part);
    if (info.isSymbolicLink()) throw await linkError(part, parts.slice(i + 1));
    if (blocked.some(folder => folder.dev === info.dev && folder.ino === info.ino)) throw new Error('This folder holds Pilot’s own data. File tools cannot use it.');
    if (!info.isDirectory()) throw new Error('This path leads through something that is not a directory.');
    process.chdir(part);
    const pinned = await lstat('.');
    if (pinned.dev !== info.dev || pinned.ino !== info.ino) throw new Error('Project directory changed during the operation.');
  }
  const name = parts.at(-1);
  if ((await lstat(name).catch(missing))?.isSymbolicLink()) throw await linkError(name, []);
  return name;
}

function requireRegularFile(info) {
  if (info.isDirectory()) throw new Error('This path is a directory. Use ls or supply a file name.');
  if (!info.isFile()) throw new Error('Use a regular project file.');
  if (info.nlink !== 1) throw new Error('This file has more than one name (hard links). Use bash to read it.');
}

// An edit can quote both the entire input and output. JSON control escapes
// use up to six bytes per source byte. Allow room for paths and batch metadata.
const editLimit = 2 * 6 * limit + 64 * 1024;
async function request(input) {
  let size = 0;
  if (input) size = Buffer.byteLength(JSON.stringify(input));
  else {
    const chunks = [];
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > editLimit) throw new Error('The project file request is too large.');
      chunks.push(chunk);
    }
    input = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  }
  const { path, content, edits, state, expected, rules, skills } = input;
  outside = input.outside === true;
  if (outside) process.chdir(root = '/');
  local = !!input.blocked;
  blocked = await Promise.all((input.blocked ?? []).map(folder => stat(folder)));
  if (size > (edits || content !== undefined ? editLimit : 2 * limit)) throw new Error('The project file request is too large.');
  if (typeof path !== 'string' || !['string', 'undefined'].includes(typeof content)) throw new Error('Invalid project file request.');
  if (edits !== undefined && (content !== undefined || !Array.isArray(edits) || !edits.length ||
    edits.some(e => typeof e?.oldText !== 'string' || typeof e.newText !== 'string'))) throw new Error('Invalid project edits.');
  return { path, content, edits, state, expected, rules, skills };
}

// Every range refers to the original file. Reject an ambiguous batch before staging a write.
function editFile(bytes, edits, hidden) {
  let original;
  try { original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error('Binary or non-UTF-8 data. Use a UTF-8 text file.'); }
  if (bytes.includes(0)) throw new Error('Binary or non-UTF-8 data. Use a UTF-8 text file.');
  const crlf = original.includes('\r');
  if (crlf && /\r(?!\n)|(?<!\r)\n/.test(original)) {
    throw new Error('Mixed line endings or standalone CR. Use a byte-preserving edit in bash.');
  }
  const literal = value => {
    if (/[\0\p{Cs}]|\r(?!\n)/u.test(value)) throw new Error('Use complete Unicode text, no NUL and only LF or CRLF newlines.');
    return crlf ? value.replace(/(?<!\r)\n/g, '\r\n') : value.replaceAll('\r\n', '\n');
  };
  const start = original.startsWith('\uFEFF') ? 1 : 0;
  function lineAt(content, at) {
    let line = 1;
    for (let j = 0; j < at; j++) if (content[j] === '\n') line++;
    return line;
  }
  const matches = edits.map(({ oldText, newText }, i) => {
    const text = literal(oldText);
    if (!text) throw new Error('edits['+i+'].oldText must not be empty.');
    const index = original.indexOf(text, start);
    if (index < 0) {
      // A near match can guide the next read, never a write.
      const eol = crlf ? '\r\n' : '\n';
      if (text !== eol && text.endsWith(eol) && !original.endsWith(eol) && original.endsWith(text.slice(0, -eol.length))) {
        throw new Error('No changes made. The file has no final newline. Remove it from edits['+i+'].oldText and retry.');
      }
      const key = s => s.normalize('NFC').replace(/[^\p{L}\p{N}\n]+/gu, '');
      const want = key(text);
      const content = want.trim() ? key(original) : '';
      const at = content ? content.indexOf(want) : -1;
      let hint = ' Read the file and retry.';
      if (at >= 0) {
        const line = lineAt(content, at), count = text.slice(0, text.endsWith(eol) ? -eol.length : undefined).split(eol).length;
        const found = original.slice(start).split(eol, line - 1 + count).slice(line - 1).join('\n');
        // Nobody has approved reading a hidden file. Show only what the model already knows.
        hint = content.indexOf(want, at + 1) < 0 && found.length <= 4000 && (!hidden || key(found) === want.trim())
          ? (count > 1 ? ' Lines ' + line + ' to ' + (line - 1 + count) + ' are:\n' : ' Line ' + line + ' is:\n') + found
          : ' Possible match at line ' + line + '.' + hint;
      }
      throw new Error('No changes made. edits['+i+'].oldText must match the original file exactly, including whitespace.' + hint);
    }
    const second = original.indexOf(text, index + 1);
    if (second !== -1) {
      const firstLine = lineAt(original, index), secondLine = lineAt(original, second);
      const where = firstLine === secondLine ? 'line ' + firstLine : 'lines ' + firstLine + ' and ' + secondLine;
      throw new Error('edits['+i+'].oldText must be unique. First two matches on ' + where + '. Include more context.');
    }
    return { index, end: index + text.length, replacement: literal(newText) };
  });
  let cursor = 0, result = '';
  for (const { index, end, replacement } of matches.sort((a, b) => a.index - b.index)) {
    if (index < cursor) throw new Error('Edits overlap. Combine them in a single replacement.');
    result += original.slice(cursor, index) + replacement;
    cursor = end;
  }
  result += original.slice(cursor);
  if (result === original) throw new Error('The edits made no changes.');
  return Buffer.from(result);
}

function unchanged(before, after) {
  return after && before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs && before.size === after.size;
}

async function read(target) {
  requireRegularFile(await lstat(target));
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireRegularFile(info);
    if (info.size > limit) throw new Error('This file exceeds the 512 KiB file-tool limit. Use bash to work with it or publish a smaller file.');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size || !unchanged(info, await file.stat())) throw new Error('Project file changed during the read.');
    return { bytes: bytes.subarray(0, info.size), info };
  } finally { await file.close(); }
}

const missing = error => { if (error.code !== 'ENOENT') throw error; };

// What unchanged() compares, or null for no file. All values come from this machine, so its clock does not matter.
async function currentState(path) {
  const info = await projectFile(path).then(target => lstat(target)).catch(missing);
  if (!info) return null;
  requireRegularFile(info);
  const { dev, ino, ctimeMs, size } = info;
  return { dev, ino, ctimeMs, size };
}

/** The rules of a project. CLAUDE.md counts if AGENTS.md is missing or a link, usually to CLAUDE.md. Both use the same guarded read. */
async function readRules(path) {
  const link = await lstat(path).then(info => info.isSymbolicLink(), () => false);
  const first = link ? undefined : await read(path).catch(missing);
  const { bytes } = first ?? await read('CLAUDE.md').catch(error => {
    throw link && error.code === 'ENOENT' ? new Error('AGENTS.md is a link, and there is no CLAUDE.md.') : error;
  });
  return { data: bytes.toString('base64'), ...(!first && { fallback: true }) };
}

/** The start of each `<folder>/<name>/SKILL.md`. Like every project file, a skill behind a link is refused, and so left out. */
async function findSkills({ folders, limit }) {
  const top = await lstat('.'), found = [];
  async function visit(path, use) {
    try { return await use(await projectFile(path)); }
    catch { /* A project can lack the folder, and have other things in it. */ }
    finally {
      process.chdir(root);
      const { dev, ino } = await lstat('.');
      if (dev !== top.dev || ino !== top.ino) throw new Error('Project directory changed during the operation.');
    }
  }
  for (const folder of folders) {
    const names = await visit(folder + '/SKILL.md', () => readdir('.')) ?? [];
    for (const name of names.sort().slice(0, 200)) {
      const path = `${folder}/${name}/SKILL.md`, file = await visit(path, read);
      if (file && found.push({ path, start: file.bytes.subarray(0, 4096).toString('base64') }) === limit) return found;
    }
  }
  return found;
}

async function perform(input) {
  const { path, content, edits, state, expected, rules, skills } = await request(input);
  if (state) {
    console.log(JSON.stringify({ state: await currentState(path) }));
    return;
  }
  if (rules) {
    const file = await readRules(path).catch(failure);
    console.log(JSON.stringify({ ...file, ...(skills && { skills: await findSkills(skills) }) }));
    return;
  }
  const target = await projectFile(path, content !== undefined);
  let bytes, original;
  if (content === undefined) {
    const file = await read(target);
    if (!edits) {
      console.log(JSON.stringify({ data: file.bytes.toString('base64'), mtimeMs: file.info.mtimeMs }));
      return;
    }
    original = file.info;
    bytes = editFile(file.bytes, edits, path.split('/').some(part => part.startsWith('.') && !/^\.\.?$/.test(part)));
  } else bytes = Buffer.from(content);

  if (bytes.length > limit) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
  const stage = await mkdtemp('.pilot-write-');
  try {
    const file = join(stage, 'file');
    await writeFile(file, bytes, { mode: 0o600 });
    // For edits, do all staging before the last check on the original.
    if (original) await chmod(file, original.mode & 0o777);
    const previous = await lstat(target).catch(missing);
    if (expected === null ? previous : expected && !unchanged(expected, previous)) {
      throw new Error('This file changed while the write waited for approval. Nothing was written. Read the file and retry.');
    }
    if (original && !unchanged(original, previous)) throw new Error('The file changed during the edit. Read it and retry.');
    if (previous) {
      requireRegularFile(previous);
      // The rename would replace even a file that Pilot may not write.
      await access(target, constants.W_OK);
      if (!original) await chmod(file, previous.mode & 0o777);
    }
    await rename(file, target);
  } finally { await rm(stage, { recursive: true, force: true }); }
  console.log('{}');
}

function failure(error) {
  // The folder of a staged write has a name that means nothing outside this file.
  const readOnly = /^mkd/.test(error.syscall) && ['EACCES', 'EROFS'].includes(error.code);
  return error.code === 'ENOENT' ? { error: 'Project file not found.', code: 'not_found' }
    : { error: readOnly ? 'Pilot cannot write to this project folder. Check its permissions and that it is not mounted read-only.' : error.message };
}

export async function runProjectFile(input) {
  try { await perform(input); }
  catch (error) { console.log(JSON.stringify(failure(error))); }
}

// Older Node versions in Docker and on SSH may lack import.meta.main.
if (import.meta.main !== false) await runProjectFile();
