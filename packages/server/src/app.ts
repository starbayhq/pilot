import { Hono, type Context } from 'hono';
import { compress } from 'hono/compress';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { serveStatic } from '@hono/node-server/serve-static';
import { type PilotRuntime, RuntimeError } from '@starbayhq/pilot-core';
import { type AgentInfo, questionAnswerLimit, thinkingLevels, validChatId, type WorkspaceLocation, workspaceLocations } from '@starbayhq/pilot-core/contracts';
import { arr, bool, int, lit, nullable, num, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { createUploads, imageType } from './uploads.ts';
import { mountProviderLogin, providerLogin } from './provider-login.ts';
import { grokLogin, mountGrokLogin } from './grok-login.ts';
import { cookieName, sessions, sessionSeconds, type SessionStore } from './auth.ts';
import { commandName } from './build.ts';
import type { PasskeyStore } from './passkey-store.ts';
import { mountPasskeys } from './passkeys.ts';
import { mountAddons } from './addon-routes.ts';
import { signInLink } from './sign-in.ts';
import { mountUpdates, type Updates } from './updates.ts';
import { mountLoginStart } from './service-command.ts';
import { onlyHere, phoneChoice, type PhoneAccess } from './phone-access.ts';
import type { Addons } from './addons.ts';
import type { ExtensionFetch } from './extensions.ts';
import type { McpServers } from './mcp.ts';
import { termLlmServers } from './term-llm.ts';
import { logbookPath, savedPath } from './logbook.ts';
import { addonsExtensionName, logbookExtensionName } from './extension-names.ts';
import { body, boundedText, compileRequest, expectedModel, jsonBody, offline, uuid, workspaceRevision } from './request.ts';
import { mountRoutines } from './routine-routes.ts';
import { mountTelegram, type Telegram } from './telegram-connection.ts';
import { hostGuard, apiGuard } from './request-guards.ts';
import { conversationEvents } from './conversation-events.ts';

const loginToken = compileRequest(obj({ token: opt(boundedText(0, 256)), code: opt(boundedText(1, 256)) }));
const taskId = str({ pattern: '^[1-9][0-9]{0,15}$' });
const branch = compileRequest(obj({ messageId: str({ pattern: '^[1-9][0-9]{0,15}\\.0$' }), requestId: uuid, expectedModel, offline, workspaceRevision }));
const commitFiles = arr(boundedText(1, 4096), { minItems: 1, maxItems: 500 });
const commit = compileRequest(obj({ files: commitFiles, message: boundedText(1, 10_000, true), workspaceRevision }));
const draftCommit = compileRequest(obj({ files: commitFiles, workspaceRevision, expectedModel }));
const push = compileRequest(obj({ workspaceRevision }));
const undoChanges = compileRequest(obj({ undo: boundedText(1, 200), workspaceRevision }));
const cancelAssignment = compileRequest(obj({ assignmentId: taskId }));
const readChats = compileRequest(obj({
  chats: arr(obj({ id: taskId, messageId: str({ pattern: '^[1-9][0-9]{0,15}\\.[0-9]{1,9}$' }), responseId: opt(taskId) }), { minItems: 1, maxItems: 300 })
}));
// The sandbox gives the preview an opaque origin without storage, cookies, popups or top-level navigation.
// default-src 'none' blocks fetches and external subresources. No directive stops WebRTC.
const artifactPreviewPolicy = "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; worker-src blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

function ownFrame(c: Context) {
  return c.req.header('Sec-Fetch-Dest') === 'iframe' && c.req.header('Sec-Fetch-Site') === 'same-origin';
}

// RFC 5987 permits fewer literal characters than encodeURIComponent.
function encodedFilename(name: string) {
  return encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
}

function inlineFile(c: Context, type: string, name: string) {
  c.header('Content-Type', type);
  c.header('Content-Security-Policy', "sandbox; default-src 'none'");
  c.header('Content-Disposition', "inline; filename*=UTF-8''" + encodedFilename(name));
}

function attachmentDisposition(name: string, fallback = name.replace(/[^a-zA-Z0-9._-]/g, '_')) {
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodedFilename(name)}`;
}

// filename* (RFC 5987) keeps the title's letters and digits in any script, joined by hyphens.
// The plain filename is an ASCII fallback. Neither can carry quotes, separators, or controls.
function titledDownload(title: string, extension: '.html' | '.md') {
  const slug = (text: string, separators: RegExp) =>
    Array.from(text.replace(separators, '-')).slice(0, 60).join('').replace(/^-+|-+$/g, '') || 'web-artifact';
  const ascii = slug(title.normalize('NFKD'), /[^a-z0-9]+/gi);
  const unicode = slug(title.normalize('NFC'), /[^\p{L}\p{M}\p{N}]+/gu);
  return attachmentDisposition(unicode + extension, ascii + extension);
}
const name = boundedText(1, 160, true);
const resumeRun = compileRequest(obj({ runId: taskId, expectedModel, offline }));
const sideQuestion = compileRequest(obj({ question: boundedText(1, 4000, true), expectedModel }));
const timezone = boundedText(1, 128, true);
const answer = compileRequest(obj({
  questionId: str({ pattern: '^[1-9][0-9]{0,15}\\.0$' }),
  answers: arr(union([int({ minimum: 1, maximum: 4 }), boundedText(1, questionAnswerLimit)]), { minItems: 1, maxItems: 3 }),
  expectedModel, offline, workspaceRevision, timezone: opt(timezone)
}));
// The park of the request the user decided. Core refuses the decision with 409 unless the task sleeps on it.
const workspaceDecision = compileRequest(obj({ allow: bool(), park: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }));
const workspacePreferences = compileRequest(obj({
  revision: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  enabled: arr(oneOf(workspaceLocations), { uniqueItems: true }),
  defaultLocation: nullable(oneOf(workspaceLocations)),
  defaultYolo: opt(bool())
}));
const conversationFields = {
  title: opt(name), project: opt(name), location: opt(oneOf([...workspaceLocations, 'none'] as const)),
  model: opt(name), thinkingLevel: opt(nullable(oneOf(thinkingLevels))), yolo: opt(bool()), offline
};
const projectCopy = compileRequest(obj({ title: boundedText(1, 200, true) }));
const copySetup = compileRequest(obj({ command: boundedText(0, 2000) }));
const projectFolder = compileRequest(obj({ path: boundedText(1, 4096) }));
const offlineDefault = compileRequest(obj({ location: oneOf([...workspaceLocations, 'none'] as const), project: opt(name), offline: bool() }));
const assistantName = compileRequest(obj({ assistantName: str() }));
const job = opt(obj({ check: boundedText(1, 1000, true), minutes: int({ minimum: 1, maximum: 1440 }), trusted: opt(bool()), dollars: opt(num({ minimum: 0.01, maximum: 1000 })) }));
const conversation = compileRequest(obj({
  ...conversationFields, autoTitle: opt(bool()), requestId: opt(uuid),
  firstMessage: opt(obj({ text: str(), timezone: opt(timezone), allowQuestions: opt(bool()), job }))
}));
const patch = compileRequest({ ...obj({ ...conversationFields, workspaceRevision, expectedModel, archived: opt(bool()), pinned: opt(bool()) }), minProperties: 1 });
const message = compileRequest(obj({
  workspaceRevision, expectedModel, offline, steerId: opt(taskId), followUp: opt(lit(true)), allowQuestions: opt(bool()), job,
  text: str(),
  attachments: opt(arr(union([uuid, obj({ name: str({ minLength: 1 }), text: str() })]))),
  timezone: opt(timezone),
  requestId: str({ pattern: '^[a-zA-Z0-9_-]{1,128}$' })
}));

function trimConversation<T extends { title?: string; model?: string }>(input: T) {
  if (input.title !== undefined) input.title = input.title.trim();
  if (input.model !== undefined) input.model = input.model.trim();
  return input;
}

/** Node's own code, and SQLite's from any of the databases. */
function isDiskFull(error: unknown): boolean {
  // SQLite can roll back automatically, so Pi reports both the failed commit and the failed rollback.
  if (error instanceof AggregateError && error.errors.some(isDiskFull)) return true;
  const { code, errcode, cause } = (error ?? {}) as { code?: unknown; errcode?: unknown; cause?: unknown };
  return code === 'ENOSPC' || errcode === 13 || (!!cause && isDiskFull(cause));
}

export function createApp(options: {
  build?: AgentInfo['build'];
  enabledExtensions?: readonly string[];
  extensionRoutes?: ReadonlyMap<string, ExtensionFetch>;
  addons?: Addons;
  updates?: Updates;
  /** Settings can change whether Pilot starts at login. The service needs the path of the configuration. */
  configPath?: string;
  /** Settings can let the owner's other devices in. */
  phone?: PhoneAccess;
  /** Without it, a restart ends all sessions. */
  sessionStore?: SessionStore;
  mcp?: McpServers;
  runtime: PilotRuntime; telegram?: Telegram; dataDir: string; origin: string; localOrigin?: string; webRoot?: string; basePath?: string; shutdown?: AbortSignal;
} & ({ token: string; passkeys?: never } | { passkeys: PasskeyStore; token?: never })) {
  const { runtime, telegram, mcp, origin, shutdown, passkeys, phone, basePath = '' } = options;
  const app = new Hono();
  const routes = app.basePath(basePath || '/');
  const uploads = createUploads(options.dataDir);
  const seconds = sessionSeconds[passkeys ? 'passkey' : 'token'];
  const auth = sessions({ seconds, store: options.sessionStore, ...passkeys
    ? { secret: passkeys.userID, known: credential => passkeys.list().some(key => key.id === credential) } : { accessToken: options.token! } });
  const login = providerLogin(runtime.chatgpt, shutdown);
  const grok = grokLogin(runtime.grok, shutdown);
  function session(c: Context) {
    const owner = auth.signal(getCookie(c, cookieName));
    if (!owner) throw new HTTPException(401, { message: 'Sign in to Pilot.' });
    return owner;
  }
  /** The address that this browser uses, if Pilot answers there. A direct request on this machine counts as one to `origin`. */
  const knownHosts = new Set([new URL(origin).host, new URL(options.localOrigin ?? origin).host]);
  function originOf(c: Context) {
    const { host } = new URL(c.req.url);
    return knownHosts.has(host) ? origin : phone?.origin && new URL(phone.origin).host === host ? phone.origin : undefined;
  }
  const cookieOptions = { httpOnly: true, secure: origin.startsWith('https://'), sameSite: 'Strict' as const, path: basePath + '/api/v1' };
  const cookieFor = (c: Context) => ({ ...cookieOptions, secure: originOf(c)!.startsWith('https://') });

  app.use('*', hostGuard(originOf));
  routes.get('/healthz', c => c.json({ ok: true }));
  // An OAuth redirect arrives without the Strict workspace cookie. Only the one-time, browser-bound state can finish it.
  const callback = basePath + '/api/v1/mcp/callback';
  const signInCookie = (c: Context) => ({ ...cookieFor(c), path: callback, sameSite: 'Lax' as const });
  if (mcp) routes.get('/api/v1/mcp/callback', async c => {
    c.header('Cache-Control', 'no-store');
    const state = c.req.query('state');
    if (c.req.method !== 'GET' || !state || !/^[a-f0-9]{64}$/.test(state)) return c.json({ error: 'Invalid sign-in.' }, 400);
    const key = 'pilot_mcp_' + state;
    const browser = getCookie(c, key), settings = originOf(c) + basePath + '/?settings=mcp';
    // The browser drops the cookie after ten minutes. Return to the retry button without exchanging the code.
    if (!browser && c.req.header('Sec-Fetch-Mode') === 'navigate') return c.redirect(settings, 303);
    await mcp.callback(originOf(c) + callback, new URL(c.req.url).searchParams, browser);
    deleteCookie(c, key, signInCookie(c));
    return c.redirect(settings, 303);
  });
  routes.use('/api/*', apiGuard({ origin: originOf, basePath, passkeyAuth: !!passkeys, session }));
  const api = routes.basePath('/api/v1');
  api.use('*', async (c, next) => {
    await next();
    const id = getCookie(c, cookieName);
    if (id && auth.renew(id)) setCookie(c, cookieName, id, { ...cookieFor(c), maxAge: seconds });
  });
  const confirm = passkeys && mountPasskeys(api, passkeys, auth, session, cookieOptions);
  if (!passkeys) {
    api.get('/access', c => c.json({ mode: 'token', command: commandName + ' sign-in' }));
    api.post('/session', async c => {
      const { token = '', code } = await body(c, loginToken);
      const id = code === undefined ? auth.login(token) : auth.redeem(code);
      if (!id) return c.json({ error: code === undefined ? 'Invalid access token.' : 'This link was used already or is more than ten minutes old.' }, 401);
      await auth.saved();
      setCookie(c, cookieName, id, { ...cookieFor(c), maxAge: seconds });
      return c.json({ ok: true });
    });
  }
  // Whoever is signed in can let another device in, as the link in the terminal does.
  const { token } = options;
  if (token) api.post('/session/link', async c => {
    const reachable = phone?.origin ?? (await onlyHere(origin) ? undefined : origin);
    return c.json({ url: signInLink((reachable ?? origin) + basePath + '/', token), reachable: !!reachable, others: auth.others(getCookie(c, cookieName)!),
      ...phone && (phone.origin || !reachable) && { phone: !!phone.origin } });
  });
  if (phone) api.put('/phone-access', async c => {
    const { on } = await body(c, phoneChoice);
    await phone.turn(on);
    return c.json({ on });
  });
  api.delete('/session', async c => {
    auth.end(getCookie(c, cookieName));
    await auth.saved();
    deleteCookie(c, cookieName, cookieFor(c));
    return c.json({ ok: true });
  });
  api.delete('/session/others', async c => {
    auth.endOthers(getCookie(c, cookieName)!);
    await auth.saved();
    return c.json({ ok: true });
  });
  const modelId = boundedText(1, 158);
  const keyChoice = { apiKey: opt(boundedText(1, 8192)), useHost: opt(lit(true)) };
  const accountKey = compileRequest(obj(keyChoice));
  const modelSettings = compileRequest(obj({ models: arr(modelId, { maxItems: 100, uniqueItems: true }), ...keyChoice }));
  const probe = compileRequest(obj({ model: modelId }));
  api.get('/providers/models', c => c.json(runtime.modelConnections.list()));
  api.get('/providers/models/:id/catalog', async c => jsonBody(c, await runtime.modelConnections.catalog(c.req.param('id'))));
  api.post('/providers/models/openrouter/catalog', async c => {
    const key = await body(c, accountKey);
    return jsonBody(c, await runtime.modelConnections.catalog('openrouter', key, AbortSignal.any([session(c), c.req.raw.signal])));
  });
  api.on(['POST', 'DELETE'], '/providers/models/:id', async c => {
    const update = c.req.method === 'POST' ? await body(c, modelSettings) : undefined;
    confirm?.(c, 'providers');
    await runtime.modelConnections.change(c.req.param('id'), update);
    return c.json(runtime.modelConnections.list());
  });
  api.post('/providers/models/:id/test', async c => {
    const { model } = await body(c, probe);
    await runtime.modelConnections.test(c.req.param('id'), model, AbortSignal.any([session(c), c.req.raw.signal]));
    return c.json({ ok: true });
  });
  api.get('/providers/opencode-go/usage', async c => c.json(await runtime.goUsage()));
  mountProviderLogin(api, login, session);
  mountGrokLogin(api, grok, session);
  if (telegram) mountTelegram(api, telegram, session, confirm);
  if (mcp) {
    const entry = obj({}, { open: true });
    const add = compileRequest(obj({ name: str({ pattern: '^[a-zA-Z0-9_-]+$', maxLength: 128 }), entry }));
    const change = compileRequest({ ...obj({
      enabled: opt(bool()), approval: opt(nullable(lit('never'))), offline: opt(bool()), entry: opt(entry),
      logbookFolder: opt(obj({ id: uuid, folder: str(), remove: opt(bool()) }))
    }), minProperties: 1 });
    const servers = api.basePath('/mcp/servers');
    servers.get('/', compress(), async c => {
      const unconfined = await mcp.unconfined();
      return jsonBody(c, { servers: mcp.list(), ...unconfined && { unconfined } });
    });
    servers.post('/', async c => {
      const { name, entry } = await body(c, add);
      confirm?.(c, 'mcp');
      return c.json((await mcp.change(name, { entry }, true))!, 201);
    });
    servers.patch('/:name', async c => {
      const patch = await body(c, change);
      if (patch.entry || patch.approval || patch.offline || patch.enabled || patch.logbookFolder && !patch.logbookFolder.remove) confirm?.(c, 'mcp');
      return c.json((await mcp.change(c.req.param('name'), patch))!);
    });
    const fromTermLlm = () => termLlmServers(mcp.list().map(server => server.name));
    api.get('/mcp/term-llm', async c => c.json({ found: !!await fromTermLlm() }));
    api.post('/mcp/term-llm', async c => {
      confirm?.(c, 'mcp');
      const text = await fromTermLlm();
      if (!text) throw new RuntimeError(409, 'Pilot found no more servers from term-llm.');
      return c.json({ text });
    });
    const forum = compileRequest(obj({ site: boundedText(1, 2048), write: bool(), admin: opt(bool()), privateMessages: opt(bool()) }));
    const answer = compileRequest(obj({ payload: boundedText(1, 4096) }));
    function signIn(c: Context, result: Awaited<ReturnType<McpServers['signIn']>>, name?: string) {
      if ('error' in result) return c.json(result, 400);
      if ('clientRequired' in result) return c.json({ name, ...result });
      setCookie(c, 'pilot_mcp_' + result.state, result.cookie, { ...signInCookie(c), maxAge: 600 });
      return c.json({ url: result.url, ...name && { name, redirect: true } });
    }
    api.post('/mcp/discourse', async c => {
      const { site, write, admin, privateMessages } = await body(c, forum);
      confirm?.(c, 'mcp');
      const result = await mcp.discourse.start(site, write, admin, privateMessages);
      if (!('discovery' in result)) return c.json(result);
      const started = await mcp.signIn(result.name, originOf(c) + callback, {}, result.discovery).catch(async error => {
        await result.discard();
        throw error;
      });
      return signIn(c, started, result.name);
    });
    api.post('/mcp/discourse/:name', async c => {
      const { payload } = await body(c, answer);
      confirm?.(c, 'mcp');
      await mcp.discourse.paste(c.req.param('name'), payload);
      return c.json({ ok: true });
    });
    const client = compileRequest(obj({
      clientId: opt(boundedText(1, 2048, true)), clientSecret: opt(boundedText(1, 4096)), authorizationServer: opt(boundedText(1, 2048))
    }));
    servers.post('/:name/sign-in', async c => {
      const input = c.req.header('Content-Type') ? await body(c, client) : {};
      confirm?.(c, 'mcp');
      return signIn(c, await mcp.signIn(c.req.param('name'), originOf(c) + callback, input));
    });
    servers.post('/:name/refresh', c => c.json(mcp.refresh(c.req.param('name')).server));
    servers.delete('/:name', async c => {
      const name = c.req.param('name');
      if (!mcp.discourse.cancel(name)) {
        if (c.req.query('pending') === '1') throw new RuntimeError(409, 'This forum sign-in has already ended.');
        await mcp.change(name);
      }
      return c.json({ ok: true });
    });
  }
  api.post('/uploads', async c => {
    const info = await uploads.save(c.req.header('X-Filename'), c.req.header('Content-Type'), Buffer.from(await c.req.arrayBuffer()));
    return c.json(info, 201);
  });
  api.get('/uploads/:id', async c => {
    const info = await uploads.metadata(c.req.param('id'));
    inlineFile(c, info.mimeType + (info.mimeType === 'text/plain' ? '; charset=utf-8' : ''), info.name);
    c.header('Content-Length', String(info.size));
    if (c.req.method === 'HEAD') return c.body(null);
    return c.body((await uploads.original(info)).stream());
  });
  const enabledExtensions = options.enabledExtensions ?? Array.from(options.extensionRoutes?.keys() ?? []);
  api.get('/extensions', c => {
    const unavailable = runtime.unavailableWorkspaceExtensions;
    const enabled = new Set(enabledExtensions.filter(name => !unavailable?.includes(name)));
    for (const name of mcp?.enabled() ?? []) enabled.add(name);
    // Eclipse replaces Notes only when the host can open and save to Logbook.
    if (mcp && !mcp.logbook && !options.extensionRoutes?.has(logbookExtensionName)) enabled.delete(logbookExtensionName);
    return c.json([...enabled]);
  });
  if (options.addons && enabledExtensions.includes(addonsExtensionName)) mountAddons(api, options.addons, options.dataDir, session, confirm);
  else api.get('/addons', async c => c.json(await options.addons?.list() ?? []));
  api.get('/addons/:id/:version/:path{.+}', c => {
    const file = options.addons?.file(c.req.param('id'), c.req.param('version'), c.req.param('path'));
    if (!file) return c.json({ error: 'This add-on is off or has changed. Reload the page.' }, 404);
    // The address contains a hash of the add-on's files.
    c.header('Cache-Control', 'private, max-age=31536000, immutable');
    return c.body(new Uint8Array(file.data), 200, { 'Content-Type': file.type });
  });
  api.all('/extensions/:name/*', async c => {
    const name = c.req.param('name');
    const handler = options.extensionRoutes?.get(name) ?? (name === logbookExtensionName ? mcp?.logbook : undefined);
    if (!handler) return c.json({ error: 'Extension is disabled.' }, 404);
    const path = c.req.path.slice(basePath.length).replace(/^\/api\/v1\/extensions\/[^/]+/, '');
    const request = new Request(c.req.raw);
    request.headers.delete('Cookie');
    request.headers.delete('Authorization');
    const response = await handler(request, path);
    if (!response.headers.has('Content-Security-Policy')) c.header('Content-Security-Policy', "sandbox; default-src 'none'");
    return c.newResponse(response.body, response);
  });
  api.get('/models', compress(), c => jsonBody(c, runtime.models));
  const agentInfo = () => ({ ...runtime.agent, build: options.build });
  api.get('/agent', c => c.json(agentInfo()));
  if (options.configPath) mountLoginStart(api, options.configPath);
  if (options.updates) mountUpdates(api, options.updates, session);
  api.get('/settings/workspace', c => {
    const settings = runtime.workspaceSettings;
    if (!settings) throw new RuntimeError(404, 'Project workspace settings are unavailable.');
    return c.json(settings);
  });
  api.put('/settings/workspace', async c => {
    const next = await body(c, workspacePreferences);
    if (confirm && next.enabled.includes('local')) {
      const saved = runtime.workspaceSettings;
      // Authorize only this revision. The queued save checks it again after any pending disable.
      if (saved && next.revision !== saved.revision) throw new RuntimeError(409, 'Workspace settings changed. Reload the settings and try again.');
      if (saved && !saved.enabled.includes('local')) confirm(c, 'workspace');
    }
    return c.json(await runtime.setWorkspaceSettings(next));
  });
  function workspaceQuery(c: Context) {
    const { location, project, q = '', path = '' } = c.req.query();
    if (!workspaceLocations.some(id => id === location) || q.length > 200) throw new RuntimeError(400, 'Choose a workspace location.');
    return { location: location as WorkspaceLocation, project, q, path, signal: AbortSignal.any([session(c), c.req.raw.signal, AbortSignal.timeout(15_000)]) };
  }
  api.get('/settings/workspace/files', compress(), async c => {
    const { location, project, q, signal } = workspaceQuery(c);
    return jsonBody(c, await runtime.projectFiles(location, project, q, signal));
  });
  api.get('/settings/workspace/file', compress(), async c => {
    const { location, project, path, signal } = workspaceQuery(c);
    const data = await runtime.projectFile(location, project, path, signal);
    // A page in the project must not run as Pilot.
    c.header('Content-Disposition', attachmentDisposition(path.slice(path.lastIndexOf('/') + 1)));
    c.header('Content-Type', 'application/octet-stream');
    return c.body(data);
  });
  api.get('/settings/workspace/browse', async c => c.json(await runtime.browseFolders(c.req.query('path'))));
  api.post('/settings/workspace/folders', async c => {
    const { path } = await body(c, projectFolder);
    confirm?.(c, 'workspace');
    return c.json(await runtime.openFolder(path), 201);
  });
  api.post('/settings/workspace/folders/:name/copies', async c => {
    const { title } = await body(c, projectCopy);
    return c.json(await runtime.copyFolder(c.req.param('name'), title), 201);
  });
  api.put('/settings/workspace/folders/:name/setup', async c => c.json(await runtime.setFolderSetup(c.req.param('name'), (await body(c, copySetup)).command)));
  api.post('/settings/workspace/folders/:name/move', async c => c.json(await runtime.moveFolder(c.req.param('name'))));
  api.delete('/settings/workspace/folders/:name', async c => c.json(await runtime.removeFolder(c.req.param('name'))));
  api.put('/settings/assistant-name', async c => {
    await runtime.setAssistantName((await body(c, assistantName)).assistantName);
    return c.json(agentInfo());
  });
  api.put('/settings/web-access', async c => {
    const { location, project, offline } = await body(c, offlineDefault);
    await runtime.setOfflineDefault(location, project, offline);
    return c.json(agentInfo());
  });
  api.get('/conversations', compress(), async c => {
    const opening = c.req.header('X-Pilot-Open-Chat'), before = c.req.query('before');
    if ((opening !== undefined && opening !== 'recent' && !validChatId(opening)) || (before !== undefined && !validChatId(before))) {
      return c.json({ error: 'Invalid chat ID.' }, 400);
    }
    const page = await runtime.listPage({ opening, before: before ? Number(before) : undefined }, c.req.raw.signal);
    if (page.before) c.header('X-Pilot-Before', page.before);
    return jsonBody(c, page.items);
  });
  api.get('/conversations/activity', compress(), async c => {
    const activity = await runtime.activity();
    const mcpIssues = mcp?.issues();
    return jsonBody(c, mcpIssues?.length ? { ...activity, mcpIssues } : activity);
  });
  api.post('/conversations/read', async c => {
    await runtime.read((await body(c, readChats)).chats);
    return c.json({ ok: true });
  });
  api.get('/conversations/awaiting-approval', async c => c.json((await runtime.activity()).waiting));
  api.post('/conversations', async c => {
    const { requestId, firstMessage, ...input } = await body(c, conversation);
    trimConversation(input);
    if (!firstMessage) return c.json(await runtime.create(input, requestId), 201);
    if (!requestId) throw new RuntimeError(400, 'Supply a request ID for the first message.');
    return c.json(await runtime.submit(input, firstMessage.text, requestId.toLowerCase(), { timezone: firstMessage.timezone, allowQuestions: firstMessage.allowQuestions, job: firstMessage.job }), 201);
  });
  api.get('/conversations/search', compress(), async c => {
    const query = c.req.query('q') ?? '';
    const archived = c.req.query('archived') ?? 'false';
    if (archived !== 'true' && archived !== 'false') return c.json({ error: 'Invalid archive filter.' }, 400);
    return jsonBody(c, { results: await runtime.search(query, archived === 'true', c.req.raw.signal) });
  });
  const chat = api.basePath('/conversations/:id');
  chat.get('/', compress(), async c => jsonBody(c, await runtime.get(c.req.param('id'))));
  mountRoutines(api, runtime);
  chat.get('/export', async c => {
    const signal = AbortSignal.any([session(c), c.req.raw.signal, ...shutdown ? [shutdown] : []]);
    const { title, markdown } = await runtime.exportChat(c.req.param('id'), originOf(c) + basePath, signal);
    c.header('Content-Type', 'text/markdown; charset=UTF-8');
    c.header('Content-Disposition', titledDownload('Pilot ' + title, '.md'));
    if (c.req.method === 'HEAD') return c.body(null);
    return c.body(new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = await markdown.next();
        signal.throwIfAborted();
        if (chunk.done) controller.close();
        else controller.enqueue(Buffer.from(chunk.value));
      },
      async cancel() { await markdown.return(); }
    }));
  });
  chat.get('/session-info', async c => c.json(await runtime.sessionInfo(c.req.param('id'), c.req.raw.signal)));
  chat.get('/changes', compress(), async c => {
    const view = c.req.query('view');
    return jsonBody(c, await runtime.projectChanges(c.req.param('id'), Number(c.req.query('workspaceRevision') ?? 0),
      AbortSignal.any([session(c), c.req.raw.signal, AbortSignal.timeout(8000)]),
      { probe: c.req.query('probe') === '1', view: view === 'reply' || view === 'chat' ? view : undefined }));
  });
  chat.post('/changes/undo', async c => {
    const { undo, workspaceRevision = 0 } = await body(c, undoChanges);
    return c.json(await runtime.undoReply(c.req.param('id'), workspaceRevision, undo));
  });
  chat.get('/commit', async c => c.json(await runtime.projectCommit(c.req.param('id'), Number(c.req.query('workspaceRevision') ?? 0),
    AbortSignal.any([session(c), c.req.raw.signal, AbortSignal.timeout(20_000)]))));
  chat.post('/commit', async c => {
    const { files, message, workspaceRevision = 0 } = await body(c, commit);
    return c.json(await runtime.commitProject(c.req.param('id'), workspaceRevision, files, message));
  });
  chat.post('/commit/message', async c => {
    const { files, workspaceRevision = 0, expectedModel } = await body(c, draftCommit);
    return c.json(await runtime.draftCommit(c.req.param('id'), workspaceRevision, files, c.req.raw.signal, expectedModel));
  });
  chat.post('/push', async c => {
    const { workspaceRevision = 0 } = await body(c, push);
    await runtime.pushProject(c.req.param('id'), workspaceRevision);
    return c.json({ ok: true });
  });
  chat.post('/branches', async c => {
    const { messageId, requestId, ...expected } = await body(c, branch);
    return c.json(await runtime.branch(c.req.param('id'), messageId, requestId, expected), 201);
  });
  chat.post('/side-questions', async c => {
    const { question, expectedModel } = await body(c, sideQuestion);
    return c.json(await runtime.askAside(c.req.param('id'), question, c.req.raw.signal, expectedModel));
  });
  chat.patch('/', async c => {
    const configure = c.req.query('summary') === '1' ? runtime.configureSummary : runtime.configure;
    return c.json(await configure(c.req.param('id'), trimConversation(await body(c, patch))));
  });
  const logbookPaths = { logbookPath, savedPath };
  chat.get('/files', compress(), async c => {
    const id = c.req.param('id'), { signal } = c.req.raw, logbook = mcp?.logbook && logbookPaths;
    if (c.req.query('probe') === '1') return c.json({ found: await runtime.hasFiles(id, signal, logbook) });
    return jsonBody(c, await runtime.files(id, c.req.query('before'), signal, c.req.query('sources') === '1', logbook));
  });
  chat.get('/history', compress(), async c => {
    const { before, from, around } = c.req.query();
    return jsonBody(c, await runtime.history(c.req.param('id'), Number(before), {
      from: from === undefined ? undefined : Number(from), around: around === undefined ? undefined : Number(around),
      // A link needs only what is around it. Whoever reads on wants to get through long stretches of steps.
      ...(around === undefined && { size: 200 })
    }));
  });
  chat.get('/pictures/:messageId/:position', async c => {
    const { id, messageId, position } = c.req.param();
    const data = await runtime.toolPicture(id, messageId, position);
    const bytes = data && Buffer.from(data, 'base64');
    const type = bytes && imageType(bytes);
    if (!type) return c.json({ error: 'Picture not found.' }, 404);
    c.header('Content-Type', type);
    c.header('Cross-Origin-Resource-Policy', 'same-origin'); // Picture IDs can be guessed, unlike those of uploads.
    c.header('Content-Security-Policy', "sandbox; default-src 'none'");
    return c.body(bytes);
  });
  chat.get('/artifacts/:artifactId/preview', async c => {
    if (!ownFrame(c)) {
      throw new HTTPException(403, { message: 'Open this preview from its Pilot conversation.' });
    }
    const { html } = await runtime.webArtifact(c.req.param('id'), c.req.param('artifactId'));
    c.header('Content-Security-Policy', artifactPreviewPolicy);
    c.header('X-Frame-Options', 'SAMEORIGIN');
    return c.html(html);
  });
  chat.get('/artifacts/:artifactId/download', async c => {
    const artifact = await runtime.downloadArtifact(c.req.param('id'), c.req.param('artifactId'));
    if ('base64' in artifact) {
      const bytes = Buffer.from(artifact.base64, 'base64');
      if (/\.pdf$/i.test(artifact.title) && bytes.toString('latin1', 0, 5) === '%PDF-') inlineFile(c, 'application/pdf', artifact.title);
      else {
        c.header('Content-Disposition', attachmentDisposition(artifact.title));
        c.header('Content-Type', 'application/octet-stream');
      }
      return c.body(bytes);
    }
    c.header('Content-Disposition', titledDownload(artifact.title, '.html'));
    return c.text(artifact.html);
  });
  chat.post('/messages', async c => {
    const { text, requestId, ...options } = await body(c, message);
    return c.json(await runtime.submit(c.req.param('id'), text, requestId, { ...options, prepare: uploads.prepare }), 202);
  });
  chat.post('/answers', async c => {
    const { questionId, answers, ...options } = await body(c, answer);
    return c.json(await runtime.answer(c.req.param('id'), { questionId, answers }, options), 202);
  });
  chat.delete('/steering/:submission', async c => {
    await runtime.removeSteer(c.req.param('id'), c.req.param('submission'));
    return c.json({ ok: true });
  });
  chat.post('/workspace-approvals/:task', async c => {
    const { allow, park } = await body(c, workspaceDecision);
    await runtime.approveWorkspace(c.req.param('id'), c.req.param('task'), allow, park, () => confirm?.(c, 'addons'));
    return c.json({ ok: true });
  });
  chat.post('/delegations/:child/cancel', async c => {
    const { assignmentId } = await body(c, cancelAssignment);
    await runtime.cancelDelegation(c.req.param('id'), c.req.param('child'), assignmentId);
    return c.json({ ok: true });
  });
  chat.post('/stop', async c => {
    await runtime.stop(c.req.param('id'), c.req.query('runId'));
    return c.json({ ok: true }, 202);
  });
  chat.post('/resume', async c => {
    const { runId, ...options } = await body(c, resumeRun);
    return c.json(await runtime.resume(c.req.param('id'), runId, options), 202);
  });
  chat.get('/events', conversationEvents(runtime, session, shutdown));
  routes.all('/api/*', c => c.json({ error: 'Unknown endpoint.' }, 404));
  if (options.webRoot) {
    if (basePath) app.get(basePath, c => c.redirect(basePath + '/' + new URL(c.req.url).search, 308));
    routes.use('/*', async (c, next) => {
      await next();
      if (c.res.ok) {
        // Hono adds Vary only when it chooses a compressed file.
        if (!c.res.headers.has('Vary')) c.header('Vary', 'Accept-Encoding');
        // Vite writes its content-hashed bundles under /assets/.
        c.header('Cache-Control', c.req.path.startsWith(basePath + '/assets/')
          ? 'public, max-age=31536000, immutable' : 'no-cache');
      }
    });
    routes.get('/chats/:id', serveStatic({ root: options.webRoot, precompressed: true, path: 'index.html' }));
    routes.use('/*', serveStatic({ root: options.webRoot, precompressed: true, rewriteRequestPath: path => path.slice(basePath.length) }));
  }
  app.notFound(c => c.json({ error: 'Not found. Open the full URL from Pilot’s startup log, including the path.' }, 404));
  app.onError((error, c) => {
    // Hono wraps a non-Error disconnect reason as the error's cause.
    const { signal } = c.req.raw;
    if (signal.aborted && (error === signal.reason || error.cause === signal.reason)) return new Response(null, { status: 499 });
    if (shutdown?.aborted && error === shutdown.reason) return c.json({ error: 'Pilot is shutting down.' }, 503);
    if (error instanceof RuntimeError) return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    console.error(JSON.stringify({ event: 'request_failed', method: c.req.method }));
    return c.json({ error: isDiskFull(error) ? 'The disk of the Pilot server is full. Free some space and try again.' : 'Internal server error.' }, 500);
  });
  return Object.assign(app, { async closeProviderLogin() { await Promise.all([login.close(), grok.close()]); }, uploads });
}
