import { createHmac, hash, randomBytes, timingSafeEqual } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';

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

export type KeptSession = { id: string; expires: number; credential?: string };
const keptPath = (dataDir: string) => join(dataDir, 'session-after-update');
/** An update from Settings restarts Pilot. Whoever started it stays signed in, if Pilot is back within five minutes. */
export const keepSession = (dataDir: string, session: KeptSession) =>
  replacePrivateFile(keptPath(dataDir), JSON.stringify({ ...session, until: Date.now() + 5 * 60 * 1000 }));
export async function takeKeptSession(dataDir: string): Promise<KeptSession | undefined> {
  const text = await readPrivateFile(keptPath(dataDir), 1024).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!text) return;
  await rm(keptPath(dataDir));
  const { until, ...session } = JSON.parse(text);
  if (Date.now() < until) return session;
}

export function sessions(accessToken?: string, kept?: KeptSession) {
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

  function add({ id, expires, credential }: KeptSession) {
    valid.set(id, { controller: new AbortController(), expires, timer: setTimeout(() => end(id), expires - Date.now()).unref(), credential });
  }
  if (kept) add(kept);

  function issue(credential?: string) {
    // A single-user host retains at most 32 browser sessions.
    if (valid.size >= 32) end(valid.keys().next().value);
    const id = randomBytes(32).toString('base64url');
    add({ id, expires: Date.now() + sessionSeconds * 1000, credential });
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
    /** What another start needs to take this session over. */
    keep(id: string): KeptSession | undefined {
      const value = valid.get(id);
      return value && { id, expires: value.expires, credential: value.credential };
    },
    issue, signal, end
  };
}
