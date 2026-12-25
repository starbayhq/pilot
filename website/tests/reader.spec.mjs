import { expect, test } from '@playwright/test';
import { openDist, origin } from '../scripts/lib/browser.mjs';

const cover = `${origin}/handbook/`;
const chapter = `${cover}routines/`;

test.beforeEach(async ({ context }) => openDist(context));

test('chapter navigation keeps the current chapter and reading state across layouts', async ({ page }) => {
  await page.goto(chapter);
  const active = page.getByRole('navigation', { name: 'Contents' }).locator('[aria-current="page"]');
  await expect(active).toBeInViewport();
  await expect(active).toHaveAccessibleName(/Routines$/);
  await page.locator('[data-reading-end]').scrollIntoViewIfNeeded();
  await expect(active).toHaveAccessibleName(/Routines Read/);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Contents', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Contents' });
  await expect(drawer.getByRole('link', { name: /Routines Read/ })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(active).toBeInViewport();

  await page.goto(cover);
  await expect(page.getByRole('link', { name: 'Continue with Routines' })).toHaveAttribute('href', chapter);
  await expect(page.locator('[data-chapter-link] .read')).toHaveCount(1);
  await expect(page.locator('[data-chapter-link="routines"] .read')).toHaveText('Read');
});

test('the deep dive switch remembers the reading depth across page loads', async ({ page }) => {
  await page.goto(`${cover}style-guide/`);
  const depth = page.getByRole('checkbox', { name: 'Open the deep dives' });
  const dive = page.locator('[data-deep-dive]').first();
  await expect(dive).not.toHaveAttribute('open');
  await depth.check();
  await expect(dive).toHaveAttribute('open');
  await page.reload();
  await expect(depth).toBeChecked();
  await expect(dive).toHaveAttribute('open');
  await depth.uncheck();
  await expect(dive).not.toHaveAttribute('open');
  await page.reload();
  await expect(depth).not.toBeChecked();
  await expect(dive).not.toHaveAttribute('open');
});

test('arrow keys follow chapter links and stay in the search field while it is open', async ({ page }) => {
  await page.goto(chapter);
  const next = await page.locator('[data-chapter-nav="next"]').evaluate(link => link.href);
  await page.keyboard.press('Control+k');
  const field = page.getByRole('searchbox');
  await expect(field).toBeFocused();
  await field.press('ArrowRight');
  await expect(page).toHaveURL(chapter);
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ArrowRight');
  await page.waitForURL(next);
  await page.keyboard.press('ArrowLeft');
  await expect(page).toHaveURL(chapter);
});
