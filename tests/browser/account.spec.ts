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
  await expect(account.getByRole('button', { name: 'Sign in another device' })).toBeVisible();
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

test('signs in another browser with a link from Settings, and shows a code for a phone that can reach Pilot', async ({ page, harness, browser }) => {
  await openWorkspace(page, harness);
  const account = await openSettings(page);
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } }); });
  await account.getByRole('button', { name: 'Sign in another device' }).click();
  await expect(account).toContainText('Other devices cannot reach this Pilot yet.');
  await expect(account.getByRole('img', { name: 'QR code of the link' })).toHaveCount(0);
  await account.getByRole('button', { name: 'Copy link' }).click();
  await expect(account.getByRole('status').filter({ hasText: 'Link copied.' })).toBeVisible();
  const link = await page.locator('body').getAttribute('data-copied');
  await using other = await browser.newContext();
  const device = await other.newPage();
  await device.goto(link!);
  await expect(device.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();

  await page.route('**/api/v1/session/link', route => route.fulfill({ json: { url: link!.replace(/^http:\/\/[^/]+/, 'https://pilot.example.test'), others: 1 } }));
  await account.getByRole('button', { name: 'New link' }).click();
  await expect(account.getByRole('img', { name: 'QR code of the link' })).toBeVisible();
  await expect(account).toContainText('Scan this with the other device');

  // A lost device is signed out from here. The test server has a session too.
  const others = /^Sign out (?:the other browser|\d+ other browsers)$/;
  await account.getByRole('button', { name: others }).click();
  await expect(account.getByRole('status').filter({ hasText: 'Only this browser is signed in now.' })).toBeVisible();
  await expect(account.getByRole('button', { name: others })).toHaveCount(0);
  await device.reload();
  await expect(device.getByRole('heading', { name: 'Open your workspace' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
});
