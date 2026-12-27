import { expect } from '@playwright/test';
import { openWorkspace, signIn } from './actions.ts';
import { test } from './harness.ts';

test('saves, changes and deletes a skill, and keeps its text when the session ends', async ({ page, harness, isMobile }) => {
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const instructions = settings.getByLabel('Instructions');
  const save = settings.getByRole('button', { name: 'Save skill' });
  async function openSkills() {
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await settings.getByRole('tab', { name: 'Skills' }).click();
  }

  await openSkills();
  await settings.getByRole('button', { name: 'New skill' }).click();
  await settings.getByLabel('Name').fill('Weekly review');
  await instructions.fill('Use this for my weekly review.\n\nList what I finished.');
  await page.context().clearCookies();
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
