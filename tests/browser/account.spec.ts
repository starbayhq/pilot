import { expect, type Page } from '@playwright/test';
import { openWorkspace } from './actions.ts';
import { test } from './harness.ts';

async function openSettings(page: Page) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('/settings');
  await page.keyboard.press('Enter');
  return page.getByRole('tabpanel', { name: 'Account' });
}

test('turns the automatic start on and off, and hides it where Pilot cannot change it', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  let state: object = {}, refuse = true;
  const wanted: unknown[] = [];
  await page.route('**/api/v1/login-start', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: state });
    wanted.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: 502, json: { error: 'The system did not change this.' } });
    state = { ...state, ...route.request().postDataJSON() };
    return route.fulfill({ json: state });
  });
  const answered = page.waitForResponse('**/api/v1/login-start');
  let account = await openSettings(page);
  await (await answered).finished();
  await expect(account.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await expect(account.getByRole('heading', { name: 'Automatic start' })).toHaveCount(0);

  state = { on: true, background: true };
  await page.reload();
  account = await openSettings(page);
  await expect(account.getByText('Pilot starts when you log in to its computer')).toBeVisible();
  await expect(account.getByRole('button', { name: 'Sign out' })).toBeInViewport({ ratio: 1 });
  await account.getByRole('button', { name: 'Turn off automatic start' }).click();
  await expect(account.getByRole('alert')).toHaveText('The system did not change this.');
  refuse = false;
  await account.getByRole('button', { name: 'Turn off automatic start' }).click();
  await expect(account.getByText('Pilot runs until you log out of its computer')).toBeVisible();
  await expect(account.getByRole('alert')).toHaveCount(0);
  await account.getByRole('button', { name: 'Turn on automatic start' }).press('Enter');
  await expect(account.getByRole('button', { name: 'Turn off automatic start' })).toBeFocused();
  expect(wanted).toEqual([{ on: false }, { on: false }, { on: true }]);
});
