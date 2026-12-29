import { execFile, spawn } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { locks } from 'node:worker_threads';
import type { Context } from '@earendil-works/chord/context';
import { defineTool } from '@earendil-works/pi-durable';
import type { ShellExecOptions } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { cloneDefinition, projectShell } from './project-tool-definitions.ts';
import { withWorkspaceToolTime } from '@starbayhq/pilot-core';
import { changesFile, projectCoding } from './project-coding.ts';
import { searchTimeout, searchWorker } from './coding-search.ts';
import { changesWorker, waitForWorker } from './project-worker.ts';

const exec = promisify(execFile);
const workspace = '/workspace';
const label = 'pilot.project';
// Docker Desktop can take several seconds to leave Resource Saver.
const dockerTimeout = 60_000;
const cloneTimeoutSeconds = 3600;
// Bash checks the working directory, then runs the command exactly as `bash -c` would.
const enter = `[ -d "$1" ] || { printf 'No such project directory: %s\\n' "$1" >&2; exit 2; }; cd -P -- "$1" || exit; unset OLDPWD; exec /bin/bash --noprofile --norc -c "$2"`;
export type ProjectShellConfig = { image: string; volume: string; allow_git_clone?: boolean };
type Attached = { exitCode: number; timedOut?: boolean };

async function docker(args: readonly string[], action: string, signal?: AbortSignal) {
  try {
    const { stdout } = await exec('docker', args, { signal, timeout: dockerTimeout, maxBuffer: 1024 * 1024, windowsHide: true });
    return stdout.trim();
  } catch (error) {
    signal?.throwIfAborted();
    const { code, killed, signal: ended, stderr } = error as { code?: unknown; killed?: boolean; signal?: string; stderr?: string };
    throw new Error(`Could not ${action}: ${code === 'ENOENT' ? 'the docker command is not on PATH.'
      : typeof code === 'string' ? `${(error as Error).message}.`
      : killed ? `Docker did not respond within ${dockerTimeout / 1000} seconds.`
      : stderr?.trim().slice(0, 1000) || (typeof code === 'number' ? `docker exited with code ${code}.` : `docker was stopped by ${ended}.`)}`);
  }
}

// Each argument reaches the container's execve, which caps one at 128 KiB. Windows caps Docker's whole command line.
function tooLong(args: readonly string[]) {
  if (process.platform !== 'win32') return args.some(arg => Buffer.byteLength(arg) >= 128 * 1024);
  return args.reduce((length, arg) => length + arg.length + 3 + (arg.match(/["\\]/g)?.length ?? 0), 0) > 32_000;
}

// `docker start --attach --interactive` with the request on stdin, keeping bounded output.
async function send(name: string, input: string, timeoutMs: number, signal?: AbortSignal) {
  const child = spawn('docker', ['start', '--attach', '--interactive', name], { windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => { if (stdout.length <= 2 * 1024 * 1024) stdout += text; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { if (stderr.length <= 16 * 1024) stderr += text; });
  const closed = waitForWorker(child, timeoutMs, signal);
  child.stdin.end(input);
  const { code, ended, timedOut } = await closed.catch(error => {
    throw new Error(`Could not run the isolated project container: ${error.message}.`);
  });
  return { exitCode: code ?? 128 + (ended ? constants.signals[ended] : 0), timedOut, stdout, stderr };
}

export async function createProjectTools({ image, volume, allow_git_clone: allowClone = false }: ProjectShellConfig,
  lifecycle: { unavailable?(error: Error): void } = {}) {
  function unavailable(error: Error): never {
    lifecycle.unavailable?.(error);
    throw error;
  }
  async function removeLeftovers(signal?: AbortSignal) {
    const list = () => docker(['ps', '--all', '--quiet', '--filter', `label=${label}=${volume}`], 'list project containers', signal);
    const ids = (await list()).split(/\s+/).filter(Boolean);
    if (!ids.length) return;
    await docker(['rm', '--force', '--volumes', ...ids], 'remove earlier project containers', signal).catch(async error => {
      if (await list()) throw error;
    });
  }
  async function checkVolume(signal?: AbortSignal) {
    const info = JSON.parse(await docker(['volume', 'inspect', '--format', '{{json .}}', volume], `inspect the Docker project volume ${volume}`, signal)
      .catch((error: Error) => {
        if (/no such volume/i.test(error.message)) unavailable(error);
        throw error;
      }));
    if (info.Name !== volume || info.Driver !== 'local' || info.Scope !== 'local' || Object.keys(info.Options ?? {}).length) {
      unavailable(new Error(`The Docker project volume ${volume} must be a plain local volume without driver options or host binds.`));
    }
    if (typeof info.CreatedAt !== 'string' || !info.CreatedAt) unavailable(new Error(`The Docker project volume ${volume} has no creation timestamp.`));
    return info.CreatedAt;
  }
  const [engine, projectVolume, projectImage] = await Promise.allSettled([
    docker(['info', '--format', '{{.NCPU}}'], 'reach the Docker engine'),
    checkVolume(),
    docker(['image', 'inspect', '--format', '{{.Os}} {{.Id}}', image], `inspect the project image ${image}`)
  ]);
  if (engine.status === 'rejected') throw engine.reason;
  if (projectVolume.status === 'rejected') throw projectVolume.reason;
  if (projectImage.status === 'rejected') throw projectImage.reason;
  const engineCpus = Number(engine.value);
  // Docker rejects a CPU limit above the engine's CPU count.
  const cpus = Math.min(2, Number.isSafeInteger(engineCpus) && engineCpus > 0 ? engineCpus : 1);
  const createdAt = projectVolume.value;
  const [os, imageId] = projectImage.value.split(' ');
  if (os !== 'linux') throw new Error(`The project image ${image} is not a Linux image.`);
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId ?? '')) throw new Error(`Docker reported an unexpected ID for the project image ${image}.`);
  // Enabling network clones changes the scope, so it requires a fresh grant.
  const identity = [imageId, volume, createdAt];
  if (allowClone) identity.push('git_clone');
  const scope = hash('sha256', JSON.stringify(identity));
  const source = await readFile(new URL('../src/project-files.mjs', import.meta.url), 'utf8');
  const searchSource = await readFile(searchWorker, 'utf8');
  const cloneStageSource = allowClone ? await readFile(new URL('../src/clone-stage.mjs', import.meta.url), 'utf8') : '';
  const environment = new NodeExecutionEnv({ cwd: process.cwd() });

  // All calls share this backend’s volume. The lock queues them in order and drops canceled waiters.
  const volumeLock = randomUUID();
  function exclusive<T>(ctx: Context, operation: () => Promise<T>) {
    return locks.request(volumeLock, { signal: ctx.abortSignal }, operation);
  }

  const createArgs = (name: string, timeout: number, command: readonly string[], interactive: boolean, cloneStage?: string) => [
    'create', '--name', name, '--label', `${label}=${volume}`, ...(interactive ? ['--interactive'] : []),
    '--rm', '--pull=never', '--init', cloneStage ? '--network=bridge' : '--network=none', '--read-only',
    '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--no-healthcheck',
    '--pids-limit=128', '--memory=1g', `--cpus=${cpus}`, '--log-driver=none', '--env=HOME=/tmp',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--mount', `type=volume,source=${volume},target=${workspace},volume-nocopy` + (cloneStage ? `,volume-subpath=${cloneStage}` : ''),
    '--workdir', cloneStage ? '/tmp' : workspace, '--entrypoint', '/usr/bin/timeout', imageId,
    '--kill-after=2s', `${timeout}s`, ...command
  ];
  // A container that an earlier Pilot process started can still be running in the volume. The first call removes it.
  // Calls run only after the runtime holds the store lock, so a second host started by mistake never stops this one's.
  let stale = true;
  async function run<T extends Attached>(command: readonly string[], timeout: number, signal: AbortSignal | undefined, interactive: boolean,
    attach: (name: string) => Promise<T>, cloneStage?: string) {
    const name = 'pilot-project-' + randomUUID();
    try {
      if (await checkVolume(signal) !== createdAt) unavailable(new Error('The project volume changed. Restart Pilot to use it.'));
      if (stale) {
        await removeLeftovers(signal);
        stale = false;
      }
      await docker(createArgs(name, timeout, command, interactive, cloneStage), 'create the isolated project container', signal).catch((error: Error) => {
        // The image ID is pinned at startup, so a rebuilt and pruned tag no longer resolves.
        if (/No such image/i.test(error.message)) unavailable(new Error('The project image changed or was removed. Restart Pilot to use the current image.'));
        throw error;
      });
      if (cloneStage) {
        // An older Engine can ignore an unfamiliar API field. Verify the mount before starting networked Git.
        const mounted = await docker(['inspect', '--format', '{{(index .HostConfig.Mounts 0).VolumeOptions.Subpath}}', name],
          'verify Docker volume-subpath support for git_clone', signal);
        if (mounted !== cloneStage) throw new Error('Git clone needs a Docker CLI and engine with volume-subpath support (26 or later).');
      }
      const started = performance.now();
      const result = await attach(name);
      signal?.throwIfAborted();
      // GNU timeout exits 124, or 137 after --kill-after. Before the deadline, those are the command's own exit codes.
      if (result.timedOut || ([124, 137].includes(result.exitCode) && performance.now() - started >= timeout * 1000)) {
        throw new Error(`Project command timed out after ${timeout}s.`);
      }
      // The Docker client also exits with 125 when it loses the engine.
      if (result.exitCode === 125) await docker(['info'], 'confirm how the command ended');
      return result;
    } finally {
      await docker(['rm', '--force', '--volumes', name], 'remove the project container').catch(() => { stale = true; });
    }
  }

  const longest = createArgs('pilot-project-' + randomUUID(), 3600, [], false);
  function streamCommand(command: string[], timeout: number, progress: Pick<ShellExecOptions, 'window' | 'onOutput'>, ctx: Context, cloneStage?: string) {
    return run(command, timeout, ctx.abortSignal, false, async name => {
      const result = await withWorkspaceToolTime(ctx, timeout * 1000, () => environment.exec(['docker', 'start', '--attach', name], {
        timeout: timeout + 3, ...progress
      }, ctx));
      if (result.ok) return result.value;
      if (result.error.code === 'timeout') return { exitCode: 124, timedOut: true };
      ctx.abortSignal?.throwIfAborted();
      throw new Error(`Could not run the isolated project container: ${result.error.message}`);
    }, cloneStage);
  }

  async function manageClone(action: 'prepare' | 'publish' | 'discard', stage: string, destination: string, signal?: AbortSignal) {
    const result = await run(['node', '--input-type=module', '-e', cloneStageSource, '--', action, stage, destination], 60, signal, true,
      name => send(name, '', 63_000, signal));
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Could not ${action} the project checkout.`);
  }

  const gitClone = defineTool({
    ...cloneDefinition,
    async execute({ url, directory }, api, ctx) {
      const remote = URL.parse(url);
      // Git gets the parsed URL. In plain ASCII, the host on the approval card is the one it contacts.
      if (!remote || !/^https?:\/\/[!-~]+$/i.test(url) || /[\\?#]/.test(url) || remote.username || remote.password) {
        throw new Error('Use an HTTP(S) repository URL in plain ASCII, without credentials, a query, or a fragment. Write an internationalized host in its xn-- form.');
      }
      if (!directory.trim() || directory === '.' || directory === '..' || directory.toLowerCase() === '.git'
          || /[/\\\x00-\x1f\x7f]/.test(directory) || Buffer.byteLength(directory) > 255) {
        throw new Error('Choose a single new directory name inside /workspace.');
      }
      return exclusive(ctx, async () => {
        const stage = '.pilot-clone-' + randomUUID();
        await manageClone('prepare', stage, directory);
        try {
          ctx.abortSignal?.throwIfAborted();
          // Fixed argv and an empty mount. Git gets neither host credentials nor workspace configuration or hooks.
          const command = ['env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp', 'GIT_TERMINAL_PROMPT=0',
            'GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_GLOBAL=/dev/null', `GIT_ALLOW_PROTOCOL=${remote.protocol === 'https:' ? 'https' : 'http:https'}`,
            'git', '-c', 'core.hooksPath=/dev/null', 'clone', '--progress', '--template=', '--', remote.href, workspace];
          const { exitCode } = await streamCommand(command, cloneTimeoutSeconds, {
            window: api.outputWindow, onOutput: (text, _context, info) => api.output(text, info.skipped)
          }, ctx, stage);
          if (exitCode !== 0) throw new Error(`Git clone exited with code ${exitCode}.`);
          await manageClone('publish', stage, directory, ctx.abortSignal);
        } catch (error) {
          // Stop cancels the fetch; cleanup still gets a bounded offline call before releasing the project queue.
          await manageClone('discard', stage, directory);
          throw error;
        }
        return { output: [{ type: 'text', text: `Cloned into ${workspace}/${directory}` }] };
      });
    }
  });
  const shell = projectShell(async ({ command, cwd: directory = '.', timeout }, onOutput, ctx) => {
    const cwd = posix.resolve(workspace, directory);
    if (cwd.includes('\0') || (cwd !== workspace && !cwd.startsWith(workspace + '/'))) {
      throw new Error('Use a working directory inside /workspace.');
    }
    const args = ['/bin/bash', '--noprofile', '--norc', '-c', enter, 'bash', cwd, command];
    if (tooLong([...longest, ...args])) throw new Error('This command is too long to pass to Docker. Write it to a script with write, then run the script.');
    const { exitCode } = await exclusive(ctx, () => streamCommand(args, timeout, { onOutput }, ctx));
    return exitCode;
  }, allowClone ? [gitClone] : []);

  async function runWorker(worker: string, path: string, request: object | undefined, timeout: number, ctx: Context) {
    const input = JSON.stringify({ path: posix.relative(workspace, posix.resolve(workspace, path)), ...request });
    let detail = '';
    const result = await exclusive(ctx, () => run(['node', '--input-type=module', '-e', worker], timeout, ctx.abortSignal, true, async name => {
      const result = await send(name, input, (timeout + 3) * 1000, ctx.abortSignal);
      ctx.abortSignal?.throwIfAborted();
      detail = result.stderr.trim().slice(0, 1000) || 'no error output';
      // The time limit, a signal or a lost engine can end the worker after it replaced the file.
      if (changesFile(request) && ([124, 125].includes(result.exitCode) || result.exitCode > 128)) {
        throw new Error(`Project file operation was interrupted with exit code ${result.exitCode}: ${detail}. The outcome is unknown. Check the file before retrying.`);
      }
      return result;
    }));
    if (result.exitCode === 0) return result;
    // GNU timeout exits 127 when it cannot find the program.
    if (result.exitCode === 127 && /\bnode\b/.test(detail)) throw new Error(`The project image cannot run node: ${detail}. Install Node.js in the image.`);
    throw new Error(`Project file operation failed with exit code ${result.exitCode}: ${detail}`);
  }
  const coding = projectCoding({
    file: (path, ctx, change) => runWorker(source, path, change, 15, ctx),
    search: ({ path = '.', ...request }, ctx) => runWorker(searchSource, path, request, searchTimeout, ctx)
  });
  const changes = async (ctx: Context, probe = false) => runWorker(await readFile(changesWorker, 'utf8'), '.', { probe }, 6, ctx);
  return { shell, coding, scope, changes };
}
