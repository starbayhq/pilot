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

test('a host provider appears in Runtime and sends the model default on the first message', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  await page.getByRole('button', { name: /^Runtime settings, Local echo/ }).click();
  const panel = page.getByRole('dialog', { name: 'Runtime settings' });
  await panel.getByRole('combobox', { name: 'Model' }).selectOption({ label: 'Team chat' });
  await expect(panel.getByRole('combobox', { name: 'Thinking' })).toHaveValue('xhigh');
  await page.keyboard.press('Escape');
  await message.fill('Hello');
  await message.press('Enter');
  await expect(page.getByText('Test reply from team/chat with xhigh effort.', { exact: true })).toBeVisible();
});
