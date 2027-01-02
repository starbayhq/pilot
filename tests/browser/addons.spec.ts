import { execFile } from 'node:child_process';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { packAddon, readAddonFolder, unpackAddon } from '../../packages/server/src/addon-files.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openSnapshot, openWorkspace, seedChat, send, waitForApproval } from './actions.ts';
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

test('makes an add-on in a chat, shows its files before it runs, and adds its button without a reload', async ({ page }) => {
  await page.clock.install();
  const button = (label: string) => `export default {
  composerActions(element) {
    const button = element.appendChild(document.createElement('button'));
    button.textContent = '${label}';
  }
};`;
  const save = (change: object) => fauxToolCall('save_addon', { id: 'star', name: 'Star', description: 'Adds a button below the message.', ...change });
  const script = [fauxToolCall('read_addon', {}), save({ files: [{ path: 'web.js', text: button('Star') }] })];
  await withBrowserHost({ withAddons: true, mockResponse: async () => {
    const call = script.shift();
    return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
  } }, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('/add-on');
    await message.press('Enter');
    await expect(message).toHaveValue('Make me an add-on that ');
    await send(page, 'Make me an add-on that adds a button');
    const card = page.getByRole('region', { name: 'Workspace approval' });
    const star = page.getByRole('button', { name: 'Star', exact: true });
    await expect(card).toContainText('Add the add-on Star?');
    await expect(card.locator('.request')).toContainText('document.createElement');
    await expect(star).toHaveCount(0);
    await waitForApproval(card.getByRole('button', { name: 'Approve' }));
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(star).toBeVisible();

    const api = host.url + 'api/v1/';
    const [{ version }] = await (await page.request.get(api + 'addons')).json();
    script.push(save({ base: version, files: [{ path: 'web.js', text: 'export const button = 1;' }] }));
    await send(page, 'Change it');
    await expect(card).toContainText('Change the add-on Star?');
    await waitForApproval(card.getByRole('button', { name: 'Approve' }));
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('addon.star: web.js has no default export. Tell Pilot');
    await expect(star).toHaveCount(0);
  });
});

test('says what an add-on from a chat can do and shows each of its files', async ({ page }) => {
  await page.clock.install();
  await withBrowserHost({}, async host => {
    const snapshot = await seedChat(page, host, 'Add-ons');
    const request = { id: 'standup', name: 'Standup', description: 'Collects what you did today.' };
    const code = Array.from({ length: 40 }, (_, line) => `const line${line} = ${line};`).join('\n');
    snapshot.status = 'running';
    snapshot.liveTools = [
      { ...request, files: [{ path: 'server.mjs', text: code }, { path: 'web.js', text: 'export default {};' }] },
      { ...request, base: 'a'.repeat(16), files: [{ path: 'web.js', text: '' }] },
      { ...request, files: [{ path: 'skills/standup/SKILL.md', text: 'Write a standup.\u202e' }] }
    ].map((args, index) => ({ name: 'save_addon', status: 'sleeping', output: '',
      approval: { taskId: String(index + 7), park: 1, external: true, addon: true, arguments: JSON.stringify(args, null, 2) } }));
    await openSnapshot(page, host, snapshot, 'static');
    const cards = page.getByRole('region', { name: 'Workspace approval' });
    await expect(cards).toHaveCount(3);
    const [add, change, skill] = await cards.all();
    await expect(add).toContainText('Add the add-on Standup?');
    await expect(add).toContainText('Collects what you did today.');
    await expect(add).toContainText('It can read your chats, keys and files and act as you, and nothing limits it.');
    await expect(add).toContainText('More below. Scroll to review the whole request.');
    await expect(add.locator('.request h3')).toHaveText(['server.mjs', 'web.js']);
    // Each line has its number.
    await expect(add.locator('.request pre').first().locator('span')).toHaveCount(40);
    await expect(change).toContainText('Change the add-on Standup?');
    await expect(change).toContainText('Files that aren’t shown here stay as they are.');
    await expect(change.locator('.request h3')).toHaveText('web.js · deleted');
    await expect(skill).toContainText('It contains instructions for the model and no code of its own.');
    await expect(skill).toContainText('This request contains hidden or direction-changing characters');
    expect(await add.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
});

test('adds the add-on that comes with Pilot in Settings, turns it off and removes it, without a reload', async ({ page }) => {
  await withBrowserHost({ withAddons: true }, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('/settings');
    await message.press('Enter');
    await page.getByRole('tab', { name: 'Extensions' }).click();
    const addons = page.getByRole('region', { name: 'Add-ons' });
    await addons.getByRole('button', { name: 'Add Goal' }).click();
    await expect(addons.getByRole('heading', { name: 'Add Goal?' })).toBeFocused();
    await expect(addons).toContainText('server.mjs runs inside Pilot and can use everything that Pilot can.');
    await expect(addons).toContainText('Nothing limits what an add-on can do.');
    await addons.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(addons.getByRole('status')).toHaveText('Added Goal. Chats can use it from their next message.');
    await addons.getByRole('button', { name: 'Update Goal' }).click();
    await expect(addons.getByRole('status')).toHaveText('You have the current version of Goal.');
    await addons.getByLabel('Add from a Git address').fill('/home/me/addon');
    await addons.getByRole('button', { name: 'Look at it' }).click();
    await expect(addons.getByRole('alert')).toContainText('Enter the web address of a Git repository');
    await expect(addons.getByLabel('Add from a Git address')).toHaveValue('/home/me/addon');

    const offered = page.getByText('Keep going until a goal is met');
    async function look(shown: boolean) {
      await page.keyboard.press('Escape');
      // The browser reports a closed dialog in its next frame, and only then the page removes it and can open it again.
      // A closed one has no role, so look for the element.
      await expect(page.locator('dialog.settings')).toHaveCount(0);
      await message.fill('/goal');
      await expect(offered).toHaveCount(shown ? 1 : 0);
      await message.fill('/settings');
      await message.press('Enter');
      await page.getByRole('tab', { name: 'Extensions' }).click();
    }
    await look(true);
    await addons.getByRole('button', { name: 'Turn off Goal' }).click();
    await expect(addons.getByRole('button', { name: 'Turn on Goal' })).toBeVisible();
    await look(false);
    await addons.getByRole('button', { name: 'Turn on Goal' }).click();
    await expect(addons.getByRole('button', { name: 'Turn off Goal' })).toBeVisible();
    await look(true);
    page.once('dialog', dialog => dialog.accept());
    await addons.getByRole('button', { name: 'Remove Goal' }).click();
    await expect(addons.getByRole('button', { name: 'Add Goal' })).toBeVisible();
    await look(false);
  });
});

test('adds an add-on from a file and downloads it as one', async ({ page }) => {
  await withBrowserHost({ withAddons: true }, async host => {
    await openWorkspace(page, host);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('/settings');
    await page.keyboard.press('Enter');
    await page.getByRole('tab', { name: 'Extensions' }).click();
    const addons = page.getByRole('region', { name: 'Add-ons' });
    await expect(addons.getByRole('link', { name: 'Download Goal' })).toHaveCount(0);
    const buffer = await packAddon(await readAddonFolder(resolve('addons/goal')));
    async function choose(name: string, buffer: Buffer) {
      const chooser = page.waitForEvent('filechooser');
      await addons.getByRole('button', { name: 'Add from a file' }).click();
      await (await chooser).setFiles({ name, mimeType: 'application/gzip', buffer });
    }
    await choose('notes.gz', Buffer.from('Notes'));
    await expect(addons.getByRole('alert')).toContainText('Pilot cannot read this file.');
    await choose('goal.tar.gz', buffer);
    await expect(addons.getByRole('heading', { name: 'Add Goal?' })).toBeFocused();
    await expect(addons).toContainText('From a file');
    await addons.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(addons.getByRole('status')).toHaveText('Added Goal. Chats can use it from their next message.');
    await expect(addons.getByRole('button', { name: 'Update Goal' })).toHaveCount(0);
    const download = page.waitForEvent('download');
    await addons.getByRole('link', { name: 'Download Goal' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('goal.tar.gz');
    expect(await unpackAddon(await readFile(await file.path()))).toEqual(await unpackAddon(buffer));
  });
});
