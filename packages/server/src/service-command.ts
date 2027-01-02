import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commandName } from './build.ts';
import type { ConfigFile } from './config-file.ts';
import type { loadConfig } from './config.ts';
import { readWebBuild, runSignInCommand } from './sign-in.ts';

const usage = `Usage: ${commandName} service <command>

  on        Run Pilot in the background, now and each time you log in.
  off       Stop that. Your chats stay.
  restart   Restart it, for example after a change to config.toml.

Without a command, it says whether Pilot runs in the background.`;

const mark = `Written by Pilot. The command "service on" replaces this file.`;
const label = 'com.starbayhq.pilot';

type Program = { args: string[]; cwd: string; env: Record<string, string> };

/** systemd reads % and $ in a value, and quotes like a shell. */
const quote = (text: string) => `"${text.replaceAll('%', '%%').replace(/["\\]/g, '\\$&')}"`;
export const systemdUnit = ({ args, cwd, env }: Program) => `# ${mark}
[Unit]
Description=Starbay Pilot

[Service]
ExecStart=${args.map(arg => quote(arg).replaceAll('$', '$$$$')).join(' ')}
WorkingDirectory=${cwd.replaceAll('%', '%%')}
${Object.entries(env).map(([name, value]) => `Environment=${quote(`${name}=${value}`)}\n`).join('')}Restart=on-failure
RestartSec=5s
TimeoutStopSec=30s
UMask=0077

[Install]
WantedBy=default.target
`;

const xml = (text: string) => text.replace(/[&<>]/g, char => `&#${char.charCodeAt(0)};`);
export const launchAgent = ({ args, cwd, env }: Program, log: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${mark} -->
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([name, value]) => `<key>${name}</key><string>${xml(value)}</string>`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;

/** The manager of background services on this system, for the account that runs this command. */
function createManager(run: (command: string, ...args: string[]) => Promise<string>, platform: NodeJS.Platform, home: string) {
  if (platform === 'linux') {
    const systemctl = (...args: string[]) => run('systemctl', '--user', ...args);
    const file = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user/pilot.service');
    return {
      file, text: systemdUnit,
      logs: 'journalctl --user -u pilot',
      async start() {
        await systemctl('daemon-reload');
        await systemctl('enable', '--quiet', 'pilot.service');
        await systemctl('restart', 'pilot.service');
      },
      stop: () => systemctl('stop', 'pilot.service'),
      async remove() {
        await systemctl('disable', '--quiet', '--now', 'pilot.service');
        await rm(file);
        await systemctl('daemon-reload');
      },
      /** Without lingering, systemd ends the services of an account with its last session. */
      async note() {
        const lingers = await run('loginctl', 'show-user', String(process.getuid!()), '--property=Linger').catch(() => '');
        return lingers.trim() === 'Linger=yes' ? undefined
          : 'It stops when you log out. To keep it running after that, for example on a server, run: loginctl enable-linger';
      }
    };
  }
  if (platform === 'darwin') {
    const domain = 'gui/' + process.getuid!(), log = join(home, 'Library/Logs/starbay-pilot.log');
    const file = join(home, 'Library/LaunchAgents', label + '.plist');
    const stop = async () => {
      await run('launchctl', 'bootout', `${domain}/${label}`).catch(() => {}); // It fails if the service isn't loaded.
      // The command returns before the service has ended.
      for (let i = 0; i < 70 && await run('launchctl', 'print', `${domain}/${label}`).then(() => true, () => false); i++) await delay(500);
    };
    return {
      file, text: (program: Program) => launchAgent(program, log), logs: 'tail ' + log,
      async start() { await stop(); await run('launchctl', 'bootstrap', domain, file); },
      stop,
      async remove() { await stop(); await rm(file); },
      async note() { return undefined; }
    };
  }
  throw new Error('Pilot can set up a background service on Linux and macOS only.');
}

async function portTaken(port: number, host: string) {
  const probe = createServer().listen(port, host);
  try { await once(probe, 'listening'); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return true; throw error; }
  finally { probe.close(); }
}

async function answers(url: string, signal: AbortSignal) {
  while (!signal.aborted) {
    if (await fetch(url, { signal }).then(response => response.ok, () => false)) return true;
    await delay(200);
  }
  return false;
}

// Pilot can read these when it starts from a terminal.
const keys = ['OPENAI_API_KEY', 'OPENCODE_API_KEY', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'FIREWORKS_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'PILOT_TELEGRAM_BOT_TOKEN'];

export async function runServiceCommand(args: readonly string[], file: ConfigFile, config: Awaited<ReturnType<typeof loadConfig>>, {
  platform = process.platform, home = homedir(), wait = 30_000,
  run = async (command: string, ...args: string[]) => (await promisify(execFile)(command, args)).stdout
} = {}) {
  const [command, ...rest] = args;
  if (rest.length || command !== undefined && !['on', 'off', 'restart'].includes(command)) throw new Error(usage);
  const manager = createManager(run, platform, home);
  // The installer's launcher starts the newest version. It is beside the folder that holds this one.
  const program: Program = {
    args: commandName === 'pilot' ? [fileURLToPath(new URL('../../../../../pilot', import.meta.url))] : [process.execPath, fileURLToPath(new URL('../dist/server.mjs', import.meta.url))],
    cwd: process.cwd(),
    // Tools and MCP servers find programs where this terminal does. pnpm adds folders of its own.
    env: { PATH: process.env.PATH!.split(':').filter(path => !path.includes('/node_modules/')).join(':'), ...process.env.PILOT_CONFIG !== undefined && { PILOT_CONFIG: file.path } }
  };
  const text = manager.text(program);
  const current = await readFile(manager.file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  const own = current?.includes(mark);
  const starts = (text: string) => text.match(/^ExecStart=.*$|<key>ProgramArguments<\/key>.*$/m)?.[0];
  const same = own && starts(current!) === starts(text);
  if (command === undefined) return same ? `Pilot runs in the background. To see its log, run: ${manager.logs}` : own ? `Another copy of Pilot runs in the background. ${manager.file} says which.` : `Pilot does not run in the background.\n\n${usage}`;
  if (current !== undefined && !own) throw new Error(`There is a service in ${manager.file} that Pilot did not make. Remove it first.`);
  if (command === 'off') {
    if (!own) return 'Pilot does not run in the background.';
    await manager.remove();
    return 'Pilot no longer runs in the background. Your chats stay.';
  }
  if (own && !same) throw new Error(`Another copy of Pilot runs in the background. ${manager.file} says which. To use this copy instead, run ${commandName} service off first.`);
  if (command === 'restart' && !own) throw new Error(`Pilot does not run in the background. To change that, run ${commandName} service on.`);
  if (own) await manager.stop();
  if (await portTaken(config.port, config.host)) {
    throw new Error(`Port ${config.port} is in use. If Pilot runs in another terminal, press Ctrl+C there. Then run this again.`);
  }
  if (command === 'on') {
    await mkdir(dirname(manager.file), { recursive: true });
    await writeFile(manager.file, text);
  }
  const problem = await manager.start().then(() => '', (error: { stderr?: string; message: string }) => '\n' + (error.stderr?.trim() || error.message));
  const { base } = await readWebBuild();
  if (problem || !await answers(config.localOrigin + base + 'healthz', AbortSignal.timeout(wait))) {
    if (command === 'on') await manager.remove().catch(() => rm(manager.file, { force: true }));
    throw new Error(`Pilot did not start in the background${command === 'on' ? ', so this is off again' : ''}. ${problem ? 'The system says:' + problem
      : `Start it with ${commandName === 'pilot' ? 'pilot' : 'pnpm start'} to see why, or run: ${manager.logs}`}`);
  }
  if (command === 'restart') return 'Restarted Pilot.';
  const missing = keys.filter(key => process.env[key]);
  return ['Pilot runs in the background now, and starts when you log in.', await manager.note(),
    missing.length ? `It does not get ${missing.join(', ')} from this terminal. Add keys in Settings → Account.` : undefined,
    '', await runSignInCommand(config)].filter(line => line !== undefined).join('\n');
}
