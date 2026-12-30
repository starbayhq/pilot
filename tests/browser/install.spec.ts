import { expect, test, type Route } from '@playwright/test';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace } from './actions.ts';

test('offers a retry when a required asset fails during launch', async ({ page }) => {
  await withBrowserHost({}, async ({ url }) => {
    for (const asset of ['*', 'index-*.css']) {
      const path = '**/assets/' + asset;
      await page.route(path, route => route.abort());
      await page.goto(url + 'chats/new');
      await page.unroute(path);
      await page.evaluate(() => document.getAnimations().forEach(animation => animation.finish()));
      await page.getByRole('link', { name: 'Try again' }).click();
      await expect(page.getByLabel('Access token')).toBeVisible();
    }
  });
});

test('allows one launch retry at a time and lets a slow conversation list finish', async ({ page }) => {
  await withBrowserHost({}, async host => {
    const index = host.url + 'api/v1/conversations';
    await page.route(index, route => route.abort(), { times: 1 });
    await openWorkspace(page, host);
    const retry = page.getByRole('button', { name: 'Retry connection' });
    await expect(retry).toBeVisible();
    const pending = Promise.withResolvers<Route>();
    await page.route(index, route => pending.resolve(route), { times: 1 });
    await retry.click();
    const slow = await pending.promise;
    await expect(retry).toBeHidden();
    const again = page.getByRole('button', { name: 'Try again' });
    await expect(again).toBeHidden();
    await page.evaluate(() => document.getAnimations().forEach(animation => animation.finish()));
    await expect(again).toBeVisible();
    await slow.continue();
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEditable();
  });
});

test('keeps a missing dialog warning on screen without losing the draft', async ({ page, isMobile }) => {
  await withBrowserHost({}, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('Check the timetable');
    await page.route('**/assets/Settings-*.js', route => route.fulfill({ status: 404 }));
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('alert')).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(message).toHaveValue('Check the timetable');
  });
});

test('discovers the installable workspace from a chat link and retries an offline launch', async ({ page, context }) => {
  await withBrowserHost({}, async ({ url }) => {
    // A workspace may sit behind a cookie-authenticated access gateway.
    await context.addCookies([{ name: 'gateway', value: 'signed-in', url, httpOnly: true }]);
    await page.route(url + 'manifest.webmanifest', async route => {
      if (await route.request().headerValue('cookie') === 'gateway=signed-in') return route.continue();
      await route.fulfill({ status: 401, body: 'Sign in to the gateway.' });
    });
    await page.goto(url + 'chats/new');
    const session = await context.newCDPSession(page);
    const { manifest, errors } = await session.send('Page.getAppManifest');
    expect(errors).toEqual([]);
    expect(manifest).toMatchObject({ name: 'Starbay Pilot', shortName: 'Pilot', display: 'kStandalone', id: url, scope: url, startUrl: url });

    const sizes = await page.evaluate(async icons => Promise.all(icons.map(async icon => {
      const image = new Image();
      image.src = icon.url;
      await image.decode();
      return `${image.naturalWidth}x${image.naturalHeight}`;
    })), manifest.icons ?? []);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(sizes).toEqual(manifest.icons?.map(icon => icon.sizes));

    expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(url);
    await context.setOffline(true);
    const launch = await page.goto(url);
    expect(launch?.status()).toBe(503);
    await expect(page.getByRole('heading', { name: "Can't reach Pilot" })).toBeVisible();
    await context.setOffline(false);
    await page.getByRole('link', { name: 'Try again' }).click();
    await expect(page.getByLabel('Access token')).toBeVisible();
  });
});
