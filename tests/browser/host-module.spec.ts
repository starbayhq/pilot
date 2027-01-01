import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { authenticate, openWorkspace } from './actions.ts';
import { test } from './harness.ts';

test.use({ extensions: 'add = ["probe"]\nmodules.probe = ' + JSON.stringify(resolve('tests/browser/fixtures/shared-runtime.ts')) });

test('the production launcher shares Pi with configured host modules', async ({ request, harness }) => {
  const api = await authenticate(request, harness);
  const response = await request.get(api + '/extensions/probe/count', { headers: { Origin: harness.origin } });
  await expect(response).toBeOK();
  expect(await response.json()).toBe(1);
});

test('checks a host connection, uses its default effort and reviews destination changes', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Providers' }).click();
  const settings = page.getByRole('tabpanel', { name: 'Providers' });
  await settings.getByRole('button', { name: 'Details Test gateway', exact: true }).click();
  await settings.getByRole('button', { name: 'Test connection' }).click();
  await expect(settings.getByRole('status')).toHaveText('Connection verified for team/chat.');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Runtime settings, Team chat/ }).click();
  const panel = page.getByRole('dialog', { name: 'Runtime settings' });
  const model = panel.getByRole('combobox', { name: 'Model' });
  const quality = panel.getByRole('combobox', { name: 'Quality' });
  await expect(model).toHaveValue('gateway/team/chat');
  await expect(quality).toHaveValue('gateway/team/chat');
  await expect(panel).toContainText('Company hosted');
  await expect(panel.getByRole('combobox', { name: 'Thinking' })).toHaveValue('xhigh');
  await page.keyboard.press('Escape');
  await message.fill('Hello');
  await message.press('Enter');
  await expect(page.getByText('Test reply from team/chat with xhigh effort.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^Runtime settings, Team chat/ }).click();
  await quality.selectOption({ label: 'Fast' });
  await expect(model).toHaveValue('fast/team/chat');
  await expect(model.locator('option:checked')).toHaveText('Team chat');
  await expect(panel).toContainText('Test gateway · Fast');
  await expect(panel).toContainText('approval on the host');
  await model.selectOption({ label: 'Other chat' });
  await expect(panel.getByRole('button', { name: 'Switch to Outside service' })).toBeVisible();
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect(model).toHaveValue('fast/team/chat');
  await expect(quality).toHaveValue('fast/team/chat');
  await model.selectOption({ label: 'Local echo' });
  await expect(quality).toHaveCount(0);
});

test('a new chat follows the provider saved in Settings without a reload', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  await expect(page.getByRole('button', { name: /^Runtime settings, Team chat/ })).toBeVisible();
  const open = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('tab', { name: 'Providers' }).click();
    return page.getByRole('tabpanel', { name: 'Providers' });
  };
  let settings = await open();
  await settings.getByRole('button', { name: 'Set up Fireworks' }).click();
  await settings.getByLabel('API key', { exact: true }).fill('saved-test-key');
  await settings.getByLabel('Model IDs').fill('auto');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect(settings.getByRole('status')).toHaveText('Provider saved.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /^Runtime settings, Fireworks · Nexus Auto/ })).toBeVisible();

  settings = await open();
  await settings.getByRole('button', { name: 'Manage Fireworks' }).click();
  page.once('dialog', dialog => dialog.accept());
  await settings.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(settings.getByRole('status')).toHaveText('Provider disconnected.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /^Runtime settings, Team chat/ })).toBeVisible();
});
