import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { createRuntime, type RuntimeOptions } from '@starbayhq/pilot-core';
import { createAddonTools } from '../../src/addon-tools.ts';
import { openAddons } from '../../src/addons.ts';
import { createApp } from '../../src/app.ts';
import { loadMcpExtensions } from '../../src/mcp.ts';
import type { ExtensionFetch } from '../../src/extensions.ts';
import { createMessengers } from '../../src/messengers.ts';

export async function withBrowserHost({ withAddons, ...options }: Omit<RuntimeOptions, 'dataDir'> & { withAddons?: true }, use: (host: { url: string; token: string }) => Promise<void>) {
  const webRoot = resolve('packages/web/build');
  const base = (await readFile(join(webRoot, 'pilot-base-path.txt'), 'utf8')).trim();
  const basePath = base.slice(0, -1);
  const dataDir = await mkdtemp(join(tmpdir(), 'pilot-browser-fixture-'));
  try {
    let origin = '';
    const shutdown = new AbortController();
    const messengers = createMessengers(id => origin + base + 'chats/' + id);
    const extensionRoutes = new Map<string, ExtensionFetch>();
    const addons = withAddons && await openAddons(dataDir, extensionRoutes, messengers, ['pilot.routines']);
    const mcp = !addons ? undefined : await loadMcpExtensions(dataDir, [], [], undefined, true, undefined, addons.mcp);
    const runtime = await createRuntime({ ownerNotifier: messengers.owner, directMessenger: messengers.direct, routineNotifier: messengers.routines,
      routinesEnabled: () => !addons || addons.on('routines'), ...options, dataDir },
      addons && (async () => ({ agent: { instructions: '' }, modelProviders: addons.modelProviders(), extensions: [createAddonTools(dataDir, addons)] })));
    addons?.start(runtime, mcp);
    void mcp?.start(runtime.installExtension);
    const server = createServer();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const token = 'browser-fixture-token';
      const app = createApp({ origin, token, dataDir, webRoot, basePath, runtime, shutdown: shutdown.signal,
        enabledExtensions: ['pilot.routines', ...addons ? ['pilot.add-ons', 'pilot.mcp'] : []], ...addons && { addons, extensionRoutes, mcp } });
      server.on('request', getRequestListener(app.fetch));
      messengers.start(runtime, app.uploads);
      await use({ url: origin + base, token });
    } finally {
      shutdown.abort();
      server.close();
      server.closeAllConnections();
      await messengers.close();
      addons?.close();
      await runtime.close();
      await mcp?.close();
    }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}
