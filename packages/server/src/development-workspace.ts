import { execFile, spawn } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { locks } from 'node:worker_threads';
import { projectShell } from './project-tool-definitions.ts';
import { developmentProject, outsideProject, RuntimeError, withWorkspaceToolTime } from '@starbayhq/pilot-core';
import { developmentProjectName } from '@starbayhq/pilot-core/contracts';
import type { Context } from '@earendil-works/chord/context';
import { changesFile, projectCoding } from './project-coding.ts';
import { projectGit } from './project-git.ts';
import { searchTimeout, searchWorker } from './coding-search.ts';
import { changesWorker, waitForWorker } from './project-worker.ts';
import { replySnapshots } from './reply-snapshots.ts';
import { localBackgroundJobs } from './local-background-jobs.ts';

export type DevelopmentConfig = { host: string; user: string; ssh_config?: string; projects_root?: string; projects?: Record<string, string> };
type RemoteProject = { id: string; directory: string; identity: string };

type Lifecycle = { signal?: AbortSignal; unavailable?(error: Error): void; projectsChanged?(): void };

export function createDevelopmentTools(config: DevelopmentConfig, lifecycle: Lifecycle = {}) {
  return persistentTools(config, lifecycle);
}

export function localWorkspaceAccount() {
  let account: string | undefined;
  try { account = userInfo().username; } catch { /* A container UID may lack a passwd entry. */ }
  if (!account || !['darwin', 'linux'].includes(process.platform) || !process.getuid?.() || !process.geteuid?.()) {
    return { account, setup: 'Run Pilot as an unprivileged Linux or macOS user to enable this machine.' } as const;
  }
  return { account };
}

export async function createLocalTools(directory: string, dataDir: string, lifecycle: Lifecycle = {}, folders: Record<string, string> = {},
  jobs = localBackgroundJobs(posix.join(dataDir, 'workspace-jobs'))) {
  const { account, setup } = localWorkspaceAccount();
  if (setup) throw new Error(setup);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Most containers have no machine ID, or an empty one.
  let machine = (await readFile('/etc/machine-id', 'utf8').catch(() => '')).trim() || 'container';
  // macOS hostnames can change with the network. Pin the platform UUID across restarts.
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 8000 });
    const id = /"IOPlatformUUID"\s*=\s*"([0-9a-f-]+)"/i.exec(stdout)?.[1];
    if (!id) throw new Error('Could not identify this Mac for the local workspace.');
    machine = id;
  }
  return persistentTools({ host: 'local', user: account, projects_root: directory, projects: folders }, lifecycle, { dataDir, machine, jobs });
}

// The runner starts both foreground commands and detached jobs. MCP credentials can
// have arbitrary names, so pass only the settings needed by local project tools.
function localProjectEnvironment() {
  const names = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ',
    'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'
  ];
  return Object.fromEntries(names.map(name => [name, process.env[name]]));
}

async function persistentTools(config: DevelopmentConfig, lifecycle: Lifecycle,
  local?: { dataDir: string; machine: string; jobs: ReturnType<typeof localBackgroundJobs> }) {
  const runnerUrl = new URL('../src/development-runner.mjs', import.meta.url);
  const sources = [searchWorker, changesWorker];
  if (!local) sources.push(runnerUrl, new URL('../src/project-files.mjs', import.meta.url));
  const [searchSource, changesSource, runner, fileWorker] = await Promise.all(sources.map(url => readFile(url, 'utf8')));
  const runnerArgs = local ? [fileURLToPath(runnerUrl)] : [
    '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes', '-oForwardAgent=no',
    '-oForwardX11=no', '-oConnectTimeout=8', '-oServerAliveInterval=10', '-oServerAliveCountMax=3',
    ...(config.ssh_config ? ['-F', config.ssh_config] : []), '-l', config.user, '--', config.host,
    "exec node --input-type=module -e '" + runner.replaceAll("'", "'\\''") + "'"];

  async function invoke(request: { directory: string; timeout: number; operation: string; file?: object; [key: string]: unknown },
    signal?: AbortSignal, output?: (text: string) => void) {
    if (lifecycle.signal) signal = signal ? AbortSignal.any([lifecycle.signal, signal]) : lifecycle.signal;
    signal?.throwIfAborted();
    const input = JSON.stringify({ ...request, user: config.user, localMachineId: local?.machine, ssh: !local, outside: !!local });
    // A local listing echoes each saved path twice, in the directory and the machine identity.
    const limit = 1024 * 1024 + (local && request.folders ? 2 * input.length + 256 * configured.size : 0);
    const child = local
      ? spawn(process.execPath, runnerArgs, { env: localProjectEnvironment() })
      : spawn('ssh', runnerArgs, { windowsHide: true });
    let stdout = '', stderr = '', overflow = false;
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      if (signal?.aborted) return;
      if (output) output(part);
      else if (stdout.length + part.length <= limit) stdout += part;
      else { overflow = true; child.kill(); }
    });
    child.stderr.setEncoding('utf8').on('data', (part: string) => {
      stderr = (stderr + part).slice(-2048);
      if (!signal?.aborted) output?.(part);
    });
    // Close the runner's input lease to cancel the command, even over SSH.
    const closed = waitForWorker(child, (request.timeout + 12) * 1000, signal, () => {
      child.stdin.destroy();
      child.kill();
    });
    child.stdin.write(input + '\n');
    const { code, ended } = await closed.catch(error => {
      if (!signal?.aborted) lifecycle.unavailable?.(error);
      throw error;
    });
    const change = changesFile(request.file);
    const unknown = change || ['bash', 'background'].includes(request.operation) ? ' The outcome is unknown. Check the project before retrying.' : '';
    // Another call can find the machine gone while this one still waits for its result.
    const gone = !local && lifecycle.signal?.aborted;
    if (!gone) signal?.throwIfAborted();
    if (overflow) throw new Error('Development tool output exceeded its limit.');
    if (gone || (!local && (code === 255 || ended))) {
      const error = new Error(ended ? 'The SSH connection was interrupted.' : stderr.trim() || 'The SSH connection closed.');
      // A new login shows whether the machine still answers, but not how the command ended.
      if (request.operation === 'bash' && !ended) await inspect(request.directory, signal).catch(() => undefined);
      else lifecycle.unavailable?.(error);
      if (unknown) throw new Error('The SSH connection closed.' + unknown);
      signal?.throwIfAborted();
      throw error;
    }
    // A signal or the time limit can end a file worker after it replaced the file.
    if (ended || (change && (code === 124 || code! > 128) && code !== 254)) throw new Error('Development command was interrupted.' + unknown);
    if (code === 124 && local && (request.operation === 'read' || request.operation === 'change')) {
      stderr = `Development command timed out after ${request.timeout} seconds.`;
    }
    if (code === 254 && request.identity) {
      // The runner reserves 254 for changed directories. Bash can choose it too:
      // verify that rare command status against the directory, regardless of its output.
      const current = request.operation === 'bash' ? await inspect(request.directory, signal).catch(() => undefined) : undefined;
      signal?.throwIfAborted();
      if (current !== request.identity) {
        const index = bindings.findIndex(project => project.directory === request.directory && project.identity === request.identity);
        if (index !== -1) bindings.splice(index, 1);
        if (request.operation === 'openProject') lifecycle.unavailable?.(new Error('The projects directory changed. Retry this location in Settings.'));
        else if (index !== -1) lifecycle.projectsChanged?.();
      }
    }
    return { code: code === 250 && !local ? 255 : code ?? 1, stdout, stderr };
  }

  const localMachine = local ? '' : await readFile('/etc/machine-id', 'utf8').catch(() => '');
  async function inspect(directory: string, signal?: AbortSignal): Promise<string> {
    const result = await invoke({ operation: 'inspect', directory, timeout: 8 }, signal);
    // What Bash, zsh and fish say without Node, and what an old Node says about the runner.
    if (!local && result.code && /(?:^|\s)node: not found|: node$|\[eval\d*\]:[^]*SyntaxError:/m.test(result.stderr)) {
      throw new RuntimeError(503, 'Check that node --version reports Node.js 18 or newer in a noninteractive SSH login.');
    }
    if (result.code) throw new RuntimeError(503, `Cannot open development directory ${directory}: ${result.stderr.trim()}`);
    let probe;
    try { probe = JSON.parse(result.stdout); }
    catch (error) {
      if (local) throw error;
      throw new RuntimeError(503, 'Unexpected SSH response. Make sure the login shell prints nothing to standard output for noninteractive commands.');
    }
    const { identity, machine, uid } = probe;
    if (typeof identity !== 'string' || !identity || (!local && machine === localMachine.trim() && uid === process.getuid?.())) {
      throw new Error('Configure a development account separate from the Pilot service account.');
    }
    return identity;
  }
  function scoped(project: RemoteProject) {
    const scope = hash('sha256', JSON.stringify([local ? 'local' : 'ssh', config.host, config.user, project.id, project.identity]));
    return { ...project, scope };
  }
  const configured = new Map(Object.entries(config.projects ?? {}));
  const aliasByDirectory = new Map<string, string>();
  for (const [id, directory] of configured) aliasByDirectory.set(directory, id);
  // Local folders share the list worker instead of starting one process per folder at startup.
  const bindings = local ? [] : await Promise.all(Array.from(configured, async ([id, directory]) =>
    scoped({ id, directory, identity: await inspect(directory) })
  ));
  const directory = config.projects_root ?? bindings[0]?.directory;
  if (!directory) throw new Error('Configure a directory for development projects.');
  const nested = !config.projects_root;
  const parent = nested ? posix.join(directory, '.pilot-projects') : directory;
  const identity = bindings.find(project => project.directory === directory)?.identity ?? await inspect(directory);
  const catalog = { directory, nested, identity, namePattern: developmentProjectName.source, timeout: 8 };
  const listed = await invoke({ ...catalog, operation: 'listProjects', folders: local && config.projects });
  if (listed.code) throw new Error(`Cannot list development projects: ${listed.stderr.trim()}`);
  const { folders, projects }: { folders: (RemoteProject | { id: string; error: string })[]; projects: RemoteProject[] } = JSON.parse(listed.stdout);
  for (const project of folders) {
    if ('error' in project) console.warn(`Project ${project.id} unavailable: ${project.error}`);
    else bindings.push(scoped(project));
  }
  for (const project of projects.sort((a, b) => a.id.localeCompare(b.id))) {
    if (!configured.has(project.id) && !aliasByDirectory.has(project.directory)) bindings.push(scoped(project));
  }
  async function openProject(name: string) {
    if (!developmentProjectName.test(name)) throw new RuntimeError(400, 'Choose a valid project name.');
    let project: RemoteProject;
    const directory = configured.get(name);
    if (directory) {
      project = { id: name, directory, identity: await inspect(directory) };
    } else {
      const alias = aliasByDirectory.get(posix.join(parent, name));
      if (alias) throw new RuntimeError(409, `This directory is already available as “${alias}”.`);
      const result = await invoke({ ...catalog, operation: 'openProject', name });
      if (result.code) throw new RuntimeError(503, `Cannot open the development project: ${result.stderr.trim()}`);
      const opened = JSON.parse(result.stdout);
      if (opened.denied) throw new RuntimeError(400, `Permission denied for ${posix.join(parent, name)}. Check that ${config.user} can open this folder or choose another project.`);
      if (opened.conflict) throw new RuntimeError(409, 'A file or symbolic link already uses this name. Choose another project name.');
      project = opened;
    }
    // A folder can be removed while the runner is inspecting it.
    if (configured.get(name) !== directory) throw new RuntimeError(409, 'The saved folder changed. Choose a project again.');
    // Concurrent first sends can open the same directory while either SSH call is in flight.
    const index = bindings.findIndex(item => item.id === name);
    if (bindings[index]?.identity === project.identity) return;
    if (index === -1) bindings.push(scoped(project));
    else bindings[index] = scoped(project);
    lifecycle.projectsChanged?.();
  }
  async function addProject(name: string, directory: string) {
    const previous = configured.get(name);
    configured.set(name, directory);
    try { await openProject(name); }
    catch (error) {
      if (configured.get(name) === directory) {
        if (previous) configured.set(name, previous);
        else configured.delete(name);
      }
      throw error;
    }
    if (previous) aliasByDirectory.delete(previous);
    aliasByDirectory.set(directory, name);
  }
  function removeProject(name: string) {
    const directory = configured.get(name);
    if (directory) aliasByDirectory.delete(directory);
    configured.delete(name);
    const index = bindings.findIndex(project => project.id === name);
    if (index === -1) return;
    bindings.splice(index, 1);
    lifecycle.projectsChanged?.();
  }
  function opened(name: string) {
    const project = bindings.find(item => item.id === name);
    if (!project) throw new RuntimeError(409, `“${name}” is unavailable. Check its folder, then open it again.`);
    return project;
  }
  const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
  /** Runs a Bash script of Pilot's own in a project, with `args` as its positional parameters. */
  function script(name: string, text: string, ...args: string[]) {
    const { directory, identity } = opened(name);
    return invoke({ operation: 'bash', directory, identity, timeout: 300, command: `set -- ${args.map(quote).join(' ')}\n${text}` });
  }
  /** Starts what the owner saved for new copies of the project in `original`. It finds that folder in `PILOT_ORIGINAL`. */
  function startSetup(name: string, original: string, command: string) {
    return local!.jobs.start(opened(name), invoke, { command: `export PILOT_ORIGINAL=${quote(original)}\n${command}`,
      description: 'Set up this copy: ' + command, lifetime: 3600 });
  }
  async function stopJobs(name: string) {
    const project = bindings.find(item => item.id === name);
    if (project) await local?.jobs.stopAll(project);
  }
  function binding(ctx: Context) {
    const scope = ctx.value(developmentProject);
    const bound = bindings.find(item => item.scope === scope);
    if (!bound) throw new Error('Select a development project in a new chat.');
    return bound;
  }
  const shell = projectShell(async (input, output, ctx) => {
    const { directory, identity } = binding(ctx);
    const result = await withWorkspaceToolTime(ctx, input.timeout * 1000, () => invoke({
      operation: 'bash', directory, identity, ...input
    }, ctx.abortSignal, output));
    return result.code;
  }, local ? local.jobs.tools(binding, invoke) : []);
  const fileLock = randomUUID();
  // A script can ask for many files at once. SSH refuses too many new connections, which would look like an outage.
  let turns = 0;
  const invokeInTurn: typeof invoke = (request, signal) =>
    locks.request(`${fileLock}#${turns++ % 4}`, { signal }, () => invoke(request, signal));
  /** Where a worker finds a path. On this machine it can lead out of the project, once the approval gate has let it through. */
  function locate(directory: string, path: string) {
    const outside = !!local && outsideProject(path, directory);
    const target = posix.resolve(directory, path);
    return { path: outside ? target : posix.relative(directory, target), ...(local && { outside, blocked: [local.dataDir] }) };
  }
  const coding = projectCoding({
    root: ctx => binding(ctx).directory,
    home: local && homedir(),
    async file(path, ctx, change) {
      const { directory, identity, scope } = binding(ctx);
      const target = posix.resolve(directory, path);
      const mode = local ? { operation: change ? 'change' : 'read' } : { operation: 'file', worker: fileWorker };
      // Named SSH projects and opened folders can nest, and a local path can lead into another project. Serialize access by absolute path.
      const key = local || configured.size ? target : scope;
      const result = await locks.request(fileLock + ':' + key, { signal: ctx.abortSignal }, () =>
        invokeInTurn({ directory, identity, ...mode, timeout: 20,
          file: { ...change, ...locate(directory, path) } }, ctx.abortSignal));
      if (result.code) throw new Error(result.stderr.trim() || 'Development file operation failed.');
      return result;
    },
    async search({ path = '.', ...request }, ctx) {
      const { directory, identity } = binding(ctx);
      const result = await invokeInTurn({ directory, identity, operation: 'file', worker: searchSource, timeout: searchTimeout,
        file: { ...request, ...locate(directory, path) } }, ctx.abortSignal);
      if (result.code) throw new Error(result.stderr.trim() || 'Project search failed.');
      return result;
    }
  });
  function changesRequest(ctx: Context, file: object, timeout: number) {
    const { directory, identity } = binding(ctx);
    return { directory, identity, operation: 'file', worker: changesSource, scratch: true, file, timeout };
  }
  async function changes(ctx: Context, probe = false, file = {}) {
    // Several open tabs must share just one of the four file workers.
    return locks.request(fileLock, { signal: ctx.abortSignal }, () => {
      if (!probe) return invokeInTurn(changesRequest(ctx, file, 6), ctx.abortSignal);
      const { directory, identity } = binding(ctx);
      return invokeInTurn({ directory, identity, operation: 'probeGit', timeout: 6 }, ctx.abortSignal);
    });
  }
  const replies = local && replySnapshots(posix.join(local.dataDir, 'changes'), {
    scope: ctx => binding(ctx).scope,
    // A reply waits for its snapshot, so this skips the queue of the file workers.
    save: (file, ctx) => invoke(changesRequest(ctx, file, 12), ctx.abortSignal),
    read: (file, ctx) => changes(ctx, !file, file),
    undo: (file, ctx) => invoke(changesRequest(ctx, file, 40), ctx.abortSignal)
  });
  const git = projectGit((ctx, text, ...args) => script(binding(ctx).id, text, ...args));
  return { shell, coding, scope: 'development', projects: bindings, openProject, addProject, removeProject, script, startSetup, stopJobs, changes, replies, git };
}
