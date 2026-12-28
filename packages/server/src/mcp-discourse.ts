import { constants, generateKeyPair, privateDecrypt, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { STATELESS_PROTOCOL_VERSION } from '@earendil-works/pi-mcp';
import { discoverOAuthServerInfo, type OAuthServerInfo } from '@earendil-works/pi-mcp/oauth';
import { RuntimeError } from '@starbayhq/pilot-core';
import type { McpServerView } from '@starbayhq/pilot-core/contracts';
import type { McpServer } from './mcp-config.ts';
import { signInFetch, signInUrl } from './mcp-signin.ts';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';

const invalid = () => new RuntimeError(400, 'The forum did not give Pilot a valid answer. Check the forum address and start again.');
const expired = () => new RuntimeError(400, 'The forum sign-in has expired. Start again in Settings → MCP servers.');

// Staff-only reads can expose email addresses, moderation records and server configuration.
const read = ['mcp:profile:read', 'mcp:content:read', 'mcp:groups:read', 'discourse-calendar:read', 'discourse-doc-categories:read_index'];
const write = [...read, 'mcp:content:write', 'discourse-reactions:write', 'discourse-solved:write', 'discourse-topic-voting:write'];
const admin = [...write, 'mcp:profile:write', 'mcp:groups:write', 'mcp:reports:read', 'mcp:repository:read', 'discourse-doc-categories:write_index',
  ...['categories', 'data-explorer', 'moderation', 'site-settings', 'tag-groups', 'themes', 'users', 'webhooks']
    .flatMap(key => ['mcp:' + key + ':read', 'mcp:' + key + ':write'])];

export function discourseScope(level: NonNullable<McpServer['discourse']>, info: OAuthServerInfo, privateMessages = false) {
  const offered = info.resourceMetadata?.scopes_supported;
  const issuer = info.authorizationServerMetadata?.scopes_supported;
  const personal = privateMessages ? ['mcp:drafts', 'mcp:private-messages', 'chat']
    .flatMap(key => level === 'read' ? [key + ':read'] : [key + ':read', key + ':write']) : [];
  const scopes = { read, write, admin }[level].concat(personal).filter(scope => offered?.includes(scope) && (!issuer || issuer.includes(scope)));
  if (!scopes.includes('mcp:profile:read')) throw invalid();
  return scopes.join(' ');
}

function unreachable(error: unknown): never {
  if (error instanceof RuntimeError) throw error;
  throw new RuntimeError(502, 'Pilot could not reach the forum safely. Check its address and try again.');
}

// Discourse puts both documents below the forum's base path, even when it is not the origin.
export async function discourseDiscovery(site: string) {
  const resourceMetadataUrl = signInUrl(site + '/.well-known/oauth-protected-resource/mcp');
  const response = await signInFetch(resourceMetadataUrl, { headers: { Accept: 'application/json' } }).catch(unreachable);
  if (response.status === 404) return;
  if (!response.ok) throw new RuntimeError(502, `Could not check the forum’s MCP server (HTTP ${response.status}). Try again later.`);
  const info = await discoverOAuthServerInfo(site + '/mcp', {
    resourceMetadataUrl, authorizationServerMetadataUrl: signInUrl(site + '/.well-known/oauth-authorization-server'),
    fetch: async (input, init) => String(input) === resourceMetadataUrl.href ? response : signInFetch(signInUrl(input, resourceMetadataUrl.origin), init)
  }).catch(error => { throw error instanceof RuntimeError ? error : invalid(); });
  const { resourceMetadata: resource, authorizationServerMetadata: auth } = info;
  if (resource?.resource !== site + '/mcp' || !resource.authorization_servers?.includes(site) || auth?.issuer !== site ||
    auth.authorization_endpoint !== site + '/oauth2/mcp/authorize' || auth.token_endpoint !== site + '/oauth2/mcp/token' ||
    auth.registration_endpoint && auth.registration_endpoint !== site + '/oauth2/mcp/register') {
    throw new RuntimeError(400, 'The forum’s sign-in details don’t match this address. Open a topic on the forum, copy the link from your browser’s address bar and try again.');
  }
  discourseScope('read', info);
  return info;
}

type Pair = { site: string; user_api_key: string; user_api_client_id: string };
type Pending = {
  site: string; write: boolean; privateMessages: boolean; clientId: string; nonce: string; key?: KeyObject; device?: string;
  stop: AbortController; expires: number; timer: NodeJS.Timeout; message?: string;
};

async function forum(site: string, path: string, init: RequestInit) {
  const response = await signInFetch(signInUrl(site + '/user-api-key/' + path), init).catch(unreachable);
  const { status } = response;
  if (status === 429 || status >= 500) throw new RuntimeError(502, `The forum is not available right now (HTTP ${status}). Try again later.`);
  if (!response.ok) throw new RuntimeError(400, `The forum refused the request (HTTP ${status}). Check that it allows user API keys.`);
  return response;
}

async function post(site: string, path: string, body: object, signal?: AbortSignal) {
  const response = await forum(site, path, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return response.json().catch(() => { throw invalid(); });
}

// Only Pilot's own profiles belong to the entry. Never delete or send a key from a user-supplied --profile path.
// Go by the file name: a restored backup lives in another directory than the one in the entry.
function profile(data: string, server: McpServer) {
  if (!('command' in server) || !/^discourse(-\d+)?$/.test(server.name) || server.args?.[4] !== '--profile') return;
  const file = basename(server.args[5] ?? '');
  const prefix = 'mcp-' + server.name + '-';
  if (file.startsWith(prefix) && /^[a-f0-9-]{36}\.json$/.test(file.slice(prefix.length))) return join(data, file);
}

async function pair(path: string): Promise<Pair> {
  const { auth_pairs: [key] } = JSON.parse(await readPrivateFile(path, 16 * 1024));
  return key;
}

export async function discourseProgram(data: string, server: McpServer) {
  const path = profile(data, server);
  if (!path || !('command' in server)) return;
  const { site, user_api_key } = await pair(path);
  server.credentials = [user_api_key];
  // @discourse/mcp 0.4.1 uses fetch for its API and uploads. A redirect must never carry
  // User-Api-Key to another origin, even when an upload redirects or a tool takes an absolute URL.
  // Many forums keep uploads in an object store. Follow their own redirect there once, by HTTPS and without any header.
  const guard = `const send = globalThis.fetch, uploads = new Set();
    globalThis.fetch = async (input, init) => {
      const url = new URL(input), manual = init?.redirect === "manual";
      const own = url.origin === ${JSON.stringify(signInUrl(site).origin)};
      if (!own && !uploads.delete(url.href)) throw new Error("Unexpected forum address");
      const res = await send(url, own ? { ...init, redirect: manual ? "manual" : "error" } : { signal: init?.signal, redirect: "manual" });
      const location = manual && res.headers.get("location");
      const next = location && URL.parse(location, url);
      if (next && next.protocol === "https:") uploads.add(next.href);
      return res;
    };`;
  return { profile: path, args: server.args!.with(5, path), env: { NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(guard).toString('base64') } };
}

export async function removeDiscourse(data: string, server: McpServer, next?: McpServer) {
  const path = profile(data, server);
  if (path && !(next && path === profile(data, next))) await revoke(path);
}

/** The profiles that no server uses, because Pilot stopped during a sign-in or a removal. */
export async function removeUnusedProfiles(data: string, servers: readonly McpServer[]) {
  const files = (await readdir(data)).filter(file => /^mcp-discourse(-\d+)?-[a-f0-9-]{36}\.json$/.test(file));
  const unused = files.filter(file => !servers.some(server => 'command' in server &&
    // The arguments of a server with a problem are unknown until its variable is back.
    (server.problem ? file.slice(4, -42) === server.name : server.args?.some(arg => basename(arg) === file))));
  await Promise.all(unused.map(file => revoke(join(data, file))));
}

async function revoke(path: string) {
  try {
    const { site, user_api_key, user_api_client_id } = await pair(path);
    const res = await forum(site, 'revoke', { method: 'POST', headers: {
      'User-Api-Key': user_api_key, 'User-Api-Client-Id': user_api_client_id, Accept: 'application/json'
    } });
    if ((await res.json()).success !== 'OK') throw invalid();
  } catch {
    throw new RuntimeError(502, 'Pilot removed the server but the forum did not confirm revocation. Revoke Pilot’s key in your forum preferences.');
  } finally { await rm(path, { force: true }); }
}

export function discourseSignIn(data: string, taken: (name: string) => boolean, add: (name: string, entry: Record<string, unknown>, signal?: AbortSignal) => Promise<{ name: string; discard(): Promise<unknown> }>) {
  const pending = new Map<string, Pending>();

  function nextName() {
    let name = 'discourse';
    for (let i = 2; taken(name) || pending.has(name); i++) name = 'discourse-' + i;
    return name;
  }

  function cancel(name: string) {
    const p = pending.get(name);
    if (!p) return false;
    clearTimeout(p.timer);
    p.stop.abort();
    return pending.delete(name);
  }

  async function finish(name: string, payload: string, device = false) {
    const p = pending.get(name);
    if (!p?.key || !!p.device !== device || p.expires <= Date.now()) throw expired();
    const { key, site, clientId } = p;
    p.key = undefined;
    let user_api_key: string;
    try {
      const padding = device ? constants.RSA_PKCS1_OAEP_PADDING : constants.RSA_PKCS1_PADDING;
      const answer = JSON.parse(privateDecrypt({ key, padding }, Buffer.from(payload, 'base64')).toString());
      if (answer.nonce !== p.nonce || typeof answer.key !== 'string' || !/^[a-f0-9]{32}$/i.test(answer.key)) throw invalid();
      user_api_key = answer.key;
    } catch { throw invalid(); }
    const path = join(data, `mcp-${name}-${clientId}.json`);
    const args = ['-y', '@discourse/mcp@0.4.1', '--site', site, '--profile', path, '--tools_mode', 'discourse_api_only'];
    if (p.write) args.push('--allow_writes');
    await replacePrivateFile(path, JSON.stringify({ auth_pairs: [{ site, user_api_key, user_api_client_id: clientId }] }));
    try {
      if (pending.get(name) !== p) throw expired();
      await add(name, { command: 'npx', args }, p.stop.signal);
      cancel(name);
    } catch (error) {
      await removeDiscourse(data, { name, command: 'npx', args });
      throw error;
    }
  }

  async function poll(name: string, p: Pending, interval: number) {
    const { signal } = p.stop;
    while (Date.now() < p.expires) {
      // A forum that is away for a moment or asks for a pause does not end the sign-in.
      const answer = await post(p.site, 'device/poll.json', { device_code: p.device }, signal).catch(error => {
        if (!(error instanceof RuntimeError && error.status === 502)) throw error;
        return { status: 'authorization_pending' };
      });
      if (signal.aborted) return;
      if (answer?.status === 'authorized' && typeof answer.payload === 'string') return finish(name, answer.payload, true);
      if (answer?.status === 'access_denied') throw new RuntimeError(400, 'The forum sign-in was declined.');
      if (answer?.status === 'expired_token') throw expired();
      if (answer?.status !== 'authorization_pending') throw invalid();
      await delay(interval, undefined, { signal, ref: false });
    }
    throw expired();
  }

  async function start(address: string, write: boolean, admin = false, privateMessages = false) {
    if (admin && !write) throw new RuntimeError(400, 'Allow writing before you allow Pilot to manage the forum.');
    const text = address.trim();
    const base = signInUrl(/^\w+:\/\//.test(text) ? text : 'https://' + text);
    // The address of a topic or list leads to its forum, which can live in a subfolder.
    const site = base.origin + base.pathname.replace(/\/(?:t|c|u|g|tags?|latest|top|new|unread|categories|search|login)(?:\/.*)?$/, '').replace(/\/+$/, '');
    const discovery = await discourseDiscovery(site);
    if (discovery) {
      const attempt = await add(nextName(), { url: site + '/mcp', protocol: STATELESS_PROTOCOL_VERSION, discourse: admin ? 'admin' : write ? 'write' : 'read', privateMessages });
      return { ...attempt, discovery };
    }
    const head = await forum(site, 'new', { method: 'HEAD' });
    const advertised = head.headers.get('auth-api-device-code')?.toLowerCase();
    if (advertised && !['true', 'false'].includes(advertised)) throw invalid();
    const { privateKey, publicKey } = await promisify(generateKeyPair)('rsa', { modulusLength: 2048 });
    const nonce = randomBytes(16).toString('hex');
    const clientId = randomUUID();
    const params = { application_name: 'Starbay Pilot', client_id: clientId, scopes: write ? 'read,write' : 'read',
      public_key: publicKey.export({ type: 'spki', format: 'pem' }).toString(), nonce };
    let url = site + '/user-api-key/new?' + new URLSearchParams(params);
    let code: string | undefined, device: string | undefined;
    let lifetime = 600_000, interval = 0;
    if (advertised === 'true') {
      const reply = await post(site, 'device.json', { ...params, padding: 'oaep' });
      if (!reply || typeof reply.device_code !== 'string' || !/^[a-f0-9]{64}$/i.test(reply.device_code) ||
        typeof reply.user_code !== 'string' || !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(reply.user_code) ||
        !Number.isSafeInteger(reply.expires_in) || reply.expires_in <= 0 ||
        !Number.isSafeInteger(reply.interval) || reply.interval <= 0 || reply.interval >= reply.expires_in ||
        reply.verification_uri !== site + '/user-api-key/activate') throw invalid();
      device = reply.device_code;
      code = reply.user_code;
      url = signInUrl(reply.verification_uri_with_request ?? reply.verification_uri, base.origin).href;
      if (url.split('?')[0] !== reply.verification_uri || url.includes(reply.device_code)) throw invalid();
      lifetime = Math.min(lifetime, reply.expires_in * 1000);
      interval = reply.interval * 1000;
    }
    const previous = [...pending].find(([, p]) => p.site === site && (p.key || p.message));
    if (previous) cancel(previous[0]);
    const name = previous?.[0] ?? nextName();
    const fail = (error: unknown) => {
      if (p.stop.signal.aborted) return;
      clearTimeout(p.timer);
      p.stop.abort();
      p.key = p.device = undefined;
      p.message = error instanceof RuntimeError ? error.message : invalid().message;
      p.timer = setTimeout(() => cancel(name), 600_000).unref();
    };
    const p: Pending = { site, write, privateMessages, key: privateKey, nonce, clientId, device, expires: Date.now() + lifetime,
      stop: new AbortController(), timer: setTimeout(() => fail(expired()), lifetime).unref() };
    pending.set(name, p);
    if (device) void poll(name, p, interval).catch(fail);
    const hint = `An admin can turn on the forum’s own MCP server at ${site}/admin/config/mcp/settings.`;
    return { name, url, code, ...(!code && { paste: true }), hint };
  }

  return {
    access(server: McpServer): McpServer['discourse'] {
      if ('command' in server && profile(data, server)) return server.args?.includes('--allow_writes') ? 'write' : 'read';
    },
    start, cancel, has: (name: string) => pending.has(name),
    async paste(name: string, payload: string) {
      try { await finish(name, payload); }
      catch (error) { if (!pending.get(name)?.device) cancel(name); throw error; }
    },
    list: (): McpServerView[] => Array.from(pending, ([name, p]) => ({
      name, source: 'settings', kind: 'program', target: p.site, privateMessages: p.privateMessages, discourse: p.write ? 'write' : 'read', state: p.message ? 'failed' : 'signin',
      message: p.message ?? 'Waiting for approval on the forum.', tools: []
    })),
    close() { for (const name of pending.keys()) cancel(name); }
  };
}
