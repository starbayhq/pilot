import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { openDist, origin } from '../scripts/lib/browser.mjs';
import { parts } from '../src/data/handbook.ts';

test.beforeEach(async ({ context }) => openDist(context));

async function launchRocket(page, trigger) {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(origin);
  const ship = page.locator('.bay-ship');
  const scene = page.locator('.hero .scene');
  const launch = page.getByRole('button', { name: 'Launch rocket', exact: true });
  await expect(launch).toBeVisible();
  await expect(launch).toHaveJSProperty('tagName', 'BUTTON');
  await expect(launch).toBeEmpty();
  await ship.scrollIntoViewIfNeeded();
  const box = await ship.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  expect(await scene.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
  await trigger(launch, x, y);
  await expect.poll(() => ship.evaluate(el => el.getAnimations().length)).toBeGreaterThan(0);
  const frames = await ship.evaluate(element => {
    const [animation] = element.getAnimations();
    animation.pause();
    const { endTime, iterations } = animation.effect.getComputedTiming();
    const positions = [0, 0.55, 1].map(fraction => {
      animation.currentTime = endTime * fraction;
      return element.getBoundingClientRect().top;
    });
    animation.finish();
    return { positions, iterations };
  });
  expect(frames.iterations).toBe(1);
  const [start, middle, end] = frames.positions;
  expect(start).toBeCloseTo(box.y, 1);
  expect(start).toBeGreaterThan(middle);
  expect(middle).toBeGreaterThan(end);
  await scene.evaluate(el => el.getAnimations({ subtree: true }).forEach(animation => animation.finish()));
  expect((await ship.boundingBox()).y).toBeCloseTo(end, 1);
  return { ship, scene, launch, x, y, end };
}

test('hovering the rocket launches it once and reduced motion shows the same final frame', async ({ page }) => {
  const { ship, scene, launch, x, y, end } = await launchRocket(page, (_, x, y) => page.mouse.move(x, y));
  await page.mouse.move(0, 0);
  expect((await ship.boundingBox()).y).toBeCloseTo(end, 1);
  await page.mouse.move(x, y);
  await page.mouse.click(x, y);
  const raised = await ship.boundingBox();
  expect(raised.y).toBeCloseTo(end, 1);
  await page.mouse.click(x, raised.y + raised.height / 2);
  expect(await ship.evaluate(el => el.getAnimations().some(a => a.playState === 'running'))).toBe(false);
  expect((await ship.boundingBox()).y).toBeCloseTo(end, 1);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await expect(launch).toBeHidden();
  expect(await scene.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
  expect((await ship.boundingBox()).y).toBeCloseTo(end, 1);
});

test('Enter on the launch button lifts the rocket', async ({ page }) => {
  await launchRocket(page, launch => launch.press('Enter'));
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('tapping the rocket launches it', async ({ page }) => {
    await launchRocket(page, (_, x, y) => page.touchscreen.tap(x, y));
  });
});

test('the theme switch remembers an override and follows the device again when switched back', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(origin);
  const dark = page.getByRole('button', { name: 'Switch to the dark theme' });
  const light = page.getByRole('button', { name: 'Switch to the light theme' });
  await expect(dark.locator('.for-light svg')).toBeVisible();
  await dark.press('Enter');
  await page.goto(origin + '/handbook/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(light.locator('.for-dark svg')).toBeVisible();
  await light.click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await expect(dark).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(light.locator('.for-dark svg')).toBeVisible();
});

test('the product preview follows the theme until a palette is chosen', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin);
  const preview = page.locator('[data-palettes]');
  const radio = name => preview.getByRole('radio', { name });
  await expect(preview.getByRole('radio')).toHaveCount(11);
  await expect(radio('Starship Dawn')).toBeChecked();
  await page.getByRole('button', { name: 'Switch to the light theme' }).click();
  await expect(radio('Starship Day')).toBeChecked();
  await radio('Nord').check();
  const selected = preview.locator('[data-chosen] img');
  await expect(selected).toBeVisible();
  await expect.poll(() => selected.evaluate(img => img.naturalWidth > img.naturalHeight)).toBe(true);
  await page.getByRole('button', { name: 'Switch to the dark theme' }).click();
  await expect(radio('Nord')).toBeChecked();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => selected.evaluate(img => img.naturalWidth < img.naturalHeight)).toBe(true);
  await radio('Nord').press('ArrowRight');
  await expect(radio('Solitude')).toBeChecked();
  await expect(selected).toHaveAttribute('src', await radio('Solitude').getAttribute('data-src'));
});

test('Try Pilot copies the install commands and the illustrated contents link to every part', async ({ context, page }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.goto(origin);
  await page.getByRole('link', { name: 'Try Pilot' }).click();
  await expect(page.locator('#start')).toBeInViewport();
  await page.locator('.commands button').click();
  await expect(page.locator('.commands button')).toHaveText('Copied');
  const commands = await page.evaluate(() => navigator.clipboard.readText());
  // The same commands as “Try it” in Pilot’s README.
  const readme = readFileSync('../README.md', 'utf8');
  expect(commands).toBe(readme.split('## Try it\n')[1].split('```sh\n')[1].split('\n```')[0]);
  for (const part of parts) {
    const link = page.locator('.plates').getByRole('link', { name: part.title, exact: true });
    await expect(link).toHaveAttribute('href', '/handbook/#' + part.id);
    await expect(link.locator('svg')).toBeVisible();
  }
  await page.locator('.plates a').first().click();
  await expect(page.locator('#start')).toBeInViewport();
});
