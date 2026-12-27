import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { createRuntime, type RuntimeOptions } from '@starbayhq/pilot-core';
import { createApp } from '../../src/app.ts';
import { createTelegram } from '../../src/telegram-connection.ts';

export async function withBrowserHost(options: Omit<RuntimeOptions, 'dataDir'>, use: (host: { url: string; token: string }) => Promise<void>) {
  const webRoot = resolve('packages/web/build');
  const base = (await readFile(join(webRoot, 'pilot-base-path.txt'), 'utf8')).trim();
  const basePath = base.slice(0, -1);
  const dataDir = await mkdtemp(join(tmpdir(), 'pilot-browser-fixture-'));
  try {
    let origin = '';
    const shutdown = new AbortController();
    const telegram = createTelegram(undefined, id => origin + base + 'chats/' + id, shutdown.signal);
    await telegram.load(dataDir);
    const runtime = await createRuntime({ ownerNotifier: telegram.notifier, directMessenger: telegram.messenger, ...options, dataDir });
    const server = createServer();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const token = 'browser-fixture-token';
      const app = createApp({ origin, token, dataDir, webRoot, basePath, runtime, telegram, shutdown: shutdown.signal });
      server.on('request', getRequestListener(app.fetch));
      telegram.listen({ receive: (id, text, _file, fresh) => runtime.receiveDirectMessage(id, text, undefined, fresh), activity: runtime.activity, connecting: runtime.connectAlerts });
      await use({ url: origin + base, token });
    } finally {
      shutdown.abort();
      server.close();
      server.closeAllConnections();
      await telegram.close();
      await runtime.close();
    }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}
