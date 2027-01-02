import { createHmac, hash, randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { arr, num, obj, opt, str } from '@earendil-works/pi-schema';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';
import { compileRequest } from './request.ts';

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

/** A passkey is quick to use again. Without one, a new sign-in takes the computer that Pilot runs on. */
export const sessionSeconds = { token: 30 * 24 * 60 * 60, passkey: 12 * 60 * 60 };
const renewSeconds = 24 * 60 * 60, longestTimerMs = 2 ** 31 - 1;
export const cookieName = 'pilot_session';
export const tokenDigest = (value: string) => hash('sha256', value, 'buffer');

/** The ID is a digest, so the file lets nobody in. */
type SavedSession = { id: string; expires: number; credential?: string };
export type SessionStore = { saved: SavedSession[]; save(sessions: SavedSession[]): Promise<void> };
const savedSessions = compileRequest(arr(obj({ id: str(), expires: num(), credential: opt(str()) }), { maxItems: 32 }));

/** Who is signed in, across restarts. */
export async function openSessionStore(dataDir: string): Promise<SessionStore> {
  const path = join(dataDir, 'sessions.json');
  const failed = (event: string) => (error: NodeJS.ErrnoException) => console.error(JSON.stringify({ event, reason: error.code ?? error.message }));
  const saved = await readPrivateFile(path, 64 * 1024).then(text => {
    const sessions: unknown = JSON.parse(text);
    if (savedSessions.check(sessions)) return sessions;
    throw new Error('Unexpected contents.');
  }).catch(error => {
    if (error.code !== 'ENOENT') failed('sessions_unreadable')(error);
    return []; // Everyone signs in again, which replaces the file.
  });
  let writing = Promise.resolve();
  return { saved, save: sessions => writing = writing.then(() => replacePrivateFile(path, JSON.stringify(sessions))).then(() => {}, failed('sessions_not_saved')) };
}

/** Another secret, such as a new access token, ends all sessions. */
export function sessions({ accessToken, secret = accessToken!, seconds, store, known = () => true }: {
  accessToken?: string; secret?: string | Uint8Array; seconds: number; store?: SessionStore;
  /** Whether a key can still sign in. Pilot could have stopped between its removal and the end of its sessions. */
  known?: (credential?: string) => boolean;
}) {
  const valid = new Map<string, {
    controller: AbortController; expires: number; timer?: NodeJS.Timeout; credential?: string
  }>();
  const key = accessToken === undefined ? undefined : tokenDigest(accessToken);
  const same = (a: Buffer, value: string) => timingSafeEqual(a, tokenDigest(value));
  const digest = (id: string) => createHmac('sha256', secret).update('session ' + id).digest('base64url');
  // Codes from before this start could have been used already. Nothing remembers that.
  let codesFrom = Date.now();
  const used = new Map<string, number>();
  let saving = Promise.resolve();

  function save() {
    if (store) saving = store.save([...valid].map(([id, { expires, credential }]) => ({ id, expires, credential })));
  }
  function drop(ids: Iterable<string>) {
    let ended = 0;
    for (const id of ids) {
      const value = valid.get(id);
      if (!value) continue;
      valid.delete(id);
      clearTimeout(value.timer);
      value.controller.abort();
      ended++;
    }
    if (ended) save();
  }
  const end = (id?: string) => { if (id) drop([digest(id)]); };

  /** A timer can't wait for more than 24 days at once. */
  function watch(id: string) {
    const value = valid.get(id)!;
    clearTimeout(value.timer);
    const left = value.expires - Date.now();
    value.timer = setTimeout(() => value.expires > Date.now() ? watch(id) : drop([id]), Math.min(left, longestTimerMs)).unref();
  }
  function add({ id, expires, credential }: SavedSession) {
    valid.set(id, { controller: new AbortController(), expires, credential });
    watch(id);
  }
  for (const session of store?.saved ?? []) if (session.expires > Date.now() && known(session.credential)) add(session);

  function signal(id?: string) {
    const value = id ? valid.get(digest(id)) : undefined;
    if (value && value.expires > Date.now()) return value.controller.signal;
    end(id);
  }

  function issue(credential?: string) {
    // A single-user host retains at most 32 browser sessions.
    if (valid.size >= 32) drop([valid.keys().next().value!]);
    const id = randomBytes(32).toString('base64url');
    add({ id: digest(id), expires: Date.now() + seconds * 1000, credential });
    save();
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
      if (!(at >= codesFrom && now < at + linkMs) || used.has(code)) return;
      used.set(code, at + linkMs);
      return issue();
    },
    revoke(credential?: string) {
      drop([...valid].filter(([, value]) => credential === undefined || credential === value.credential).map(([id]) => id));
    },
    /** Move the end of a session that is in use, once a day. Returns whether the browser needs a new cookie. */
    renew(id?: string) {
      const value = id ? valid.get(digest(id)) : undefined, now = Date.now();
      if (!value || seconds <= renewSeconds || value.expires > now + (seconds - renewSeconds) * 1000) return false;
      value.expires = now + seconds * 1000;
      watch(digest(id!));
      save();
      return true;
    },
    others: (id: string) => valid.size - Number(valid.has(digest(id))),
    /** A link that one of them made before would let it in again. */
    endOthers(id: string) {
      const own = digest(id);
      codesFrom = Date.now() + 1;
      drop([...valid.keys()].filter(id => id !== own));
    },
    /** Settles once the file holds the last change. */
    saved: () => saving,
    issue, signal, end
  };
}
