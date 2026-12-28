import { RuntimeError } from '@starbayhq/pilot-core';

// Node's fetch hides TLS errors behind "fetch failed". The cause can contain private addresses.
export function certificateProblem(error: unknown) {
  const code = error instanceof TypeError && (error.cause as NodeJS.ErrnoException | undefined)?.code;
  if (code && (code.includes('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')) {
    return 'could not verify the server’s TLS certificate. Check the server address and whether Node trusts its certificate chain';
  }
}

export function signInUrl(input: string | URL, origin?: string) {
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.hash || origin && url.origin !== origin ||
    url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new RuntimeError(400, 'Use HTTPS (or HTTP on localhost), without credentials, fragments or a change of host.');
  }
  return url;
}

// These are small JSON documents. Check every hop before sending anything, including POST bodies.
export async function signInFetch(url: URL, init: RequestInit = {}) {
  const timeout = AbortSignal.timeout(10_000);
  const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
  for (let redirects = 0; ; redirects++) {
    const res = await fetch(url, { ...init, signal, redirect: 'manual' }).catch(error => {
      const problem = certificateProblem(error);
      if (problem) throw new RuntimeError(502, 'Pilot ' + problem + '.');
      throw error;
    });
    if ((res.status === 403 || res.status === 503) && /^text\/html\b/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel();
      // The sign-in of a forum goes on waiting after a 502.
      throw new RuntimeError(res.status === 403 ? 400 : 502, `The server sent a web page instead of sign-in data (HTTP ${res.status}). Try again later, or ask its admin whether a browser check is blocking Pilot.`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const location = res.headers.get('location');
      if (!location || redirects >= 3 || init.method === 'POST' && res.status < 307) throw new Error();
      const next = new URL(location, url);
      if (next.origin !== url.origin) throw new RuntimeError(400, 'The server redirects Pilot to another host. Open its address in your browser and use the one you arrive at.');
      url = signInUrl(next);
      continue;
    }
    if (!res.body) return res;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.byteLength;
      if (bytes > 256 * 1024) throw new Error();
      chunks.push(chunk);
    }
    return new Response(Buffer.concat(chunks), { status: res.status, headers: res.headers });
  }
}
