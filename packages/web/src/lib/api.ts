import { createContext } from 'svelte';
import type { ApiErrorCode } from '@starbayhq/pilot-core/contracts';

// Only active callers should lock the workspace. Stale requests and extension endpoints can also return 401.
export const [getUnauthorizedHandler, setUnauthorizedHandler] = createContext<(error: unknown) => boolean>();

export class ApiError extends Error {
  readonly status: number;
  readonly code?: ApiErrorCode;
  /** An MCP server signs its users in at this other address. The owner confirms it before Pilot goes there. */
  readonly authorizationServer?: string;
  constructor(status: number, message: string, code?: ApiErrorCode, authorizationServer?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.authorizationServer = authorizationServer;
  }
}

/** No answer came back. The request may have arrived all the same. */
export class Unreachable extends Error {
  constructor(cause?: unknown, message = 'Could not reach Pilot.') { super(message, { cause }); }
}
// A press on Stop or Approve must not wait on a dead connection for as long as the browser does.
export function controlTimeout(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function apiPath(path: string) {
  return import.meta.env.BASE_URL + 'api/v1/' + path;
}

export async function request<T>(path: string, init: RequestInit & { onHeaders?: (headers: Headers) => void }, fallback = 'Request failed'): Promise<T> {
  const lost = (cause: unknown) => {
    // A request that ran out of time never got an answer. The caller stopped any other.
    if (init.signal?.aborted && init.signal.reason?.name !== 'TimeoutError') throw cause;
    throw new Unreachable(cause);
  };
  const response = await fetch(apiPath(path), init).catch(lost);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    // Pilot explains its own errors. A proxy in front of it answers while Pilot restarts.
    if (response.status >= 502 && typeof body?.error !== 'string') throw new Unreachable();
    if (response.status === 413 && path === 'uploads') fallback += ' The file exceeds the server’s upload limit.';
    throw new ApiError(response.status, body?.error ?? fallback, body?.code, body?.authorizationServer);
  }
  init.onHeaders?.(response.headers);
  // The connection can also drop between the headers and the end of the body.
  return response.json().catch(lost);
}

export function api<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal) {
  return request<T>(path, data === undefined ? { method, signal } : {
    method, signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
}
