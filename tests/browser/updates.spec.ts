import { expect, type Page } from '@playwright/test';
import { openWorkspace } from './actions.ts';
import { test } from './harness.ts';

const found = { version: '1.10.0', newer: true, installable: true, restarts: true };

/** Opens Settings in a Pilot 1.9.1 whose search for updates ends like this. */
async function about(page: Page, newest: object) {
  const pilot = { version: '1.9.1', checks: 0, updates: [] as unknown[] };
  await page.route('**/api/v1/agent', route => route.fulfill({ json: { model: 'faux/faux-1', build: { version: pilot.version } } }));
  await page.route('**/api/v1/updates', async route => {
    if (route.request().method() === 'GET') { pilot.checks++; return route.fulfill({ json: newest }); }
    pilot.updates.push(route.request().postDataJSON());
    await route.fulfill({ json: { restarting: true } });
  });
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('/settings');
  await page.keyboard.press('Enter');
  const region = page.getByRole('region', { name: 'About' });
  await expect(region.getByText('Pilot v1.9.1')).toBeVisible();
  // Pilot asks GitHub only when its owner does.
  expect(pilot.checks).toBe(0);
  await region.getByRole('button', { name: 'Check for updates' }).press('Enter');
  return { region, pilot };
}

test('updates from Settings, waits for the restart and loads the new page', async ({ page, harness }) => {
  await page.clock.install();
  await openWorkspace(page, harness);
  const { region, pilot } = await about(page, found);
  await expect(region.getByRole('status')).toContainText('Pilot 1.10.0 is available.');
  await expect(region.getByRole('link', { name: 'What’s new' })).toHaveAttribute('href', 'https://github.com/starbayhq/pilot/releases/tag/v1.10.0');
  let away = 0;
  await page.route('**/api/v1/agent', route => {
    // It answers once with the earlier version while it stops, and then not at all for a moment.
    if (!pilot.updates.length || away > 2) return route.fallback();
    if (away++ === 2) pilot.version = '1.10.0';
    return away === 1 ? route.fallback() : route.abort();
  });
  const reloaded = page.waitForEvent('load');
  await region.getByRole('button', { name: 'Update' }).click();
  await expect(region.getByRole('button', { name: 'Restarting…' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Close settings' })).toBeDisabled();
  // The page asks once a second. Skip those waits until Pilot is back.
  await expect.poll(async () => { await page.clock.fastForward(1000); return away; }).toBe(3);
  await reloaded;
  expect(pilot.updates).toEqual([{ version: '1.10.0' }]);
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('/settings');
  await page.keyboard.press('Enter');
  await expect(region.getByText('Pilot v1.10.0')).toBeVisible();
});

test('says what to do when Pilot does not restart by itself, was built from its source, or is current', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  let { region, pilot } = await about(page, { ...found, restarts: false });
  // Until the check is done, its own button also matches “Update”.
  await expect(region.getByRole('status')).toContainText('Pilot 1.10.0 is available.');
  await page.route('**/api/v1/updates', route => route.fulfill({ status: 502, json: { error: 'The download is damaged.' } }), { times: 1 });
  await region.getByRole('button', { name: 'Update' }).click();
  await expect(region.getByRole('alert')).toHaveText('The download is damaged.');
  await region.getByRole('button', { name: 'Update' }).click();
  await expect(region.getByRole('status')).toHaveText('Pilot 1.10.0 is ready. Stop Pilot in its terminal and start it again to use it.');
  await expect(region.getByRole('alert')).toHaveCount(0);
  await expect(region.getByRole('button')).toHaveCount(0);
  expect(pilot.updates).toHaveLength(1);

  await page.reload();
  ({ region } = await about(page, { ...found, installable: false, restarts: false }));
  await expect(region.getByRole('status')).toContainText('run git pull and node scripts/first-start.mjs in its folder.');
  await expect(region.getByRole('button')).toHaveCount(0);

  await page.reload();
  ({ region } = await about(page, { version: '1.9.1', newer: false, installable: true, restarts: true }));
  await expect(region.getByRole('status')).toHaveText('You have the newest version.');
  await expect(region.getByRole('button', { name: 'Check for updates' })).toBeFocused();
});
