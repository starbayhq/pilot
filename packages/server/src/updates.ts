import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { RuntimeError } from '@starbayhq/pilot-core';
import { obj, str } from '@earendil-works/pi-schema';
import type { Context, Hono } from 'hono';
import type { KeptSession } from './auth.ts';
import { body, compileRequest } from './request.ts';

const releases = 'https://github.com/starbayhq/pilot/releases';
const unreachable = () => { throw new RuntimeError(502, 'Could not reach GitHub. Check the connection of the computer that runs Pilot and try again.'); };

export async function newestVersion(signal?: AbortSignal, url = releases) {
  // The address of the newest release ends with its tag.
  const response = await fetch(url + '/latest', { method: 'HEAD', redirect: 'manual', signal }).catch(unreachable);
  const version = /\/tag\/v(\d+\.\d+\.\d+)$/.exec(response.headers.get('Location') ?? '')?.[1];
  return version ?? unreachable();
}

export function isNewer(version: string, than: string) {
  const [a, b] = [version, than].map(parts => parts.split('.').map(Number));
  const at = a!.findIndex((part, i) => part !== b![i]);
  return at >= 0 && a![at]! > b![at]!;
}

/** Run the installer of this version, as the line in the guide does. It checks what it downloads. */
async function install(home: string, version: string, url = releases) {
  const response = await fetch(`${url}/download/v${version}/install.sh`).catch(unreachable);
  if (!response.ok) unreachable();
  const script = await response.text();
  const shell = spawn('sh', [], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, PILOT_HOME: home.replace(/\/$/, ''), PILOT_UPDATING: '1' } });
  shell.stdin.on('error', () => {}); // It can end before it has read everything.
  shell.stdin.end(script);
  const [problem, [status]] = await Promise.all([text(shell.stderr), once(shell, 'close')]);
  if (status === 0) return;
  // The installer writes its reason last, below the progress of its downloads.
  const reason = problem.slice(problem.lastIndexOf('\r') + 1);
  throw new RuntimeError(502, reason.slice(reason.indexOf('\n')).trim() || 'The installer stopped. Run the install line in a terminal to see why.');
}

/** Delete the versions before this one. Only the newest does that, because an earlier one can still be running. */
export async function removeOldVersions(home: string, version: string) {
  const launcher = await readFile(join(home, 'pilot'), 'utf8').catch(() => '');
  const node = /^node='(.+)'$/m.exec(launcher)?.[1];
  if (!launcher.includes(`\nversion='${version}'\n`) || !node) return;
  for (const [folder, keep] of [['app', version], ['node', node]] as const) {
    for (const name of await readdir(join(home, folder))) if (name !== keep && /^\d+\.\d+\.\d+$/.test(name)) await rm(join(home, folder, name), { recursive: true, force: true });
  }
}

const choice = compileRequest(obj({ version: str({ pattern: '^\\d+\\.\\d+\\.\\d+$' }) }));

export type Updates = {
  version: string;
  /** The installer's folder. Without it, this copy was built from its source. */
  home?: string;
  /** End Pilot so that it starts again with the new version. Works only in the background. */
  restart?: (session?: KeptSession) => Promise<void>;
  url?: string;
};
export function mountUpdates(api: Hono, { version: current, home, restart, url }: Updates, session: (c: Context) => AbortSignal, keep: (c: Context) => KeptSession | undefined) {
  let running = false;
  api.get('/updates', async c => {
    const version = await newestVersion(AbortSignal.any([session(c), c.req.raw.signal, AbortSignal.timeout(10_000)]), url);
    return c.json({ version, newer: isNewer(version, current), installable: !!home, restarts: !!restart });
  });
  api.post('/updates', async c => {
    const { version } = await body(c, choice);
    if (!home) throw new RuntimeError(409, 'This Pilot was built from its source. Update it there.');
    if (!isNewer(version, current)) throw new RuntimeError(409, 'This version is not newer.');
    if (running) throw new RuntimeError(409, 'An update is running already.');
    running = true;
    try { await install(home, version, url); } finally { running = false; }
    await restart?.(keep(c));
    return c.json({ restarting: !!restart });
  });
}
