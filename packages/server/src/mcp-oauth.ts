import { hash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { McpAuthRequiredError, McpHttpError, type AuthProvider, type McpFetch } from '@earendil-works/pi-mcp';
import {
  completeMcpSignIn, createMcpAuthProvider, discoverAuthorizationServerMetadata, discoverProtectedResourceMetadata,
  McpOAuthAuthorizationRequiredError, MemoryOAuthStateStore, OAuthRegistrationError, selectResource,
  startMcpSignIn, stepUpScope, type McpAuthProvider, type McpOAuthState,
  type McpSignInRedirect, type OAuthChallenge, type OAuthServerInfo
} from '@earendil-works/pi-mcp/oauth';
import { RuntimeError } from '@starbayhq/pilot-core';
import { redact, type McpServer } from './mcp-config.ts';
import { RateLimit } from './mcp-connections.ts';
import { discourseDiscovery, discourseScope } from './mcp-discourse.ts';
import { signInFetch, signInUrl } from './mcp-signin.ts';
import { readPrivateFile, replacePrivateFile } from './private-file.ts';

type Settings = { clientId?: string; clientSecret?: string; authorizationServer?: string; scope?: string };
type Grant = { state: McpOAuthState; settings: Settings };
type Attempt = Grant & { authorization: McpSignInRedirect; expires: number; browser: string };
type Account = {
  id: string; active?: Grant; pending?: Attempt[]; challenge?: OAuthChallenge; provider?: McpAuthProvider;
  outage?: boolean | RateLimit; retryAt?: number;
};
const clientName = 'Starbay Pilot';
const limit = 8 * 1024 * 1024;
const expired = () => new RuntimeError(400, 'This sign-in is no longer valid. Start again in Settings → MCP servers.');

function withinScope(state: McpOAuthState, requested?: string) {
  const granted = state.tokens?.scope?.split(/\s+/);
  const allowed = requested?.split(' ');
  return granted?.includes('mcp:profile:read') && granted.every(scope => allowed?.includes(scope));
}

async function revoke({ state, settings }: Grant, keep?: Grant) {
  const metadata = state.discovery?.authorizationServerMetadata;
  const endpoint = metadata?.revocation_endpoint;
  if (!endpoint || !state.tokens) return;
  const failed = () => new RuntimeError(502, 'Pilot removed the server but the service did not confirm revocation. Revoke Pilot’s access in your account settings there.');
  const issuer = signInUrl(settings.authorizationServer ?? state.serverUrl).origin;
  if (typeof endpoint !== 'string') throw failed();
  const client = state.clientInformation;
  const id = settings.clientId ?? client?.client_id;
  if (keep) {
    // RFC 7009 allows revocation of the whole grant. New tokens for the same client need not mean a new grant.
    const other = keep.settings.clientId ?? keep.state.clientInformation?.client_id;
    if (!id || !other || id === other && issuer === signInUrl(keep.settings.authorizationServer ?? keep.state.serverUrl).origin) return;
    const { access_token, refresh_token } = state.tokens;
    if ([keep.state.tokens?.access_token, keep.state.tokens?.refresh_token].some(t => t && (t === access_token || t === refresh_token))) return;
  }
  const secret = settings.clientSecret ?? client?.client_secret;
  const methods = metadata.revocation_endpoint_auth_methods_supported ?? metadata.token_endpoint_auth_methods_supported;
  // Discourse revokes a refresh token family and an access token separately. Try both even if one fails.
  const results = await Promise.allSettled((['refresh_token', 'access_token'] as const).map(async hint => {
    const token = state.tokens![hint];
    if (!token) return;
    const body = new URLSearchParams({ token, token_type_hint: hint });
    const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' });
    if (id && secret && (!Array.isArray(methods) || methods.includes('client_secret_basic'))) {
      headers.set('Authorization', 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'));
    } else if (id) {
      body.set('client_id', id);
      if (secret && Array.isArray(methods) && methods.includes('client_secret_post')) body.set('client_secret', secret);
    }
    const res = await signInFetch(signInUrl(endpoint, issuer), { method: 'POST', headers, body });
    if (!res.ok) throw failed();
  }));
  if (results.some(r => r.status === 'rejected')) throw failed();
}

async function revokeAccount({ active, provider }: Account, keep?: Grant) {
  // An in-flight refresh may have rotated both tokens.
  await provider?.settled();
  if (active) await revoke(active, keep);
}

// The owner can name a separate authorization server. Discovery alone cannot authorize a new destination.
function requests(serverUrl: string, settings: Settings) {
  const resource = signInUrl(serverUrl);
  const issuer = settings.authorizationServer == null ? resource.origin : signInUrl(settings.authorizationServer).origin;
  let blocked: RuntimeError | undefined;
  const fetch: McpFetch = async (input, init) => {
    const url = signInUrl(input);
    if (url.origin !== issuer && (init?.method === 'POST' || url.origin !== resource.origin)) {
      throw new TypeError('Unexpected authorization server.');
    }
    return signInFetch(url, init).catch(error => {
      // Discovery asks several addresses in turn. A refusal at one matters only if none has the details.
      if (init?.method || !(error instanceof RuntimeError)) throw error;
      blocked = error;
      return new Response(null, { status: 403 });
    });
  };
  return { resource, issuer, fetch, blocked: () => blocked };
}

// Pilot holds the data directory lock. All chats share Pi's one refresh per server.
const withRefreshLock = <T>(fn: () => Promise<T>) => fn();

export async function mcpOAuth(data: string, managed: Map<string, { id: string; server: McpServer; state: string }>) {
  const path = join(data, 'mcp-oauth.json');
  const saved = await readPrivateFile(path, limit).catch(error => { if (error.code !== 'ENOENT') throw error; });
  let accounts: Map<string, Account>;
  try { accounts = new Map(saved ? Object.entries(JSON.parse(saved)) : []); }
  catch { throw new Error('Invalid JSON in mcp-oauth.json.'); }
  let saving = Promise.resolve();
  function save() {
    const write = saving.then(async () => {
      const entries = [...accounts].flatMap(([name, { id, active, pending }]) =>
        active || pending?.length ? [[name, { id, active, pending }]] : []);
      const contents = JSON.stringify(Object.fromEntries(entries));
      if (Buffer.byteLength(contents) > limit) throw new RuntimeError(400, 'MCP sign-in storage is full.');
      await replacePrivateFile(path, contents);
    });
    saving = write.catch(() => {});
    return write;
  }
  const unused: Grant[] = [];
  async function prune(settingsLoaded: boolean) {
    let changed = false;
    for (const [name, account] of accounts) {
      const current = managed.get(name);
      if (current?.server.problem) continue; // The resolved identity is unknown until the variable is back.
      // Turning off pilot.mcp hides the Settings entries without removing them.
      if (current ? current.id !== account.id : settingsLoaded) {
        changed = accounts.delete(name);
        if (account.active) unused.push(account.active);
      } else if (account.pending?.some(p => p.expires <= Date.now())) {
        account.pending = account.pending.filter(p => p.expires > Date.now());
        changed = true;
      }
    }
    if (changed) await save();
  }

  function accountFor(server: McpServer) {
    if (server.problem) throw new RuntimeError(409, server.problem);
    const current = managed.get(server.name);
    if (current?.server !== server || current.state === 'off') throw expired();
    return accounts.getOrInsertComputed(server.name, () => ({ id: current.id }));
  }

  // Pasting a forum's /mcp URL in Add server must not ask for its entire scope catalog either.
  function forumAccess(server: McpServer, info = accounts.get(server.name)?.active?.state.discovery) {
    return server.discourse ?? (info?.authorizationServerMetadata?.authorization_endpoint === info?.authorizationServerUrl + '/oauth2/mcp/authorize' ? 'read' : undefined);
  }

  function provider(server: McpServer): AuthProvider | undefined {
    if (!('url' in server) || new Headers(server.headers).has('authorization')) return;
    const account = accountFor(server);
    const { active } = account;
    const serverUrl = server.url;
    // Pi can retry a failed early refresh on a 401. All chats must respect the same wait.
    function checkRetry() {
      const left = (account.retryAt ?? 0) - Date.now();
      if (left > 0) throw new RateLimit(String(Math.ceil(left / 1000)));
    }
    const fetch: McpFetch = async (...args) => {
      checkRetry();
      const res = await requests(serverUrl, active?.settings ?? {}).fetch(...args).catch(error => { account.outage = true; throw error; });
      account.outage = res.status >= 500;
      if (res.status === 429) {
        const limit = account.outage = new RateLimit(res.headers.get('retry-after'));
        if (Number.isFinite(limit.seconds)) account.retryAt = Date.now() + limit.seconds * 1000;
        throw limit;
      }
      return res;
    };
    const pi = account.provider ??= createMcpAuthProvider({
      serverUrl, clientName, fetch, settings: () => active?.settings ?? {},
      store: {
        withRefreshLock, load: () => active?.state,
        async save(state) {
          if (!active) return;
          if (state.tokens && (state.tokens.token_type.toLowerCase() !== 'bearer' || forumAccess(server) && !withinScope(state, active.state.tokens?.scope ?? active.settings.scope))) {
            delete state.tokens;
            delete state.tokensExpireAt;
          }
          active.state = state;
          if (accounts.get(server.name) === account) await save();
        }
      },
      onChallenge: challenge => {
        if (forumAccess(server) && challenge.error === 'insufficient_scope') throw new McpHttpError(403, 'Insufficient scope');
        account.challenge = challenge;
      }
    });
    return {
      async token() {
        if (accounts.get(server.name) !== account) throw expired();
        const token = await pi.token();
        if (active) {
          if (active.state.tokensExpireAt !== undefined && active.state.tokensExpireAt <= Date.now()) checkRetry();
          if (!token) throw new McpOAuthAuthorizationRequiredError();
          server.credentials = [token, active.state.tokens?.refresh_token, active.state.tokens?.id_token, active.state.clientInformation?.client_secret,
            active.settings.clientSecret].filter((value): value is string => !!value);
        }
        return token;
      },
      async onUnauthorized(context) {
        if (accounts.get(server.name) !== account) throw expired();
        const header = context.response.headers.get('www-authenticate');
        if (!active && !/^\s*Bearer\b/i.test(header ?? '')) {
          // A bare 401 can advertise OAuth at the well-known path, or just need a static key.
          const metadata = !header && await discoverProtectedResourceMetadata(serverUrl, { fetch }).catch(() => undefined);
          if (!metadata) throw new McpAuthRequiredError(context.response);
        }
        checkRetry();
        account.outage = false;
        await pi.onUnauthorized!({ ...context, fetch }).catch(error => {
          // The saved grant still works once the sign-in server is back, so try again later instead of asking the owner.
          if (account.outage instanceof RateLimit) throw account.outage;
          throw account.outage && active?.state.tokens?.refresh_token ? new McpHttpError(503, 'The sign-in server is not available.') : error;
        });
      }
    };
  }

  async function start(name: string, redirectUrl: string, input: Settings, forum?: OAuthServerInfo) {
    const server = managed.get(name)?.server;
    if (!server || !('url' in server) || new Headers(server.headers).has('authorization')) {
      throw new RuntimeError(400, 'Choose a web server without an Authorization header.');
    }
    if (input.clientSecret && !input.clientId) throw new RuntimeError(400, 'Enter the client ID too.');
    const account = accountFor(server);
    const { active } = account;
    // Pi merges a challenge's scope into the request, even if an explicit scope was supplied.
    const knownForum = forumAccess(server);
    const challenge = knownForum ? undefined : account.challenge;
    const settings = input.clientId || input.authorizationServer ? input : active?.settings ?? {};
    const serverUrl = server.url;
    const { resource, issuer, fetch, blocked } = requests(serverUrl, settings);
    const resourceMetadataUrl = challenge?.resourceMetadataUrl;
    if (resourceMetadataUrl) signInUrl(resourceMetadataUrl, resource.origin);
    // Pi also supports old servers without metadata. For automatic sign-in require the endpoints and check
    // their destinations before registration, even when one is only used later. A server that says nothing
    // about its authorization server can only be its own.
    const discovery = knownForum ? forum ?? await discourseDiscovery(serverUrl.slice(0, -4))
      : await discoverProtectedResourceMetadata(serverUrl, { resourceMetadataUrl, fetch }).catch((error): undefined => {
      if (resourceMetadataUrl || !error.message.startsWith('HTTP 404 ')) throw error;
    }).then(async resourceMetadata => {
      if (resourceMetadata) signInUrl(resourceMetadata.resource, resource.origin);
      selectResource(serverUrl, resourceMetadata);
      const servers = resourceMetadata ? resourceMetadata.authorization_servers ?? [] : [resource.origin];
      if (!servers.length) throw new Error();
      const authorizationServerUrl = servers.find(url => new URL(url).origin === issuer);
      if (!authorizationServerUrl) {
        // Offer only an unambiguous origin. Wait for the owner to confirm it before contacting it.
        const authorizationServer = signInUrl(servers[0]).origin;
        if (servers.length !== 1 || input.clientId || redact(server, authorizationServer) !== authorizationServer) {
          throw new RuntimeError(400, 'Enter the address of the authorization server this service uses.');
        }
        return { authorizationServer, error: `This server wants you to sign in at ${authorizationServer} and gets the access you approve there. Confirm only if you trust this address.` };
      }
      signInUrl(authorizationServerUrl, issuer);
      const metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetch });
      if (!metadata) throw new Error();
      for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint]) {
        if (endpoint && signInUrl(endpoint).origin !== issuer) throw new RuntimeError(400, 'This service spreads its sign-in over several hosts, which Pilot does not accept. If it offers access tokens, add one as an Authorization header.');
      }
      return { authorizationServerUrl, resourceMetadata, authorizationServerMetadata: metadata };
    }).catch(error => {
      if (error instanceof RuntimeError) throw error;
      throw blocked() ?? new RuntimeError(400, 'The server did not provide valid sign-in details. Check the server address.');
    });
    if (!discovery) throw new RuntimeError(400, 'This forum’s MCP server is off. Connect the forum again to use the program.');
    if (discovery.authorizationServerUrl === undefined) return discovery;
    const level = forumAccess(server, discovery);
    if (level && (discovery.resourceMetadata?.resource !== serverUrl || settings.authorizationServer || settings.clientSecret)) {
      throw new RuntimeError(400, 'Discourse signs you in on the forum itself and needs only a client ID.');
    }
    const store = Object.assign(new MemoryOAuthStateStore(), { withRefreshLock });
    // Each sign-in gets its own verifier. Keep an existing registration only at its original issuer.
    const clientInformation = active && settings === active.settings && active.state.discovery?.authorizationServerUrl === discovery.authorizationServerUrl
      ? active.state.clientInformation : undefined;
    store.save({ serverUrl: resource.href, discovery, clientInformation });
    const clientRequired = () => {
      const hint = level ? `Ask a forum admin to create a client at ${redact(server, serverUrl.slice(0, -4))}/admin/config/mcp/clients/new with this redirect address, then enter the client ID here.` : undefined;
      return { clientRequired: true, redirectUrl, hint };
    };
    if (!settings.clientId && (!clientInformation || level) && !discovery.authorizationServerMetadata?.registration_endpoint) return clientRequired();
    const scope = level ? discourseScope(level, discovery, server.privateMessages)
      : challenge?.error === 'insufficient_scope' ? stepUpScope(active?.state.tokens?.scope, challenge.scope)
      : active?.settings.scope; // Without a challenge, Pi would ask for every scope the server knows.
    const authorization = await startMcpSignIn({
      serverUrl, clientName, redirectUrl, store, settings: { ...settings, scope }, challenge: level ? undefined : challenge, fetch
    }).catch(error => {
      if (error instanceof RuntimeError) throw error;
      if (error instanceof OAuthRegistrationError && error.status === 429) throw new RuntimeError(429, 'Too many registrations. Wait a while and try again.');
      if (!settings.clientId && error instanceof OAuthRegistrationError && error.status < 500) return;
      throw new RuntimeError(400, 'Could not register Pilot for sign-in. Check the server’s client and PKCE requirements.');
    });
    if (!authorization) return clientRequired();
    if (authorization.kind !== 'redirect' || accountFor(server) !== account) throw expired();
    const url = signInUrl(authorization.authorizationUrl, issuer);
    const state = store.load()!;
    // Short values such as ?v=1 are settings, not credentials, and occur in any address by chance.
    if ([...server.redactions ?? [], ...server.credentials ?? [], settings.clientSecret, state.clientInformation?.client_secret]
      .some(value => value && value.length > 7 && (url.href.includes(value) || [...url.searchParams.values()].some(part => part.includes(value))))) {
      throw new RuntimeError(400, 'The sign-in address contains private credentials.');
    }
    const cookie = randomBytes(32).toString('hex');
    const attempt = { state, settings, authorization, browser: hash('sha256', cookie), expires: Date.now() + 600_000 };
    account.pending = [...(account.pending ?? []).filter(p => p.expires > Date.now()).slice(-7), attempt];
    await save();
    return { url: url.href, cookie, state: authorization.state };
  }

  async function complete(redirectUrl: string, params: URLSearchParams, cookie?: string) {
    const state = params.get('state');
    for (const [name, account] of accounts) {
      const attempt = account.pending?.find(p => p.authorization.state === state);
      if (!attempt) continue;
      const { authorization, settings } = attempt;
      const server = managed.get(name)?.server;
      if (!cookie || hash('sha256', cookie) !== attempt.browser || attempt.expires <= Date.now() ||
        authorization.redirectUrl !== redirectUrl || !server || !('url' in server) || accountFor(server) !== account) throw expired();
      account.pending = account.pending!.filter(p => p !== attempt);
      await save(); // Consume the callback before sending the code, even across a restart.
      const code = params.get('code');
      if (params.has('error') && !code) return { name, message: 'Sign-in was declined. Start again to grant access.' };
      if (!code || params.has('error') || ['code', 'state', 'iss'].some(key => params.getAll(key).length > 1)) throw expired();
      const store = Object.assign(new MemoryOAuthStateStore(), { withRefreshLock });
      store.save(attempt.state);
      // The code is spent, so a failure belongs in Settings beside the server, not on a bare page.
      const failure = await completeMcpSignIn({
        serverUrl: server.url, clientName, redirectUrl, authorization, settings, store, fetch: requests(server.url, settings).fetch,
        response: { state: authorization.state, code, iss: params.get('iss') ?? undefined }
      }).then(() => undefined, error => error instanceof RuntimeError ? error.message : 'Sign-in failed. Check your client details and try again.');
      if (failure) return { name, message: failure };
      const grant = store.load()!;
      const replaced = managed.get(name)?.server !== server || accounts.get(name) !== account;
      const problem = grant.tokens?.token_type.toLowerCase() !== 'bearer' ? 'The server did not issue a bearer token.'
        : forumAccess(server, grant.discovery) && !withinScope(grant, authorization.scope) ? 'The forum returned different permissions than requested.' : undefined;
      if (replaced || problem) {
        // Discourse revokes just the tokens it is given, so this cannot end the grant in use.
        const keep = forumAccess(server, grant.discovery) ? undefined : accounts.get(name)?.active;
        await revoke({ state: grant, settings }, keep).catch(() => {});
        if (replaced) throw expired();
        return { name, message: 'Sign-in failed. ' + problem };
      }
      delete grant.codeVerifier;
      delete grant.oauthState;
      const active = { state: grant, settings: { ...settings, scope: authorization.scope } };
      accounts.set(name, { id: account.id, active });
      await save();
      if (account.active) void revokeAccount(account, active).catch(() => {});
      return { name };
    }
    throw expired();
  }

  return {
    start, complete, provider, prune, forumAccess, connected: (name: string) => !!accounts.get(name)?.active,
    /** End the wait that the service asked for, because the owner wants to try now. */
    retry(name: string) {
      const account = accounts.get(name);
      if (account) account.retryAt = undefined;
    },
    forumNotice(server: McpServer) {
      const grant = accounts.get(server.name)?.active;
      if (!grant?.settings.scope || !grant.state.tokens?.scope || !forumAccess(server)) return;
      const requested = grant.settings.scope.split(' ');
      const granted = new Set(grant.state.tokens.scope.split(/\s+/));
      const count = requested.filter(scope => granted.has(scope)).length;
      if (count < requested.length) return `The forum granted ${count} of ${requested.length} requested permissions. Ask a forum admin to check MCP access for your group if a tool is missing.`;
    },
    async remove(name: string) {
      const account = accounts.get(name);
      if (!account) return;
      accounts.delete(name);
      // Keep the tokens on disk so the next start can revoke them if Pilot stops here.
      try { await revokeAccount(account); }
      finally { await save(); }
    },
    revokeUnused: () => Promise.all(unused.splice(0).map(grant => revoke(grant))),
    async close() {
      await Promise.all(Array.from(accounts.values(), a => a.provider?.settled()));
      await saving;
    }
  };
}
