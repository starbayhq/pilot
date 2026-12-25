import { existsSync, readdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { openDist, origin } from '../scripts/lib/browser.mjs';

test('all local links and section references resolve and chapters fit narrow screens', async ({ context, page }) => {
  test.setTimeout(90_000);
  await openDist(context);
  await context.addInitScript(() => localStorage.setItem('pilot.depth', 'deep'));
  const pages = readdirSync('dist', { recursive: true })
    .filter(file => file.endsWith('.html')).map(file => '/' + file.replace(/index\.html$/, ''));
  const ids = new Map();
  const links = [];
  const problems = new Set();
  page.on('pageerror', error => problems.add(page.url() + ': ' + error.message));
  for (const path of pages) {
    await page.goto(origin + path);
    await page.evaluate(() => document.fonts.ready);
    const { targets, local } = await page.evaluate(() => ({
      targets: [...document.querySelectorAll('[id]')].map(node => node.id),
      local: [...document.links].filter(a => a.origin === location.origin).map(a => a.pathname + a.hash)
    }));
    ids.set(path, new Set(targets));
    if (ids.get(path).size !== targets.length) problems.add(path + ' has duplicate IDs');
    for (const link of new Set(local)) links.push({ path, link });
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (overflow > 0) problems.add(`${path} overflows by ${overflow}px at ${width}px`);
    }
  }
  for (const { path, link } of links) {
    const [file, hash] = link.split('#');
    if (!ids.has(file) && !existsSync('dist' + file)) problems.add(path + ' links to missing ' + file);
    if (hash && !ids.get(file)?.has(decodeURIComponent(hash))) problems.add(path + ' links to missing ' + link);
  }
  expect([...problems]).toEqual([]);
});
