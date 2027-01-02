import { once } from 'node:events';
import { access, constants, mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { flushCompileCache } from 'node:module';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { createRuntime, type PilotRuntime } from '@starbayhq/pilot-core';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { contains } from '@starbayhq/pilot-core/workspace';
import { changeAddon, readAddons } from './addon-files.ts';
import { openAddons, type Addons } from './addons.ts';
import { createApp } from './app.ts';
import { loadAccessToken, openSessionStore } from './auth.ts';
import { commandName, installedHome, sourceBuild } from './build.ts';
import { builtins } from './builtins.ts';
import { loadConfig } from './config.ts';
import type { ConfigFile } from './config-file.ts';
import { mcpSettingsName } from './extension-names.ts';
import { loadMcpExtensions, type McpServers } from './mcp.ts';
import { chatExtensions, loadExtensionModules, type ExtensionFetch } from './extensions.ts';
import { loadWorkspaceLocations } from './workspace-locations.ts';
import { openPasskeyStore, type PasskeyStore } from './passkey-store.ts';
import { readWebBuild, signInLink } from './sign-in.ts';
import { openPhoneAccess, type PhoneAccess } from './phone-access.ts';
import { removeOldVersions } from './updates.ts';
import { createTelegram } from './telegram-connection.ts';
import { telegramRoutineNotifier } from './telegram.ts';

// The systemd unit kills the process 30 s after the signal. Running work can use the first 15 s, and closing the rest.
const drainMs = 15_000;
const stopMs = 28_000;

export async function start(file?: ConfigFile, build = sourceBuild()) {
  process.umask(0o077);
  const { mcpServers, mcpFile, configFiles, routineChannel, dmUserId, ...config } = await loadConfig(file);
  const routineNotifier = telegramRoutineNotifier(routineChannel);
  const shutdown = new AbortController();
  let phone: PhoneAccess | undefined;
  // The owner reads these messages on a phone.
  const telegram = createTelegram(dmUserId, id => (phone?.origin ?? config.origin) + base + 'chats/' + id, shutdown.signal);
  // Only the Telegram client needs the token.
  delete process.env.PILOT_TELEGRAM_BOT_TOKEN;
  const recovery = process.env.PILOT_PASSKEY_RECOVERY === '1';
  if (recovery && config.authMode !== 'passkey') throw new Error('Passkey recovery requires server.auth = "passkey".');
  const { web, base } = await readWebBuild();
  const basePath = base.slice(0, -1);
  await mkdir(config.dataDir, { mode: 0o700, recursive: true }).catch(error => {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    throw new Error(`Pilot can’t create ${config.dataDir}. Check the parent folder’s permissions or change storage.data_dir.`);
  });
  const data = await realpath(config.dataDir);
  await access(data, constants.W_OK).catch(() => { throw new Error(`Pilot can’t write to ${data}. Check the permissions of this folder and whether its disk is read-only.`); });
  if (contains(web, data)) throw new Error('Set storage.data_dir outside the web build.');
  const extensionRoutes = new Map<string, ExtensionFetch>();
  let mcp: McpServers | undefined;
  let addOns: Addons | undefined;
  await using resources = new AsyncDisposableStack();
  let app: ReturnType<typeof createApp> | undefined;
  let passkeys: PasskeyStore | undefined;
  let token: string | undefined;
  let draining: Promise<void> | undefined;
  try {
    const opening: Promise<PilotRuntime> = createRuntime({ ...config, onArchive: chat => mcp?.archive(chat), dataDir: data, routineNotifier, ownerNotifier: telegram.notifier, directMessenger: telegram.messenger }, async () => {
      await telegram.load(data);
      const agent = await loadAgent(config.agentInstructions);
      if (config.agentModel) agent.model = config.agentModel;
      const modules = await loadExtensionModules(config.extensionModules, data);
      const modelProviders = [...config.modelProviders, ...modules.flatMap(mod => mod.providers ?? [])];
      for (const mod of modules) if (mod.fetch) extensionRoutes.set(mod.name, mod.fetch);
      // After the first start, Settings → Add-ons decides.
      if (config.notesOff && !(await readAddons(data)).notes) await changeAddon(data, 'notes', false);
      const addons = await openAddons(data, extensionRoutes);
      resources.defer(addons.close);
      addOns = addons;
      const extensions = [...chatExtensions(modules), ...addons.extensions()];
      const context = { addons, dataDir: data, codingRoot: config.codingRoot, workspaceRoot: config.workspaceRoot, started: () => opening };
      async function openLocations() {
        const project = await loadWorkspaceLocations({ ...config, dataDir: data, skillNames });
        extensions.push(...project.extensions);
        return project.workspaceApproval;
      }
      let workspaceApproval, routineServiceCheck, skillNames: (() => string[]) | undefined;
      for (const { name, open, afterLocations } of builtins) {
        if (!open || !config.enabledExtensions.includes(name)) continue;
        if (afterLocations) workspaceApproval ??= await openLocations();
        const feature = await open(context);
        if (feature.close) resources.defer(feature.close);
        if (feature.fetch) extensionRoutes.set(name, feature.fetch);
        routineServiceCheck ??= feature.routineServiceCheck;
        skillNames ??= feature.skillNames;
        extensions.push(feature.extension);
      }
      workspaceApproval ??= await openLocations();
      mcp = await loadMcpExtensions(data, mcpServers, [...extensions], mcpFile, config.enabledExtensions.includes(mcpSettingsName), configFiles);
      resources.defer(mcp.close);
      extensions.push(...mcp.extensions());
      // Unfinished and overdue work starts after this function. What can stop the start has to do so before.
      if (config.authMode === 'passkey') passkeys = await openPasskeyStore(data, config.origin, recovery);
      else token = await loadAccessToken(data);
      const port = createServer().listen(config.port, config.host);
      await once(port, 'listening');
      port.close();
      return { agent, extensions, modelProviders, workspaceApproval, routineServiceCheck };
    });
    const runtime = await opening;
    resources.defer(runtime.close); // Close the runtime before the tools it can still be using.
    addOns?.start(runtime.installExtension);
    void mcp?.start(runtime.installExtension);
    let stop = () => {};
    // The service manager starts Pilot again after an error, and then runs the newest version.
    const restart = () => {
      process.exitCode = 75;
      setImmediate(stop);
    };
    const updates = { version: build.version, home: installedHome, restart: process.env.PILOT_SERVICE ? restart : undefined };
    // A passkey belongs to one address.
    if (token) phone = await openPhoneAccess(data, config.localOrigin);
    const options = { ...config, build, phone, configPath: file?.path, updates, sessionStore: await openSessionStore(data), extensionRoutes, addons: addOns, mcp, shutdown: shutdown.signal, runtime, telegram, dataDir: data, webRoot: web, basePath };
    app = createApp(passkeys ? { ...options, passkeys } : { ...options, token: token! });
    const server = createServer(getRequestListener(app.fetch));
    const listening = once(server, 'listening');
    server.listen(config.port, config.host);
    await listening;
    telegram.listen(runtime, app.uploads);
    if (installedHome) void removeOldVersions(installedHome, build.version).catch(error => console.error(JSON.stringify({ event: 'old_versions_kept', reason: error.code })));
    if (config.openaiModel || runtime.chatgpt.status().connected || runtime.grok.status().connected) {
      void import('@earendil-works/pi-ai/api/openai-responses').catch(() => {});
    }
    if (config.deepseekModel) void import('@earendil-works/pi-ai/api/openai-completions').catch(() => {});
    const url = config.origin + base;
    const accessTokenFile = passkeys ? undefined : join(data, 'access-token');
    const passkeyCodeFile = passkeys?.grant?.path;
    if (process.stdout.isTTY) {
      if (passkeyCodeFile) console.info(`Passkey code file: ${JSON.stringify(passkeyCodeFile)}`);
      // A service log keeps what it gets. A terminal shows it to the owner.
      console.info(`Open Pilot ${build.version} at ${token ? signInLink(url, token) : url}`);
      if (accessTokenFile) console.info(`The link signs you in once, in the next ten minutes. Later, get a new one with ${commandName} sign-in, or open ${url} and choose the token file: ${JSON.stringify(accessTokenFile)}`);
    } else console.info(JSON.stringify({ event: 'ready', version: build.version, origin: config.origin, url, accessTokenFile, passkeyCodeFile }));
    const closed = once(server, 'close');
    stop = () => {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      server.close();
      // A browser keeps the connection of an event stream that has ended.
      setInterval(() => server.closeIdleConnections(), 50).unref();
      setTimeout(() => server.closeAllConnections(), 5000).unref();
      draining = runtime.drain(drainMs);
      // A tool can ignore its cancellation. The next start recovers its run, as after a crash.
      setTimeout(() => {
        console.error(JSON.stringify({ event: 'shutdown_timeout' }));
        process.exit(1);
      }, stopMs).unref();
    };
    void runtime.closed.then(end => {
      if (end.kind === 'failed') {
        // If rollback failed too, Pi puts the original SQLite error first. Log only SQLite's text for the code.
        const error = end.error instanceof AggregateError ? end.error.errors[0] : end.error;
        console.error(JSON.stringify({ event: 'storage_failed', reason: (error as { errstr?: string } | undefined)?.errstr }));
        process.exitCode = 1;
        stop();
      }
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    flushCompileCache();
    try { await closed; }
    finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } catch (error) {
    const { code, port } = (error ?? {}) as { code?: string; port?: number };
    if (code === 'EADDRINUSE' && port === config.port) {
      throw new Error(`Port ${port} is already in use. Stop the other service or change server.port.`);
    }
    throw error;
  } finally {
    shutdown.abort();
    await draining;
    await telegram.close();
    await app?.closeProviderLogin();
    passkeys?.close();
  }
}
