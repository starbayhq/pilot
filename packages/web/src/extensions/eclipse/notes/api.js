import { apiPath } from '../../../lib/api';

const endpoint = apiPath('extensions/eclipse/notes');
export const logbook = apiPath('extensions/mcp.logbook/');

export const saveToLogbook = payload => request('notes', { method: 'POST', payload, base: logbook });

export async function request(path = '', { method = 'GET', payload, signal, keepalive = false, base = endpoint } = {}) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  let response;
  try {
    response = await fetch(base + path, {
      method, body, signal,
      headers: body && { 'Content-Type': 'application/json' },
      // Browsers reject keepalive requests with bodies larger than 64 KiB.
      keepalive: keepalive && (!body || new TextEncoder().encode(body).length <= 64 * 1024)
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new Error('Could not reach Pilot.', { cause });
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    if (response.status === 404 && data?.error === 'Extension is disabled.') {
      throw Object.assign(new Error('Enable the Eclipse host module in Pilot to use notes.'), { status:404 });
    }
    const message = data?.error || (response.status === 401 ? 'Sign in to Pilot to access notes.'
      : 'Could not reach Eclipse notes. Check that the Eclipse host module is enabled.');
    throw Object.assign(new Error(message), { status: response.status, note: data?.note, missing: response.status === 404 && data?.error === 'Note not found.' });
  }
  return data;
}

const prefix = 'pilot.eclipse.' + import.meta.env.BASE_URL + '.notes.';
export function read(key, fallback = '') {
  try { return localStorage.getItem(prefix + key) ?? fallback; } catch { return fallback; }
}
export function remember(key, value) {
  try { localStorage.setItem(prefix + key, value); } catch { /* Preferences are optional. */ }
}
