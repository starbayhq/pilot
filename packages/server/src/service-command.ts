import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bool, obj } from '@earendil-works/pi-schema';
import { RuntimeError } from '@starbayhq/pilot-core';
import type { Hono } from 'hono';
import { commandName, installedHome } from './build.ts';
import type { ConfigFile } from './config-file.ts';
import type { loadConfig } from './config.ts';
import { body, compileRequest } from './request.ts';
import { readWebBuild, runSignInCommand } from './sign-in.ts';

const choice = compileRequest(obj({ on: bool() }));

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
RestartSec=2s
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
        await this.atLogin(true);
        await systemctl('restart', 'pilot.service');
      },
      async atLogin(on: boolean) {
        await systemctl('daemon-reload');
        await systemctl(on ? 'enable' : 'disable', '--quiet', 'pilot.service');
      },
      available: () => systemctl('show', '--property=Version').then(() => true, () => false),
      // The command fails for a service that is off.
      startsAtLogin: () => systemctl('is-enabled', '--quiet', 'pilot.service').then(() => true, () => false),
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
      async start() { await stop(); await this.atLogin(true); await run('launchctl', 'bootstrap', domain, file); },
      async atLogin(on: boolean) { await run('launchctl', on ? 'enable' : 'disable', `${domain}/${label}`); },
      available: async () => true,
      startsAtLogin: async () => !new RegExp(`"${label}" => (?:disabled|true)`).test(await run('launchctl', 'print-disabled', domain)),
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

const system = { platform: process.platform as NodeJS.Platform, home: homedir(),
  run: async (command: string, ...args: string[]) => (await promisify(execFile)(command, args)).stdout };

/** The background service of this account, and whether it belongs to this copy of Pilot. */
async function readService(configPath: string, { platform, home, run }: typeof system) {
  const manager = createManager(run, platform, home);
  // The installer's launcher starts the newest version.
  const text = manager.text({
    args: installedHome ? [join(installedHome, 'pilot')] : [process.execPath, fileURLToPath(new URL('../dist/server.mjs', import.meta.url))],
    cwd: process.cwd(),
    // Tools and MCP servers find programs where this terminal does. pnpm adds folders of its own.
    env: { PATH: process.env.PATH!.split(':').filter(path => !path.includes('/node_modules/')).join(':'), ...process.env.PILOT_CONFIG !== undefined && { PILOT_CONFIG: configPath }, PILOT_SERVICE: '1' }
  });
  const current = await readFile(manager.file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  const own = !!current?.includes(mark);
  const starts = (text: string) => text.match(/^ExecStart=.*$|<key>ProgramArguments<\/key>.*$/m)?.[0];
  const write = async () => { await mkdir(dirname(manager.file), { recursive: true }); await writeFile(manager.file, text); };
  return { manager, current, own, same: own && starts(current!) === starts(text), write };
}

/** Settings decides whether Pilot starts when its owner logs in. The Pilot that runs now is left alone. */
export function mountLoginStart(api: Hono, configPath: string, on = system) {
  async function read() {
    const service = await readService(configPath, on).catch(() => undefined);
    // Another copy of Pilot, or a service that someone else made, is not for this page to change.
    if (!service || service.current !== undefined && !service.same || !await service.manager.available()) return;
    return { ...service, on: service.same && await service.manager.startsAtLogin() };
  }
  api.get('/login-start', async c => {
    const service = await read();
    return c.json(service ? { on: service.on, background: !!process.env.PILOT_SERVICE } : {});
  });
  api.put('/login-start', async c => {
    const wanted = (await body(c, choice)).on, service = await read();
    if (!service) throw new RuntimeError(409, 'This Pilot cannot change what starts on its computer.');
    if (wanted && !service.same) await service.write();
    if (wanted !== service.on) await service.manager.atLogin(wanted).catch((error: { stderr?: string; message: string }) => {
      throw new RuntimeError(502, 'The system did not change this. It says: ' + (error.stderr?.trim() || error.message));
    });
    return c.json({ on: wanted, background: !!process.env.PILOT_SERVICE });
  });
}

export async function runServiceCommand(args: readonly string[], file: ConfigFile, config: Awaited<ReturnType<typeof loadConfig>>, { wait = 30_000, ...on } = { ...system, wait: 30_000 }) {
  const [command, ...rest] = args;
  if (rest.length || command !== undefined && !['on', 'off', 'restart'].includes(command)) throw new Error(usage);
  const { manager, current, own, same, write } = await readService(file.path, on);
  if (command === undefined && same && !await manager.startsAtLogin()) return `Pilot can run in the background, but does not start when you log in. To change that, run ${commandName} service on.`;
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
  // Starting it turns this on. A restart keeps what Settings says.
  const atLogin = command === 'on' || await manager.startsAtLogin();
  if (command === 'on') await write();
  const problem = await manager.start().then(() => '', (error: { stderr?: string; message: string }) => '\n' + (error.stderr?.trim() || error.message));
  const { base } = await readWebBuild();
  if (problem || !await answers(config.localOrigin + base + 'healthz', AbortSignal.timeout(wait))) {
    if (command === 'on') await manager.remove().catch(() => rm(manager.file, { force: true }));
    throw new Error(`Pilot did not start in the background${command === 'on' ? ', so this is off again' : ''}. ${problem ? 'The system says:' + problem
      : `Start it with ${installedHome ? 'pilot' : 'pnpm start'} to see why, or run: ${manager.logs}`}`);
  }
  if (!atLogin) await manager.atLogin(false);
  if (command === 'restart') return 'Restarted Pilot.';
  const missing = keys.filter(key => process.env[key]);
  return ['Pilot runs in the background now, and starts when you log in.', await manager.note(),
    missing.length ? `It does not get ${missing.join(', ')} from this terminal. Add keys in Settings → Providers.` : undefined,
    '', await runSignInCommand(config)].filter(line => line !== undefined).join('\n');
}
