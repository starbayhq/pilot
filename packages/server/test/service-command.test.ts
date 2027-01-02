import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { launchAgent, runServiceCommand, systemdUnit } from '../src/service-command.ts';

vi.mock('../src/sign-in.ts', () => ({ readWebBuild: async () => ({ web: '/web', base: '/' }), runSignInCommand: async () => 'The link' }));

/** One that the system never picks by itself, so that no other test gets it in the meantime. */
async function freePort() {
  for (;;) {
    const port = randomInt(30_001, 32_768), probe = createServer().listen(port, '127.0.0.1');
    try { await once(probe, 'listening'); } catch { continue; }
    probe.close();
    await once(probe, 'close');
    return port;
  }
}

/** A home folder, a free port and a service manager that runs a small server in place of Pilot. */
async function computer(platform: 'linux' | 'darwin', { healthy = true } = {}) {
  const home = await mkdtempDisposable(join(tmpdir(), 'pilot-service-'));
  onTestFinished(() => home.remove());
  vi.stubEnv('XDG_CONFIG_HOME', '');
  vi.stubEnv('PATH', '/tools/bin:/repo/node_modules/.bin:/usr/bin');
  for (const key of ['PILOT_CONFIG', 'OPENAI_API_KEY']) vi.stubEnv(key, undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const port = await freePort();
  const path = join(home.path, 'config.toml');
  await writeFile(path, `[server]\nport = ${port}`);
  const calls: string[] = [];
  let pilot: ReturnType<typeof createServer> | undefined;
  const open = async (status = 200) => {
    pilot = createServer((_request, response) => { response.statusCode = status; response.end(); }).listen(port, '127.0.0.1');
    await once(pilot, 'listening');
  };
  const close = async () => { const server = pilot; pilot = undefined; if (server) { server.close(); server.closeAllConnections(); await once(server, 'close'); } };
  onTestFinished(close);
  const config = await loadConfig(path), parsed = { path, parsed: {} };
  return {
    calls, open, close,
    file: join(home.path, platform === 'linux' ? '.config/systemd/user/pilot.service' : 'Library/LaunchAgents/com.starbayhq.pilot.plist'),
    service: (...args: string[]) => runServiceCommand(args, parsed, config, { platform, home: home.path, wait: 1000, async run(command, ...args) {
      calls.push([command, ...args.filter(arg => arg !== '--user' && arg !== '--quiet')].join(' '));
      if (command === 'loginctl') return 'Linger=no\n';
      if (args[0] === 'print' && !pilot) throw new Error('Could not find the service.');
      if (/^(?:restart|bootstrap)$/.test(args.find(arg => !arg.startsWith('-'))!)) await open(healthy ? 200 : 500);
      if (/^(?:stop|disable|bootout)$/.test(args.find(arg => !arg.startsWith('-'))!)) await close();
      return '';
    } })
  };
}

it('runs Pilot in the background with systemd until it is turned off', async () => {
  const { service, calls, file, close } = await computer('linux');
  vi.stubEnv('OPENAI_API_KEY', 'secret-key');
  expect(await service()).toContain('Pilot does not run in the background.');
  expect(await service('off')).toBe('Pilot does not run in the background.');
  expect(await service('on')).toBe(['Pilot runs in the background now, and starts when you log in.',
    'It stops when you log out. To keep it running after that, for example on a server, run: loginctl enable-linger',
    'It does not get OPENAI_API_KEY from this terminal. Add keys in Settings → Account.', '', 'The link'].join('\n'));
  expect(calls).toEqual(['systemctl daemon-reload', 'systemctl enable pilot.service', 'systemctl restart pilot.service', expect.stringMatching(/^loginctl show-user/)]);
  const unit = await readFile(file, 'utf8');
  expect(unit).toContain('Environment="PATH=/tools/bin:/usr/bin"\n');
  expect(unit).not.toContain('secret-key');
  expect(await service()).toContain('Pilot runs in the background.');
  calls.length = 0;
  expect(await service('restart')).toBe('Restarted Pilot.');
  expect(calls).toEqual(['systemctl stop pilot.service', 'systemctl daemon-reload', 'systemctl enable pilot.service', 'systemctl restart pilot.service']);
  await close();
  expect(await service('off')).toBe('Pilot no longer runs in the background. Your chats stay.');
  await expect(stat(file)).rejects.toThrow();
  await expect(service('restart')).rejects.toThrow('run pnpm service on');
  await expect(service('start')).rejects.toThrow('Usage: pnpm service');
});

it('runs Pilot in the background with launchd and waits for the one before to end', async () => {
  const { service, calls, file } = await computer('darwin');
  const domain = 'gui/' + process.getuid!(), name = domain + '/com.starbayhq.pilot';
  expect(await service('on')).toContain('Pilot runs in the background now');
  expect(calls).toEqual(['launchctl bootout ' + name, 'launchctl print ' + name, `launchctl bootstrap ${domain} ${file}`]);
  expect(await service('off')).toContain('Your chats stay.');
  await expect(stat(file)).rejects.toThrow();
});

it('leaves alone what it did not make, and undoes a start that fails', async () => {
  const { service, file, open, close, calls } = await computer('linux', { healthy: false });
  await open();
  await expect(service('on')).rejects.toThrow('press Ctrl+C there');
  await close();
  await expect(service('on')).rejects.toThrow(/did not start in the background, so this is off again\. Start it with pnpm start/);
  await expect(stat(file)).rejects.toThrow();
  await mkdir(dirname(file), { recursive: true });
  calls.length = 0;
  for (const text of ['[Service]\nExecStart=mine', systemdUnit({ args: ['/other/pilot'], cwd: '/other', env: {} })]) {
    await writeFile(file, text);
    await expect(service('on')).rejects.toThrow(text.includes('Written by Pilot') ? 'Another copy of Pilot' : 'Pilot did not make');
    expect(await readFile(file, 'utf8')).toBe(text);
  }
  expect(calls).toEqual([]);
});

it('keeps special characters in folders literal', () => {
  const program = { args: ['/home/a b/50% "$x"\\pilot'], cwd: '/home/a b/50%', env: { PATH: '/a & <b>:/100%' } };
  const unit = systemdUnit(program);
  expect(unit).toContain(String.raw`ExecStart="/home/a b/50%% \"$$x\"\\pilot"`);
  expect(unit).toContain('WorkingDirectory=/home/a b/50%%\n');
  expect(unit).toContain('Environment="PATH=/a & <b>:/100%%"\n');
  expect(launchAgent(program, '/log')).toContain('<key>PATH</key><string>/a &#38; &#60;b&#62;:/100%</string>');
});
