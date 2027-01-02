import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect } from '@playwright/test';
import { checkAddon, packAddon } from '../../packages/server/src/addon-files.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { chooseModel, openWorkspace, send } from './actions.ts';
import { test } from './harness.ts';

const server = `const route = ({ model, ...entry }) => ({
  ...entry, api: 'openai-completions', mayRequireApproval: true,
  models: [{ id: 'team/chat', name: model, contextWindow: 64000, maxTokens: 4096,
    reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' }, defaultThinkingLevel: 'xhigh' }],
  async request(init) {
    const { model, reasoning_effort } = JSON.parse(init.body);
    const delta = { content: 'Test reply from ' + model + ' with ' + reasoning_effort + ' effort.' };
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] }) + '\\n\\ndata: [DONE]\\n\\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  }
});
export default { providers: [
  route({ name: 'Test gateway', destination: 'team', model: 'Team chat', quality: 'Frontier', billing: 'company' }),
  route({ id: 'fast', name: 'Test gateway · Fast', destination: 'team', model: 'Team chat', quality: 'Fast', billing: 'company' }),
  route({ id: 'elsewhere', name: 'Outside service', destination: 'outside', model: 'Other chat' })
] };`;

test('uses the models of an add-on without a reload, and asks before a chat moves to another destination', async ({ page }) => {
  const files = { 'addon.json': JSON.stringify({ id: 'gateway', name: 'Gateway', description: 'Our models.' }), 'server.mjs': server };
  const buffer = await packAddon(checkAddon(new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]))));
  await withBrowserHost({ withAddons: true }, async host => {
    await openWorkspace(page, host);
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await expect(page.getByRole('button', { name: /^Runtime settings, Local echo/ })).toBeVisible();
    await settings.click();
    await page.getByRole('tab', { name: 'Add-ons' }).click();
    await page.getByRole('tabpanel', { name: 'Add-ons' }).locator('input[type=file]').setInputFiles({ name: 'gateway.tar.gz', mimeType: 'application/gzip', buffer });
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText(/^Added Gateway\./)).toBeVisible();

    await page.getByRole('tab', { name: 'Providers' }).click();
    const providers = page.getByRole('tabpanel', { name: 'Providers' });
    await providers.getByRole('button', { name: 'Details Test gateway', exact: true }).click();
    await expect(providers).toContainText('Comes from an add-on');
    await providers.getByRole('button', { name: 'Test connection' }).click();
    await expect(providers.getByRole('status')).toHaveText('team/chat answers.');
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: /^Runtime settings, Team chat/ }).click();
    const panel = page.getByRole('dialog', { name: 'Runtime settings' });
    const model = panel.getByRole('button', { name: 'Model, Team chat' });
    const quality = panel.getByRole('combobox', { name: 'Quality' });
    await expect(quality).toHaveValue('addon.gateway/team/chat');
    await expect(panel).toContainText('Company hosted');
    await expect(panel.getByRole('combobox', { name: 'Thinking' })).toHaveValue('xhigh');
    await page.keyboard.press('Escape');
    await send(page, 'Hello');
    await expect(page.getByText('Test reply from team/chat with xhigh effort.', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: /^Runtime settings, Team chat/ }).click();
    await quality.selectOption({ label: 'Fast' });
    await expect(quality).toHaveValue('addon.gateway.fast/team/chat');
    await expect(model).toBeVisible();
    await expect(panel).toContainText('Test gateway · Fast');
    await expect(panel).toContainText('approval on the host');
    await chooseModel(panel, 'Other chat');
    await expect(panel.getByRole('button', { name: 'Switch to Outside service' })).toBeVisible();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await expect(quality).toHaveValue('addon.gateway.fast/team/chat');
    await chooseModel(panel, 'Local echo');
    await expect(quality).toHaveCount(0);
  });
});

test('connects a model server in Settings and chats with it', async ({ page }) => {
  const models = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer team-key') return response.writeHead(401).end();
    if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'small', max_model_len: 64000 }, { id: 'silent' }] }));
    if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hello from your own server.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(models, 'listening');
  try {
    await withBrowserHost({ withAddons: true }, async host => {
      await openWorkspace(page, host);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('tab', { name: 'Providers' }).click();
      await page.getByRole('button', { name: 'Open add-ons' }).click();
      const addons = page.getByRole('tabpanel', { name: 'Add-ons' });
      await addons.getByRole('checkbox', { name: 'Model servers' }).click();
      await addons.getByLabel('Address of the server').fill('http://127.0.0.1:' + (models.address() as AddressInfo).port);
      await addons.getByRole('button', { name: 'Find models' }).click();
      await expect(addons.getByText('The server asks for a key.')).toBeVisible();
      await addons.getByLabel('Key', { exact: true }).fill('team-key');
      await addons.getByRole('button', { name: 'Find models' }).click();
      await expect(addons.getByText('This server doesn’t say how large it is.')).toBeVisible();
      await addons.getByLabel('Name', { exact: true }).fill('My server');
      await addons.getByRole('checkbox', { name: 'small' }).check();
      await expect(addons.getByRole('spinbutton', { name: 'Context window in tokens' })).toHaveValue('64000');
      await addons.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(addons.getByRole('group', { name: 'My server' })).toContainText('with small');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: /^Runtime settings, small/ })).toBeVisible();
      await send(page, 'Hello');
      await expect(page.getByRole('paragraph').filter({ hasText: 'Hello from your own server.' })).toBeVisible();
    });
  } finally { models.close(); }
});

test('a new chat follows the provider saved in Settings without a reload', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  await expect(page.getByRole('button', { name: /^Runtime settings, Local echo/ })).toBeVisible();
  const open = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('tab', { name: 'Providers' }).click();
    return page.getByRole('tabpanel', { name: 'Providers' });
  };
  let settings = await open();
  await settings.getByRole('button', { name: 'Set up Fireworks' }).click();
  // A key is enough, because good models are ticked. Pilot tries it at once.
  await settings.getByLabel('API key', { exact: true }).fill('wrong-key');
  await settings.getByRole('searchbox', { name: 'Search models' }).fill('glm latest');
  await expect(settings.getByRole('checkbox', { checked: true })).toHaveCount(2);
  await page.route('**/providers/models/fireworks/test', route => route.fulfill({ status: 502, json: { error: 'The provider rejected the credentials.' } }));
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(settings.getByRole('alert')).toHaveText(/^Saved, but .*glm-latest doesn’t answer\. The provider rejected the credentials\.$/);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /^Runtime settings, Fireworks · GLM/ })).toBeVisible();

  settings = await open();
  await settings.getByRole('button', { name: 'Manage Fireworks' }).click();
  page.once('dialog', dialog => dialog.accept());
  await settings.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(settings.getByRole('status').last()).toHaveText('Provider disconnected.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /^Runtime settings, Local echo/ })).toBeVisible();
});
