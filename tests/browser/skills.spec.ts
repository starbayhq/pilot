import { expect } from '@playwright/test';
import { openWorkspace, signIn } from './actions.ts';
import { test } from './harness.ts';

test('saves, changes and deletes a skill, and keeps its text when the session ends', async ({ page, harness, isMobile }) => {
  const chunks: string[] = [];
  page.on('request', request => { if (request.resourceType() === 'script' && request.url().includes('/assets/Skills-')) chunks.push(request.url()); });
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const instructions = settings.getByLabel('Instructions');
  const save = settings.getByRole('button', { name: 'Save skill' });
  async function openSkills(first = false) {
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(settings).toBeVisible();
    if (first) expect(chunks).toHaveLength(0);
    await settings.getByRole('tab', { name: 'Skills' }).click();
  }

  await openSkills(true);
  await settings.getByRole('button', { name: 'New skill' }).click();
  expect(chunks).toHaveLength(1);
  await settings.getByLabel('Name').fill('Weekly review');
  await instructions.fill('Use this for my weekly review.\n\nList what I finished.');
  // Only the save finds the session gone. Without the cookie, a poll could lock the page before the click.
  await page.route('**/extensions/pilot.skills/', route => route.fulfill({ status: 401, json: { error: 'Sign in to Pilot.' } }), { times: 1 });
  await save.click();
  await signIn(page, harness.token);
  await openSkills();
  await expect(instructions).toHaveValue('Use this for my weekly review.\n\nList what I finished.');
  await save.click();
  await expect(settings.getByRole('status')).toContainText('Skill saved.');
  await expect(settings.getByRole('listitem')).toContainText('Use this for my weekly review.');

  await settings.getByRole('button', { name: 'Edit Weekly review' }).click();
  await expect(settings.getByLabel('Name')).toBeDisabled();
  await instructions.fill('Use this on Fridays.');
  await page.reload();
  await openSkills();
  await save.click();
  await expect(settings.getByRole('listitem')).toContainText('Use this on Fridays.');

  await settings.getByRole('button', { name: 'Edit Weekly review' }).click();
  page.once('dialog', dialog => dialog.accept());
  await settings.getByRole('button', { name: 'Delete' }).click();
  await expect(settings.getByRole('status')).toHaveText('Skill deleted.');
  await expect(settings.getByRole('listitem')).toHaveCount(0);
});

test.describe('when skills are disabled', () => {
  test.use({ extensions: 'disabled = ["pilot.skills"]' });

  test('leaves Skills out of Settings and tab navigation', async ({ page, harness, isMobile }) => {
    await openWorkspace(page, harness);
    await expect(page.getByRole('button', { name: 'Show sidebar', exact: true })).toBeVisible();
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(settings.getByRole('tab')).toHaveText(['Account', 'Providers', 'Workspace', 'MCP', 'Extensions']);
    await settings.getByRole('tab', { name: 'Extensions' }).press(isMobile ? 'ArrowLeft' : 'ArrowUp');
    await expect(settings.getByRole('tab', { name: 'MCP', exact: true })).toBeFocused();
  });
});
