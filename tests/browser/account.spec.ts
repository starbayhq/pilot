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
  await expect(account).toContainText('Open this link in another browser on this computer.');
  await expect(account.getByRole('img', { name: 'QR code of the link' })).toHaveCount(0);
  await account.getByRole('button', { name: 'Copy link' }).click();
  await expect(account.getByRole('status').filter({ hasText: 'Link copied.' })).toBeVisible();
  const link = await page.locator('body').getAttribute('data-copied');
  await using other = await browser.newContext();
  const device = await other.newPage();
  await device.goto(link!);
  await expect(device.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();

  await page.route('**/api/v1/session/link', route => route.fulfill({ json: { url: link!.replace(/^http:\/\/[^/]+/, 'https://pilot.example.test'), reachable: true, others: 1 } }));
  await account.getByRole('button', { name: 'New link' }).click();
  await expect(account.getByRole('img', { name: 'QR code of the link' })).toBeVisible();
  await expect(account).toContainText('It signs in to pilot.example.test once');
  // A Pilot with an address of its own needs nothing else.
  await expect(account.getByRole('button', { name: 'Turn on phone access' })).toHaveCount(0);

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

test('turns on phone access and shows the code for the phone', async ({ page, harness }, testInfo) => {
  await openWorkspace(page, harness);
  const here = new URL(page.url()).origin, there = 'https://laptop.tail1234.ts.net:1969';
  let phone = false, problem: string | undefined = 'Tailscale needs your permission first. Open https://login.tailscale.com/f/serve?node=abc and try again.';
  await page.route('**/api/v1/session/link', route => route.fulfill({ json: { url: (phone ? there : here) + '/#sign-in=code', reachable: phone, others: 0, phone } }));
  await page.route('**/api/v1/phone-access', async route => {
    if (problem) return route.fulfill({ status: 409, json: { error: problem } });
    phone = route.request().postDataJSON().on;
    await route.fulfill({ json: { on: phone } });
  });
  const account = await openSettings(page), code = account.getByRole('img', { name: 'QR code of the link' });
  const turnOn = account.getByRole('button', { name: 'Turn on phone access' });
  await account.getByRole('button', { name: 'Sign in another device' }).click();
  await expect(account.getByRole('link', { name: 'Tailscale', exact: true })).toHaveAttribute('href', 'https://tailscale.com/download');
  await expect(code).toHaveCount(0);
  await turnOn.click();
  await expect(account.getByRole('alert').getByRole('link')).toHaveAttribute('href', 'https://login.tailscale.com/f/serve?node=abc');
  problem = 'On Pilot’s computer, run `sudo tailscale set --operator=me` in a terminal and try again.';
  await turnOn.click();
  await expect(account.getByRole('alert').locator('code')).toHaveText('sudo tailscale set --operator=me');
  await expect(account.getByRole('alert')).toHaveText(problem.replaceAll('`', ''));
  await page.screenshot({ path: testInfo.outputPath('off.png') });

  problem = undefined;
  await turnOn.click();
  await expect(code).toBeVisible();
  await expect(account.getByRole('alert')).toHaveCount(0);
  await expect(account).toContainText('It signs in to laptop.tail1234.ts.net:1969 once, in the next ten minutes. The device needs Tailscale too');
  await page.screenshot({ path: testInfo.outputPath('on.png') });
  await account.getByRole('button', { name: 'Turn off phone access' }).click();
  await expect(turnOn).toBeVisible();
  await expect(code).toHaveCount(0);
});
