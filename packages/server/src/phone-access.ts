import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { bool, obj } from '@earendil-works/pi-schema';
import { RuntimeError } from '@starbayhq/pilot-core';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';
import { compileRequest } from './request.ts';

export const phoneChoice = compileRequest(obj({ on: bool() }));
export type PhoneAccess = { readonly origin?: string; turn(on: boolean): Promise<void> };

/** Whether only this computer can open the address. Tools such as Portless put names for 127.0.0.1 into its hosts file. */
export async function onlyHere(origin: string) {
  const { protocol, hostname } = new URL(origin);
  // The configuration takes HTTP only for an address of this computer.
  if (protocol === 'http:' || /(?:^|\.)localhost$/.test(hostname)) return true;
  const found = await lookup(hostname, { all: true }).catch(() => []);
  return found.length > 0 && found.every(({ address }) => address === '127.0.0.1' || address === '::1');
}

type Run = (...args: string[]) => Promise<string>;
type Failure = { code?: string | number; stdout?: string; stderr?: string; message: string };

const tailscale: Run = async (...args) => {
  // The command waits for the owner when the network doesn't allow this yet.
  const run = async (command: string) => (await promisify(execFile)(command, args, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
  return run('tailscale').catch(error => {
    // The Mac app brings the command along, but not on the PATH.
    if (error.code === 'ENOENT' && process.platform === 'darwin') return run('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
    throw error;
  });
};

const disconnected = 'Tailscale is not connected. Open it on Pilot’s computer, sign in and try again.';
function explain({ code, stdout = '', stderr = '', message }: Failure) {
  const said = stderr + '\n' + stdout, link = /https:\/\/login\.tailscale\.com\/[\w/?=&.%-]+/.exec(said)?.[0];
  if (code === 'ENOENT') return new RuntimeError(409, 'Tailscale is not installed on Pilot’s computer. Get it from https://tailscale.com/download, sign in and try again.');
  if (link) return new RuntimeError(409, `Tailscale needs your permission first. Open ${link} and try again.`);
  if (/access denied|permission denied/i.test(said)) return new RuntimeError(409, `Tailscale needs permission for this once. On Pilot’s computer, run \`sudo tailscale set --operator=${userInfo().username}\` in a terminal and try again.`);
  if (/logged out|not logged in|not running|to be running|is stopped/i.test(said)) return new RuntimeError(409, disconnected);
  return new RuntimeError(502, 'Tailscale did not do this. It says: ' + (stderr.trim() || message).slice(0, 300));
}

/**
 * Let the owner's other devices reach this Pilot. Tailscale Serve answers HTTPS inside the owner's network and forwards to
 * the local address. It uses Pilot's port there too, and so leaves what other apps serve alone. It remembers this across
 * restarts, and the file tells Pilot which address to accept.
 */
export async function openPhoneAccess(dataDir: string, local: string, run: Run = tailscale): Promise<PhoneAccess> {
  const file = join(dataDir, 'phone-address'), port = new URL(local).port || '443';
  const ask: Run = (...args) => run(...args).catch(error => { throw explain(error); });
  const saved = (await readPrivateFile(file, 512).catch(error => { if (error.code !== 'ENOENT') throw error; }))?.trim();
  let origin = saved && URL.canParse(saved) && saved.startsWith('https://') ? new URL(saved).origin : undefined;

  /** What Tailscale does with this port. */
  async function route() {
    type Served = { TCP?: Record<string, unknown>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>; AllowFunnel?: Record<string, boolean> } | null;
    const served: Served = JSON.parse(await ask('serve', 'status', '--json')), here = ([name]: [string, unknown]) => name.endsWith(':' + port);
    const targets = Object.entries(served?.Web ?? {}).filter(here).flatMap(([, { Handlers = {} }]) => Object.entries(Handlers).map(([path, { Proxy }]) => path + ' ' + Proxy));
    const ours = targets.length > 0 && targets.every(target => target === '/ ' + local);
    return { ours, taken: !ours && served?.TCP?.[port] !== undefined, public: Object.entries(served?.AllowFunnel ?? {}).some(entry => here(entry) && entry[1]) };
  }

  return {
    get origin() { return origin; },
    async turn(on) {
      if (!on) {
        origin = undefined;
        await rm(file, { force: true });
        try { if ((await route()).ours) await ask('serve', '--https=' + port, '--set-path=/', 'off'); }
        catch (error) {
          // Since the owner renamed the computer, this address leads nowhere.
          if (/handler does not exist/.test((error as Error).message)) return;
          throw new RuntimeError(502, 'Pilot no longer answers other devices, but Tailscale still has its address. ' + (error as Error).message);
        }
        return;
      }
      const { BackendState, Self } = JSON.parse(await ask('status', '--json', '--peers=false')) as { BackendState?: string; Self?: { DNSName?: string } };
      const name = Self?.DNSName?.replace(/\.$/, '');
      if (BackendState !== 'Running' || !name) throw new RuntimeError(409, disconnected);
      if ((await route()).taken) throw new RuntimeError(409, `Another app already uses port ${port} in Tailscale.`);
      const said = await ask('serve', '--bg', '--https=' + port, local), now = await route();
      // Without HTTPS in the network, some versions only print a notice and report success.
      if (!now.ours) throw explain({ stdout: said, message: 'It is still off.' });
      if (now.public) throw new RuntimeError(409, `Tailscale Funnel makes port ${port} public. Turn that off first.`);
      const next = new URL(`https://${name}:${port}`).origin;
      await replacePrivateFile(file, next + '\n');
      origin = next;
    }
  };
}
