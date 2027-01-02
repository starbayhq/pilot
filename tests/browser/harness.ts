import { test as base, type Locator } from '@playwright/test';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { launchServer, serverAddress } from './server.ts';

/** `home` stands in for the home folder of a Pilot that the launcher starts. */
export type Harness = { origin: string; url: string; token: string; home?: string };

export const test = base.extend<{ inProcess: boolean; runtime: string; extensions: string; harness: Harness; message: Locator }>({
  inProcess: [false, {option:true}],
  runtime: ['', {option:true}],
  extensions: ['', {option:true}],
  message: async ({ page }, use) => use(page.getByRole('textbox', { name: 'Message', exact: true })),
  // Set up before the browser context so its event streams close before the host drains.
  harness: [async ({runtime,extensions,inProcess}, use, { tags }) => {
    if (inProcess && !runtime && !extensions && !tags.includes('@launcher')) {
      return withBrowserHost({}, ({ url, token }) => use({ origin: new URL(url).origin, url: url.slice(0, -1), token }));
    }
    const { port, origin, url } = await serverAddress();
    await using temp = await mkdtempDisposable(join(tmpdir(),'pilot-browser-'));
    const config = join(temp.path,'config.toml');
    await writeFile(config, '[server]\nport = '+port+'\n[agent]\ninstructions = '+JSON.stringify(resolve('agents/chat.md'))
      + (extensions ? '\n[extensions]\n' + extensions : '')
      + (runtime ? '\n[runtime]\n'+runtime : ''));
    const home = join(temp.path, 'home');
    await mkdir(home);
    const server = launchServer(url, { PILOT_CONFIG: config, HOME: home, XDG_CONFIG_HOME: '', OPENAI_API_KEY: 'offline-browser-fixture', OPENCODE_API_KEY: 'offline-browser-fixture' });
    try {
      await server.ready;
      await use({origin,url,home,token:(await readFile(join(temp.path,'data/access-token'),'utf8')).trim()});
    } finally { await server.stop(); }
  }, { auto: true }]
});
