import { expect, test } from '@playwright/test';
import { openDist, origin } from '../scripts/lib/browser.mjs';

test('search opens a chapter under the handbook base path', async ({ context, page }) => {
  await openDist(context);
  const chapter = new URL('/handbook/routines/', origin);
  await page.goto(`${origin}/handbook/`);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Search the handbook' });
  const field = dialog.getByRole('searchbox');
  await expect(field).toBeFocused();
  await field.fill('routines');
  const result = dialog.getByRole('link', { name: 'Routines', exact: true });
  await expect(result).toHaveAttribute('href', chapter.pathname);
  await result.click();

  await expect(page).toHaveURL(chapter.href);
  await expect(page.getByRole('heading', { level: 1, name: /Routines$/ })).toBeVisible();
  await page.waitForLoadState('domcontentloaded'); // The shortcut comes with a deferred script.
  await page.keyboard.press('/');
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});
