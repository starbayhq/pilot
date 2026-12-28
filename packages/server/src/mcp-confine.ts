import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { getCompileCacheDir } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { McpServer } from './mcp-config.ts';

type Program = Extract<McpServer, { command: string }>;
type Rule = [path: string, access: string];

// What programs need from the system. /home, /root, /run, /srv, /tmp, /var and terminals in /dev stay closed.
const system = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc', '/opt', '/nix', '/gnu', '/snap', '/home/linuxbrew', '/sys', '/proc'];
const devices = ['null', 'zero', 'full', 'random', 'urandom', 'shm'].map(name => '/dev/' + name);

const run = promisify(execFile);
const within = (path: string, dir: string) => path === dir || path.startsWith(dir === '/' ? dir : dir + '/');
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
const entries = (path: string) => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } }; // Not listed, not opened.
const isDirectory = (path: string) => { try { return statSync(path).isDirectory(); } catch { return; } };

/**
 * A filter for system calls. Landlock guards files only, and other programs of this user would open them on request:
 * systemd, D-Bus and Docker through a Unix socket, and every Node process, also Pilot, through the debugger that it
 * starts on SIGUSR1. Such a call fails with EPERM.
 */
function systemCallFilter() {
  const calls = {
    x64: [0xc000003e, 41, 53, 62, 200, 129, 234, 297, 72],
    arm64: [0xc00000b7, 198, 199, 129, 130, 138, 131, 240, 25]
  }[process.arch as string];
  if (!calls) return;
  const [arch, socket, socketpair, kill, tkill, sigqueue, tgkill, tgsigqueue, fcntl] = calls;
  const usr1 = 10, setSignal = 10, any = 0xffffffff;
  const refused = [ // number, argument, mask, value
    [425, 0, 0, 0], // io_uring_setup, which opens sockets past this filter
    [socket, 0, any, 1],
    [socketpair, 1, 0xe, 2], // Datagram pairs can write to any socket. Node needs stream pairs for its children.
    [kill, 1, any, usr1], [tkill, 1, any, usr1], [sigqueue, 1, any, usr1], [424, 1, any, usr1], // 424 is pidfd_send_signal.
    [tgkill, 2, any, usr1], [tgsigqueue, 2, any, usr1], [fcntl, 1, any, setSignal]
  ];
  const load = 0x20, equal = 0x15, atLeast = 0x35, and = 0x54, end = 0x06, eperm = 0x50001, allow = 0x7fff0000;
  const code = [ // operation, jump if true, jump if false, value
    [load, 0, 0, 4], [equal, 1, 0, arch], [end, 0, 0, eperm], // 32-bit calls have other numbers,
    [load, 0, 0, 0], [atLeast, 0, 1, 0x40000000], [end, 0, 0, eperm], // and so do those of x32.
    ...refused.flatMap(([call, argument, mask, value]) => [
      [load, 0, 0, 0], [equal, 0, 4, call], [load, 0, 0, 16 + 8 * argument], [and, 0, 0, mask], [equal, 0, 1, value], [end, 0, 0, eperm]
    ]),
    [end, 0, 0, allow]
  ];
  return Buffer.concat(code.map(([operation, yes, no, value]) => {
    const instruction = Buffer.from([operation, 0, yes, no, 0, 0, 0, 0]);
    instruction.writeUInt32LE(value, 4);
    return instruction;
  }));
}

function locate(command: string, path = '', cwd = '/') {
  let failure: unknown = Object.assign(new Error('Program not found.'), { code: 'ENOENT' });
  const files = command.includes('/') ? [resolve(cwd, command)] : path.split(delimiter).filter(isAbsolute).map(dir => join(dir, command));
  for (const file of files) {
    try { accessSync(file, constants.X_OK); return file; }
    catch (error) { failure = error; }
  }
  throw failure;
}

/**
 * Programs run as Pilot's own user. On Linux, setpriv keeps them and their children out of Pilot's files and most of what
 * else this user can read. `own` lists the files and folders of the configuration.
 */
export function mcpPrograms(data: string, own: readonly string[] = []) {
  const homes = join(process.env.CACHE_DIRECTORY || data, 'mcp-home');
  const compiled = getCompileCacheDir();
  const user = real(homedir());
  const closed = [data, process.env.CACHE_DIRECTORY, compiled && dirname(compiled), resolve(import.meta.dirname, '../../..'),
    // A configuration right in the home folder closes only its files, not every folder there.
    ...own.filter(path => !within(user, real(path)))]
    .flatMap(path => path ? real(path) : []).filter(path => !system.some(dir => within(dir, path)));
  let lock: Promise<((rules: Rule[]) => [string, ...string[]]) | undefined> | undefined;
  let unconfined = false;

  // Landlock can only allow. A folder around a closed one is opened entry by entry. Expects paths without links.
  function rules(path: string, write: boolean): Rule[] {
    const directory = isDirectory(path);
    if (directory === undefined || closed.some(dir => within(path, dir))) return [];
    if (directory && closed.some(dir => within(dir, path))) {
      return entries(path).flatMap(entry => entry.isSymbolicLink() ? [] : rules(join(path, entry.name), write));
    }
    return [[path, (directory ? write ? '' : 'execute,read-file,read-dir' : write ? 'read-file,write-file,truncate' : 'execute,read-file')]];
  }

  async function prepare() {
    const filter = systemCallFilter();
    if (process.platform !== 'linux' || !filter) return;
    let setpriv: string;
    try { setpriv = locate('setpriv', process.env.PATH); }
    catch { return; }
    const file = join(homes, 'filter');
    await mkdir(homes, { recursive: true, mode: 0o700 });
    await writeFile(file, filter, { mode: 0o600 });
    const node = dirname(real(process.execPath));
    const base = [
      ...[...system, node, join(node, '../lib'), dirname(real('/etc/resolv.conf'))].flatMap(path => rules(real(path), false)),
      ...devices.flatMap(path => rules(path, true))
    ];
    const wrap = (more: Rule[]): [string, ...string[]] => [setpriv, '--no-new-privs', '--seccomp-filter', file, '--landlock-access', 'fs',
      // A file can go away while Pilot runs, and setpriv insists on all of them.
      ...[...base.filter(([path]) => existsSync(path)), ...more].flatMap(([path, access]) => ['--landlock-rule', `path-beneath:${access}:${path}`])];
    const attempt = `const code = action => { try { action(); return 'open'; } catch (error) { return error.code; } };
      net.connect('/none').on('error', error => console.log(code(() => fs.readdirSync(process.argv[1])), code(() => process.kill(process.pid, 'SIGUSR1')), error.code));`;
    const [command, ...args] = wrap([]);
    const { stdout = '', stderr = '' } = await run(command, [...args, process.execPath, '-e', attempt, data], { env: {}, timeout: 30_000 }).catch(error => error);
    if (stdout === 'EACCES EPERM EPERM\n') return wrap;
    // Only a system that lacks the lock does without it. After any other failure, which a program could have caused, the next start tries again.
    if (!stdout && !/^setpriv: (unrecognized option|landlock_create_ruleset failed|Seccomp non-functional)/.test(stderr)) {
      const reason = 'Pilot did not start the program because it could not lock it away from its own files';
      throw Object.assign(new Error([reason, stderr.trim().split('\n')[0]].filter(Boolean).join(': ')), { code: 'ELOCK' });
    }
  }

  const locked = () => lock ??= prepare().then(found => {
    unconfined = !found;
    if (!found) console.warn('MCP: this system cannot lock programs away, so they can read everything that Pilot can. See docs/server.md#what-a-program-can-reach.');
    return found;
  }, error => { lock = undefined; throw error; });

  const home = ({ name, command, args }: Program) =>
    join(homes, name + '-' + createHash('sha256').update(JSON.stringify([command, args])).digest('hex').slice(0, 12));

  // A process that outlived its program could swap a folder for a link. Unlike Node's own, this rm never follows one.
  const discard = (...dirs: string[]) => run('rm', ['-rf', '--', ...dirs]).catch(() => {});

  return {
    /** Whether programs run with all of Pilot's rights, because this system cannot confine them. Known after `check()` or a start. */
    get unconfined() { return unconfined; },
    check: () => locked().then(() => unconfined, () => false), // After any other failure programs don't start.
    /** `profile`: the one file of Pilot's own that this program may read. */
    async start(server: Program, { args = server.args ?? [], profile }: { args?: string[]; profile?: string } = {}) {
      const dir = home(server);
      const { cwd = dir } = server;
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|USER|LANG|LC_.*|TZ|SHELL)$/.test(key))) as Record<string, string>;
      // npx sits beside the real node. PATH may only have a link to node, as under systemd.
      env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
      env.HOME = dir;
      env.TMPDIR = join(dir, 'tmp');
      Object.assign(env, server.env);
      await mkdir(join(dir, 'tmp'), { recursive: true, mode: 0o700 });
      const wrap = await locked();
      if (!wrap) return { command: server.command, args, cwd, env };
      const file = locate(server.command, env.PATH, cwd);
      const [command, ...options] = wrap([
        [dir, ''],
        ...profile ? [[profile, 'read-file'] as Rule] : [],
        // The folders that the owner named, and to read those of the command, unless that is the whole home folder.
        ...[cwd, ...args].filter(isAbsolute).map(real).filter(isDirectory).flatMap(path => rules(path, true)),
        ...[real(dirname(file)), dirname(real(file))].flatMap(path => rules(within(user, path) ? real(file) : path, false))
      ]);
      // setpriv runs before the lock, so it must not load a library that a program could have left in one of its folders.
      const loader = Object.entries(env).filter(([key]) => /^(LD_|GCONV_PATH$|LOCPATH$|NLSPATH$|GLIBC_TUNABLES$|MALLOC_)/.test(key));
      for (const [key] of loader) delete env[key];
      const program = loader.length ? ['/usr/bin/env', ...loader.map(([key, value]) => key + '=' + value), file] : [file];
      return { command, args: [...options, ...program, ...args], cwd, env };
    },
    /** Without its downloads and keys, a new program under the same name starts clean. */
    async remove(server: McpServer, next?: McpServer) {
      if (!('command' in server) || next && 'command' in next && home(next) === home(server)) return;
      await discard(home(server));
    },
    /** The homes that no server uses, because Pilot stopped during a removal or someone edited mcp.json. */
    async removeUnused(servers: readonly McpServer[], kept: readonly string[]) {
      const found = (await readdir(homes).catch(() => [])).filter(name => /-[a-f0-9]{12}$/.test(name));
      const unused = found.filter(name => !kept.includes(name.slice(0, -13)) && !servers.some(server => 'command' in server &&
        (server.problem ? name.slice(0, -13) === server.name : join(homes, name) === home(server))));
      if (unused.length) await discard(...unused.map(name => join(homes, name)));
    }
  };
}
