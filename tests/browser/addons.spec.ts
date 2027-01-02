import { execFile } from 'node:child_process';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { openWorkspace } from './actions.ts';
import { launchServer, serverAddress } from './server.ts';

const sample = {
  'addon.json': JSON.stringify({ id: 'sample', name: 'Sample', description: 'Counts presses.' }),
  'server.mjs': `let count = 0; export default { fetch: (request, path) => path === '/count' && request.method === 'POST'
    ? Response.json(++count) : new Response(null, { status: 404 }) };`,
  'web.js': `import { label } from './label.js';
    const draw = (button, context) => { button.title = context.model + ' ' + context.draft.length; };
    let built = 0;
    function view(element, context) {
      built++;
      const text = element.appendChild(document.createElement('p'));
      const update = context => { text.textContent = 'View ' + built + ', draft ' + context.draft; };
      update(context);
      return { update, beforeLeave: () => context.conversationId === null };
    }
    export default {
      composerActions(element, context) {
        const button = element.appendChild(document.createElement('button'));
        button.type = 'button';
        button.textContent = label;
        button.onclick = async () => { button.textContent = 'Count ' + await (await context.request('/count', { method: 'POST' })).json(); };
        draw(button, context);
        return { update: context => draw(button, context), destroy: () => button.remove() };
      },
      panel: () => ({ title: 'Sample', view })
    };`,
  'label.js': `export const label = 'Press me';`
};

test('adds add-ons to a running Pilot from the command line and shows their page parts', async ({ page, isMobile }) => {
  const { port, url } = await serverAddress();
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-addons-'));
  const config = join(temp.path, 'config.toml');
  await writeFile(config, `[server]\nport = ${port}\n[agent]\ninstructions = ${JSON.stringify(resolve('agents/chat.md'))}`);
  const env = { PILOT_CONFIG: config };
  const server = launchServer(url, env);
  const addon = async (...args: string[]) => (await promisify(execFile)(process.execPath, [resolve('packages/server/dist/server.mjs'), 'addon', ...args],
    { env: { ...process.env, ...env, INIT_CWD: temp.path } })).stdout;
  async function write(name: string, files: Record<string, string>) {
    await mkdir(join(temp.path, name), { recursive: true });
    for (const [path, text] of Object.entries(files)) await writeFile(join(temp.path, name, path), text);
  }
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  try {
    await server.ready;
    await openWorkspace(page, { url, token: (await readFile(join(temp.path, 'data/access-token'), 'utf8')).trim() });
    await expect(message).toBeEditable();
    await write('sample', sample);
    await write('broken', { 'addon.json': JSON.stringify({ id: 'broken', name: 'Broken', description: 'Never works.' }), 'server.mjs': 'export default {};' });
    expect(await addon('add', 'sample', '--yes')).toContain('Added Sample.');
    await addon('add', 'broken', '--yes');
    await addon('add', resolve('addons/goal'), '--yes');

    await page.reload();
    await message.fill('/goal');
    await expect(page.getByText('Keep going until a goal is met')).toBeVisible();
    await message.press('Enter');
    await expect(message).toHaveValue('Goal: ');
    const button = page.getByRole('button', { name: 'Press me' });
    await expect(button).toHaveAttribute('title', / 6$/);
    await message.fill('Goal: pass');
    await expect(button).toHaveAttribute('title', / 10$/);
    await button.click();
    await expect(page.getByRole('button', { name: 'Count 1' })).toBeVisible();

    if (!isMobile) {
      await page.getByRole('button', { name: 'Show sidebar' }).click();
      await page.getByRole('tab', { name: 'Sample' }).click();
      await expect(page.getByText('View 1, draft Goal: pass')).toBeVisible();
      await message.fill('Goal: pass it');
      // The view got the change. It was not built again.
      await expect(page.getByText('View 1, draft Goal: pass it')).toBeVisible();
      await page.getByRole('tab', { name: 'Info' }).click();
      await expect(page.getByText('View 1')).toHaveCount(0);
    } else await page.getByRole('button', { name: 'Open navigation' }).click();

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('tab', { name: 'Extensions' }).click();
    const list = page.getByRole('region', { name: 'Add-ons' }).getByRole('listitem');
    await expect(list).toHaveCount(3);
    await expect(list.filter({ hasText: 'Broken' })).toContainText('This add-on could not load. Provide tools');
    await expect(list.filter({ hasText: 'Goal' })).toContainText(resolve('addons/goal'));
    await page.keyboard.press('Escape');

    expect(await addon('off', 'sample')).toContain('Turned sample off.');
    await page.reload();
    await expect(message).toBeEditable();
    await message.fill('/goal');
    await expect(page.getByText('Keep going until a goal is met')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Press me' })).toHaveCount(0);
  } finally { await server.stop(); }
});
