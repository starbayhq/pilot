import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { defineMiddleware } from 'hono/handler';
import { uploadLimit } from '@starbayhq/pilot-core/contracts';
import { isPublicPasskeyPost } from './passkeys.ts';

/** `origin` is the address that the browser uses. Without one, Pilot doesn't answer there. */
export function hostGuard(origin: (c: Context) => string | undefined) {
  return defineMiddleware(async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Cross-Origin-Opener-Policy', 'same-origin'); // A site that opened Pilot can't move its tab later.
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-DNS-Prefetch-Control', 'off'); // A host name in a link can carry private text.
    if (!origin(c)) return c.json({ error: 'Unrecognized host. Open the URL in Pilot’s startup log.' }, 403);
    await next();
  });
}

export function apiGuard({ origin, basePath, passkeyAuth, session }: {
  origin: (c: Context) => string | undefined; basePath: string; passkeyAuth: boolean; session: (c: Context) => AbortSignal;
}) {
  const limitJson = bodyLimit({ maxSize: 128 * 1024, onError: c => c.json({ error: 'Request body exceeds 128 KiB.' }, 413) });
  const limitExtension = bodyLimit({ maxSize: 8 * 1024 * 1024, onError: c => c.json({ error: 'Extension request exceeds 8 MiB.' }, 413) });
  const limitUpload = bodyLimit({ maxSize: uploadLimit, onError: c => c.json({ error: 'A file must be 10 MiB or smaller.' }, 413) });
  return defineMiddleware(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const read = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (!read && c.req.header('Origin') !== origin(c)) {
      return c.json({ error: 'The Origin header is missing or doesn’t match server.origin. Check the URL in Pilot’s startup log.' }, 403);
    }
    const path = c.req.path.slice(basePath.length);
    const publicAccess = read && path === '/api/v1/access';
    const publicLogin = c.req.method === 'POST'
      && (passkeyAuth ? isPublicPasskeyPost(path) : path === '/api/v1/session');
    if (!publicAccess && !publicLogin) session(c);
    if (path.startsWith('/api/v1/extensions/')) return limitExtension(c, next);
    return c.req.method === 'POST' && ['/api/v1/uploads', '/api/v1/addons/file'].includes(path) ? limitUpload(c, next) : limitJson(c, next);
  });
}
