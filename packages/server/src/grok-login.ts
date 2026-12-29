import { randomUUID } from 'node:crypto';
import type { AuthInteraction } from '@earendil-works/pi-ai';
import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { body, emptyBody } from './request.ts';

interface GrokProvider {
  status(): { connected: boolean; model: string; problem?: string };
  login(interaction: AuthInteraction): Promise<void>;
  logout(): Promise<void>;
}

interface Attempt {
  id: string;
  owner: AbortSignal;
  cancel: AbortController;
  device?: { url: string; userCode: string };
  error?: string;
}

const lifetime = 10 * 60_000;
const expired = 'Sign-in expired. Start a new sign-in to retry.';

function loginFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Device flow timed out') || message === 'xAI device code expired') return expired;
  if (message === 'xAI device authorization was denied') return 'Grok sign-in was denied. Start a new sign-in to retry.';
  return 'Sign-in did not complete. Check your Grok account access and retry.';
}

function verificationUrl(input: string, userCode: string) {
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !/(^|\.)(x\.ai|grok\.com)$/.test(url.hostname) || !userCode.trim()) return;
  // Pi can supply a prefilled link. Only the displayed code belongs in its query.
  if ([...url.searchParams.values()].every(value => value === userCode)) return url.href;
}

// Pi polls xAI and stores the grant. Only the initiating session gets the verification link and user code.
export function grokLogin(provider: GrokProvider, shutdown?: AbortSignal) {
  const stop = new AbortController();
  const closing = shutdown ? AbortSignal.any([stop.signal, shutdown]) : stop.signal;
  let attempt: Attempt | undefined;
  let pending: Promise<void> | undefined;

  function status(owner: AbortSignal) {
    const { connected, model, problem } = provider.status();
    if (!attempt || attempt.owner !== owner || owner.aborted || closing.aborted) return { connected, model, problem };
    const { id, error, device } = attempt;
    const status = error ? 'failed' : device ? 'ready' : 'pending';
    return { connected, model, attempt: { id, status, error, ...device } };
  }

  async function run(current: Attempt) {
    const { owner, cancel } = current;
    const signal = AbortSignal.any([owner, closing, cancel.signal]);
    const fail = (message: string) => {
      current.device = undefined;
      current.error = message;
      cancel.abort();
    };
    const deadline = Date.now() + lifetime;
    let timer = setTimeout(fail, lifetime, expired).unref();
    try {
      await provider.login({
        signal,
        async prompt() { throw new Error('Unexpected Grok sign-in prompt.'); },
        notify(event) {
          if (signal.aborted || current !== attempt || current.error || event.type !== 'device_code') return;
          const { userCode, expiresInSeconds } = event;
          const url = verificationUrl(event.verificationUriComplete ?? event.verificationUri, userCode);
          if (!url) return fail('Could not verify the Grok sign-in link. Start a new sign-in to retry.');
          current.device = { url, userCode };
          if (expiresInSeconds !== undefined) {
            clearTimeout(timer);
            timer = setTimeout(fail, Math.min(expiresInSeconds * 1000, deadline - Date.now()), expired).unref();
          }
        }
      });
    } catch (error) {
      if (!signal.aborted) current.error = loginFailure(error);
    } finally {
      clearTimeout(timer);
      current.device = undefined;
      if (!current.error) attempt = undefined;
    }
  }

  function available(owner: AbortSignal, resume?: Attempt) {
    if (closing.aborted || owner.aborted) throw new HTTPException(409, { message: 'This session is closing.' });
    if (pending && resume?.owner !== owner) throw new HTTPException(409, { message: 'An account change is in progress.' });
  }

  function start(owner: AbortSignal) {
    available(owner, attempt);
    const { connected, problem } = provider.status();
    if (problem) throw new HTTPException(409, { message: problem });
    if (pending || connected) return status(owner);
    attempt = { id: randomUUID(), owner, cancel: new AbortController() };
    pending = run(attempt).finally(() => { pending = undefined; });
    return status(owner);
  }

  async function cancel(owner: AbortSignal, id: string) {
    if (attempt?.owner !== owner || attempt.id !== id) throw new HTTPException(404, { message: 'Sign-in attempt not found.' });
    attempt.cancel.abort();
    attempt = undefined;
    await pending;
  }

  async function unlink(owner: AbortSignal) {
    available(owner);
    attempt = undefined;
    try {
      pending = provider.logout();
      await pending;
    } catch { throw new HTTPException(500, { message: 'Could not disconnect Grok. Check storage on the Pilot host and retry.' }); }
    finally { pending = undefined; }
    return status(owner);
  }

  async function close() {
    stop.abort();
    attempt = undefined;
    await pending?.catch(() => {});
  }
  return { status, start, cancel, unlink, close };
}

export function mountGrokLogin(api: Hono, login: ReturnType<typeof grokLogin>, session: (c: Context) => AbortSignal) {
  const provider = api.basePath('/providers/xai');
  provider.get('/status', c => c.json(login.status(session(c))));
  provider.post('/login', async c => {
    await body(c, emptyBody);
    return c.json(login.start(session(c)), 202);
  });
  provider.delete('/login/:id', async c => {
    await login.cancel(session(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  provider.delete('/connection', async c => c.json(await login.unlink(session(c))));
}
