import { once } from 'node:events';
import { access, constants, mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { flushCompileCache } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createRuntime, type PilotRuntime } from '@starbayhq/pilot-core';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { contains } from '@starbayhq/pilot-core/workspace';
import pilot from '../../../package.json' with { type: 'json' };
import { createApp } from './app.ts';
import { loadAccessToken } from './auth.ts';
import { builtins } from './builtins.ts';
import { loadConfig } from './config.ts';
import type { ConfigFile } from './config-file.ts';
import { logbookExtensionName, mcpToolPrefix } from './extension-names.ts';
import type { MissingServer } from './mcp.ts';
import { chatExtensions, loadExtensionModules, type ExtensionFetch } from './extensions.ts';
import { loadWorkspaceLocations } from './workspace-locations.ts';
import { openPasskeyStore, type PasskeyStore } from './passkey-store.ts';
import { createTelegram } from './telegram-connection.ts';
import { telegramRoutineNotifier } from './telegram.ts';

// The systemd unit kills the process 30 s after the signal. Running work can use the first 15 s, and closing the rest.
const drainMs = 15_000;
const stopMs = 28_000;

export async function start(file?: ConfigFile) {
  process.umask(0o077);
  const { mcpServers, routineChannel, dmUserId, ...config } = await loadConfig(file);
  const routineNotifier = telegramRoutineNotifier(routineChannel);
  const shutdown = new AbortController();
  const telegram = createTelegram(dmUserId, id => config.origin + base + 'chats/' + id, shutdown.signal);
  // Only the Telegram client needs the token.
  delete process.env.PILOT_TELEGRAM_BOT_TOKEN;
  const recovery = process.env.PILOT_PASSKEY_RECOVERY === '1';
  if (recovery && config.authMode !== 'passkey') throw new Error('Passkey recovery requires server.auth = "passkey".');
  const webRoot = fileURLToPath(new URL('../../web/build/', import.meta.url));
  const web = await realpath(webRoot).catch(() => { throw new Error('Run pnpm build before starting the server.'); });
  const baseFile = await readFile(join(web, 'pilot-base-path.txt'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Rebuild the web client with pnpm build before starting the server.');
    throw error;
  });
  const base = baseFile.trim();
  if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Invalid web build base path. Rebuild with pnpm build.');
  const basePath = base.slice(0, -1);
  await mkdir(config.dataDir, { mode: 0o700, recursive: true }).catch(error => {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    throw new Error(`Pilot can’t create ${config.dataDir}. Check the parent folder’s permissions or change storage.data_dir.`);
  });
  const data = await realpath(config.dataDir);
  await access(data, constants.W_OK).catch(() => { throw new Error(`Pilot can’t write to ${data}. Check the permissions of this folder and whether its disk is read-only.`); });
  if (contains(web, data)) throw new Error('Set storage.data_dir outside the web build.');
  const extensionRoutes = new Map<string, ExtensionFetch>();
  const missing: MissingServer[] = [];
  await using resources = new AsyncDisposableStack();
  let app: ReturnType<typeof createApp> | undefined;
  let passkeys: PasskeyStore | undefined;
  let token: string | undefined;
  let draining: Promise<void> | undefined;
  let findMissing: (() => Promise<void>) | undefined;
  try {
    const opening: Promise<PilotRuntime> = createRuntime({ ...config, dataDir: data, routineNotifier, ownerNotifier: telegram.notifier, directMessenger: telegram.messenger }, async () => {
      await telegram.load(data);
      const agent = await loadAgent(config.agentInstructions);
      const modules = await loadExtensionModules(config.extensionModules, data);
      for (const mod of modules) if (mod.fetch) extensionRoutes.set(mod.name, mod.fetch);
      const extensions = chatExtensions(modules);
      const context = { dataDir: data, codingRoot: config.codingRoot, workspaceRoot: config.workspaceRoot, started: () => opening };
      async function openLocations() {
        const project = await loadWorkspaceLocations({ ...config, dataDir: data });
        extensions.push(...project.extensions);
        return project.workspaceApproval;
      }
      let workspaceApproval, routineServiceCheck;
      for (const { name, open, afterLocations } of builtins) {
        if (!open || !config.enabledExtensions.includes(name)) continue;
        if (afterLocations) workspaceApproval ??= await openLocations();
        const feature = await open(context);
        if (feature.close) resources.defer(feature.close);
        if (feature.fetch) extensionRoutes.set(name, feature.fetch);
        routineServiceCheck ??= feature.routineServiceCheck;
        extensions.push(feature.extension);
      }
      workspaceApproval ??= await openLocations();
      if (mcpServers.length) {
        if (extensions.some(extension => extension.tools?.some(tool => tool.name.startsWith(mcpToolPrefix)))) {
          throw new Error('Non-MCP extensions cannot use the reserved mcp__ tool prefix when MCP is enabled.');
        }
        const { loadMcpExtensions } = await import('./mcp.ts');
        extensions.push(...await loadMcpExtensions(mcpServers, extensions, missing));
        const logbook = mcpServers.find(server => server.name === 'logbook');
        if (logbook) {
          const { logbookNotes } = await import('./logbook.ts');
          extensionRoutes.set(logbookExtensionName, logbookNotes(logbook));
        }
        if (missing.length) {
          const { awaitMcpServers } = await import('./mcp-retry.ts');
          findMissing = () => awaitMcpServers(missing, runtime.installExtension, shutdown.signal);
        }
      }
      // Unfinished and overdue work starts after this function. What can stop the start has to do so before.
      if (config.authMode === 'passkey') passkeys = await openPasskeyStore(data, config.origin, recovery);
      else token = await loadAccessToken(data);
      const port = createServer().listen(config.port, config.host);
      await once(port, 'listening');
      port.close();
      return { agent, extensions, workspaceApproval, routineServiceCheck };
    });
    const runtime = await opening;
    resources.defer(runtime.close); // Close the runtime before the tools it can still be using.
    void findMissing?.();
    const options = { ...config, extensionRoutes, missingMcp: missing, shutdown: shutdown.signal, runtime, telegram, dataDir: data, webRoot: web, basePath };
    app = createApp(passkeys ? { ...options, passkeys } : { ...options, token: token! });
    const server = createServer(getRequestListener(app.fetch));
    const listening = once(server, 'listening');
    server.listen(config.port, config.host);
    await listening;
    telegram.listen(runtime, app.uploads);
    if (config.openaiModel || runtime.chatgpt.status().connected) {
      void import('@earendil-works/pi-ai/api/openai-responses').catch(() => {});
    }
    if (config.deepseekModel) void import('@earendil-works/pi-ai/api/openai-completions').catch(() => {});
    console.info(JSON.stringify({
      event: 'ready', version: pilot.version, origin: config.origin, url: config.origin + base,
      ...(passkeys ? { passkeyCodeFile: passkeys.grant?.path } : { accessTokenFile: join(data, 'access-token') })
    }));
    const closed = once(server, 'close');
    const stop = () => {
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
        // SQLite's own text for the error code, such as “database or disk is full”.
        console.error(JSON.stringify({ event: 'storage_failed', reason: (end.error as { errstr?: string } | undefined)?.errstr }));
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
