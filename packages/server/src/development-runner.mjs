// Run by Node on the selected machine. The open input stream is the foreground command's lease.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { access, lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { constants as os, tmpdir, userInfo } from 'node:os';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function run(request) {
  const { user, directory, identity, operation } = request;
  if (process.getuid() === 0 || process.geteuid() === 0 || userInfo().username !== user) throw new Error('Unexpected development account.');
  const machine = request.localMachineId ?? (await readFile('/etc/machine-id', 'utf8')).trim();
  if (!machine) throw new Error('The development machine has no machine ID.');
  async function identify(path, from = path) {
    const root = await realpath(from);
    const info = await stat(from, { bigint: true });
    if (path !== root || !info.isDirectory()) throw new Error('Use a canonical development directory.');
    return [machine, process.getuid(), root, String(info.dev), String(info.ino), String(info.birthtimeNs)].join(':');
  }
  const actual = await identify(directory).catch(error => {
    if (operation === 'inspect') throw error;
    return undefined;
  });
  if (operation === 'inspect') {
    await access(directory, constants.W_OK | constants.X_OK);
    await access('/bin/bash', constants.X_OK);
    console.log(JSON.stringify({ identity: actual, machine, uid: process.getuid() }));
    return;
  }
  function changedDirectory() {
    console.error('The development account or directory changed. Select the new project in a new chat.');
    process.exitCode = 254; // The caller verifies this status separately from Bash output.
  }
  if (!actual || identity !== actual) return changedDirectory();
  if (operation === 'listProjects' || operation === 'openProject') {
    const names = new RegExp(request.namePattern);
    const parent = request.nested ? resolve(directory, '.pilot-projects') : directory;
    async function openDirectory(path) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST' || !(await lstat(path)).isDirectory()) throw error; }
      return identify(path);
    }
    if (request.nested) {
      if (operation === 'openProject') await openDirectory(parent);
      else try {
        await identify(parent);
        await access(parent, constants.W_OK | constants.X_OK);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        console.log('{"folders":[],"projects":[]}');
        return;
      }
    }
    if (operation === 'openProject') {
      if (typeof request.name !== 'string' || !names.test(request.name)) throw new Error('Invalid project name.');
      const path = resolve(parent, request.name);
      try {
        const identity = await openDirectory(path);
        await access(path, constants.X_OK);
        console.log(JSON.stringify({ id: request.name, directory: path, identity }));
      } catch (error) {
        if (error.code === 'EACCES') return console.log(JSON.stringify({ denied: true }));
        if (error.code !== 'EEXIST') throw error;
        // A regular file or symlink already owns this name.
        console.log(JSON.stringify({ conflict: true }));
      }
    } else {
      const projects = [];
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !names.test(entry.name)) continue;
        const path = resolve(parent, entry.name);
        try { projects.push({ id: entry.name, directory: path, identity: await identify(path) }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      // One stalled mount must leave the other folders and built-in projects available.
      const saved = Object.entries(request.folders ?? {});
      const folders = saved.map(([id]) => ({ id, error: 'Timed out opening this folder.' }));
      const checked = Promise.all(saved.map(async ([id, directory], i) => {
        try {
          const identity = await identify(directory);
          await access(directory, constants.W_OK | constants.X_OK);
          folders[i] = { id, directory, identity };
        } catch (error) { folders[i].error = error.message; }
      }));
      const finished = await Promise.race([checked, delay(request.timeout * 1000, null, { ref: false })]);
      const result = JSON.stringify({ folders, projects });
      if (finished) console.log(result);
      // Flush the partial list before exiting with pending filesystem calls.
      else process.stdout.write(result + '\n', () => process.exit(0));
    }
    return;
  }
  const cwd = await realpath(resolve(directory, request.cwd ?? '.'));
  const rel = relative(directory, cwd);
  // On the Pilot machine, Bash can use the whole account, and its approval shows the directory.
  if (!(request.outside && ['bash', 'background'].includes(operation)) && (rel === '..' || rel.startsWith('../') || isAbsolute(rel))) throw new Error('Choose a working directory inside the selected project.');
  process.chdir(cwd);
  // Verify from the pinned directory; spawning by path could reopen a replacement.
  if (identity !== await identify(directory, relative(cwd, directory) || '.').catch(() => undefined)) {
    return changedDirectory();
  }
  if (process.stdin.readableEnded || process.stdin.destroyed) return;
  if (operation === 'probeGit') {
    const repo = lstatSync('.git', { throwIfNoEntry: false });
    return console.log(JSON.stringify({ files: [], omitted: false, noGit: repo ? undefined : true }));
  }
  if (operation === 'read' || operation === 'change') {
    // A local runner already owns a pinned cwd for this one request.
    process.stdin.once('end', () => process.exit(1));
    setTimeout(() => process.exit(124), request.timeout * 1000).unref();
    const { runProjectFile } = await import('./project-files.mjs');
    return runProjectFile(operation === 'read' ? { path: request.file.path, outside: request.file.outside, blocked: request.file.blocked } : request.file);
  }
  if (operation === 'background') {
    const { worker, directory, lifetime } = request.job;
    const supervisor = spawn(process.execPath, [worker, directory, String(lifetime), request.command],
      { detached: true, stdio: 'ignore' });
    await once(supervisor, 'spawn');
    supervisor.unref();
    return;
  }
  const file = operation === 'file';
  // A cancelled worker gets SIGKILL, so its parent owns cleanup.
  const scratch = request.scratch ? mkdtempSync(join(tmpdir(), 'pilot-worker-')) : undefined;
  if (scratch) process.env.TMPDIR = scratch;
  const child = file
    ? spawn(process.execPath, ['--input-type=module', '-e', request.worker], { detached: true, stdio: ['pipe', 'inherit', 'inherit'] })
    : spawn('/bin/bash', ['--noprofile', '--norc', '-c', request.command], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  if (file) {
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request.file));
  }
  function cancel() {
    if (!child.pid) return;
    // macOS answers EPERM while every process left in the group has ended but is not reaped yet.
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (!['ESRCH', 'EPERM'].includes(error.code)) throw error; }
  }
  let expired = false;
  process.stdin.once('end', cancel);
  process.once('SIGHUP', cancel);
  process.once('SIGTERM', cancel);
  const timeout = setTimeout(() => { expired = true; cancel(); }, request.timeout * 1000);
  try {
    const [code, signal] = await once(child, 'exit');
    if (expired) console.error(`Development command timed out after ${request.timeout} second${request.timeout === 1 ? '' : 's'}.`);
    // OpenSSH reports a lost connection as 255. A command's own 255 travels as 250, which programs hardly use.
    process.exitCode = expired ? 124 : code === 255 && request.ssh ? 250 : code ?? 128 + os.signals[signal];
  } finally {
    clearTimeout(timeout);
    cancel(); // Background services belong to Docker or the user's service manager.
    process.stdin.off('end', cancel);
    process.off('SIGHUP', cancel);
    process.off('SIGTERM', cancel);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function receive(chunk) {
  input += chunk;
  if (!input.endsWith('\n')) return;
  process.stdin.off('data', receive);
  Promise.resolve().then(() => run(JSON.parse(input))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  }).finally(() => process.stdin.destroy());
});
