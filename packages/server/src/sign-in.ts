import { realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { loadConfig } from './config.ts';
import { readAccessToken, signInCode } from './auth.ts';

/** The built page and the path that it was built for, such as / or /ai/. */
export async function readWebBuild() {
  const web = await realpath(fileURLToPath(new URL('../../web/build/', import.meta.url))).catch(() => { throw new Error('Run pnpm build before starting the server.'); });
  const base = (await readFile(join(web, 'pilot-base-path.txt'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Rebuild the web client with pnpm build before starting the server.');
    throw error;
  })).trim();
  if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Invalid web build base path. Rebuild with pnpm build.');
  return { web, base };
}

// The browser keeps what follows # to itself, so no log on the way gets the code.
export const signInLink = (url: string, token: string) => url + '#sign-in=' + signInCode(token);

export async function runSignInCommand({ origin, authMode, dataDir }: Awaited<ReturnType<typeof loadConfig>>) {
  const url = origin + (await readWebBuild()).base;
  if (authMode === 'passkey') return `Sign in with your passkey at ${url}`;
  const token = await readAccessToken(dataDir).catch(error => { throw error.code === 'ENOENT' ? new Error('Start Pilot first. It makes the access token.') : error; });
  return `${signInLink(url, token)}\nThis link signs you in once, in the next ten minutes, while Pilot runs.`;
}
