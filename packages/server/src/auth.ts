import { createHmac, hash, randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateFile } from './private-file.ts';

export async function loadAccessToken(dataDir: string) {
  const path = join(dataDir, 'access-token');
  try {
    await writeFile(path, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readAccessToken(dataDir);
}
export async function readAccessToken(dataDir: string) {
  const token = (await readPrivateFile(join(dataDir, 'access-token'), 256)).trim();
  if (!/^[\w-]{43}$/.test(token)) throw new Error('Invalid access-token file. Move it aside while Pilot is stopped to generate a new token.');
  return token;
}

const linkMs = 10 * 60 * 1000;
const sign = (token: string, made: string) => made + '.' + createHmac('sha256', token).update('sign-in link ' + made).digest('base64url');
/** A code that signs in once, for the next ten minutes. Anyone who can read the access token can make one. */
export const signInCode = (token: string) => sign(token, Date.now().toString(36));

export const sessionSeconds = 12 * 60 * 60;
export const cookieName = 'pilot_session';
export const tokenDigest = (value: string) => hash('sha256', value, 'buffer');

export function sessions(accessToken?: string) {
  const valid = new Map<string, {
    controller: AbortController; expires: number; timer: NodeJS.Timeout; credential?: string
  }>();
  const key = accessToken === undefined ? undefined : tokenDigest(accessToken);
  const same = (a: Buffer, value: string) => timingSafeEqual(a, tokenDigest(value));
  // Codes from before this start could have been used already. Nothing remembers that.
  const started = Date.now(), used = new Map<string, number>();

  function end(id?: string) {
    if (!id) return;
    const value = valid.get(id);
    if (!value) return;
    valid.delete(id);
    clearTimeout(value.timer);
    value.controller.abort();
  }

  function signal(id?: string) {
    const value = id ? valid.get(id) : undefined;
    if (value && value.expires > Date.now()) return value.controller.signal;
    end(id);
  }

  function issue(credential?: string) {
    // A single-user host retains at most 32 browser sessions.
    if (valid.size >= 32) end(valid.keys().next().value);
    const id = randomBytes(32).toString('base64url');
    const timer = setTimeout(() => end(id), sessionSeconds * 1000).unref();
    valid.set(id, { controller: new AbortController(), expires: Date.now() + sessionSeconds * 1000, timer, credential });
    return id;
  }

  return {
    login(token: string) {
      if (key && same(key, token)) return issue();
    },
    /** Sign in with the code of a link. */
    redeem(code: string) {
      const [made = ''] = code.split('.', 1), at = parseInt(made, 36), now = Date.now();
      if (accessToken === undefined || !same(tokenDigest(sign(accessToken, made)), code)) return;
      for (const [code, end] of used) if (end <= now) used.delete(code);
      if (!(at >= started && now < at + linkMs) || used.has(code)) return;
      used.set(code, at + linkMs);
      return issue();
    },
    revoke(credential?: string) {
      for (const [id, value] of valid) {
        if (credential === undefined || credential === value.credential) end(id);
      }
    },
    issue, signal, end
  };
}
