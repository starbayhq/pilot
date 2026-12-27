import { expect, test } from '@playwright/test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace, send } from './actions.ts';

const token = '123456789:AAEabcdefghijklmnopqrstuvwxyz-_12345';

/** Telegram's side: a bot whose owner opens the link in `press`. */
function fakeTelegram() {
  const original = globalThis.fetch;
  let updates: object[] = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.telegram.org/')) return original(url, init);
    if (!String(url).includes(token)) return Response.json({ ok: false }, { status: 401 });
    if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'my_pilot_bot' } });
    if (!String(url).endsWith('/getUpdates')) return Response.json({ ok: true });
    await new Promise(resolve => setTimeout(resolve, 50));
    init!.signal!.throwIfAborted();
    const result = updates;
    updates = [];
    return Response.json({ ok: true, result });
  };
  return {
    press(link: string) {
      const from = { id: 321, is_bot: false, username: 'owner' };
      updates.push({ update_id: 1, message: { message_id: 1, from, chat: { id: 321, type: 'private' }, text: '/start ' + new URL(link).searchParams.get('start') } });
    },
    restore() { globalThis.fetch = original; }
  };
}

test('offers Telegram once during a long reply, and connects it from Settings', async ({ page, isMobile }) => {
  const telegram = fakeTelegram();
  const release = Promise.withResolvers<void>();
  try {
    await withBrowserHost({ mockResponse: async () => { await release.promise; return fauxAssistantMessage('Done.'); } }, async host => {
      await page.clock.install();
      await openWorkspace(page, host);
      await send(page, 'Write the report.');
      await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeVisible();
      const setUp = page.getByRole('button', { name: 'Set up Telegram', exact: true });
      await expect(setUp).toBeHidden();
      await page.clock.fastForward(20_000);
      if (isMobile) expect.soft((await setUp.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await setUp.click();
      const dialog = page.getByRole('dialog', { name: 'Telegram', exact: true });
      await dialog.getByLabel('Bot token').fill('not a token');
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(dialog.getByRole('alert')).toContainText('not a bot token');
      await expect(dialog.getByLabel('Bot token')).toHaveAccessibleDescription(/not a bot token/);
      const close = dialog.getByRole('button', { name: 'Close Telegram dialog' });
      await close.click();
      await page.getByRole('button', { name: 'No, thanks' }).click();
      await page.reload();
      await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeVisible();
      await page.clock.fastForward(20_000);
      await expect(setUp).toBeHidden();
      release.resolve();

      const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
      const setup = settings.getByRole('button', { name: 'Set up Telegram' });
      async function openSetup() {
        if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await setup.click();
      }
      await openSetup();
      await dialog.getByLabel('Bot token').fill('Use this token to access the HTTP API:\n' + token);
      await dialog.getByRole('button', { name: 'Continue' }).click();
      const open = dialog.getByRole('link', { name: 'Open @my_pilot_bot' });
      const first = (await open.getAttribute('href'))!;
      if (isMobile) expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await page.reload();
      await openSetup();
      await expect(dialog.getByLabel('Bot token')).toBeVisible();
      await page.route('**/telegram/attempts/*', route => route.abort());
      await close.click();
      await expect(dialog.getByRole('alert')).toContainText('Close again');
      await close.click();
      await setup.click();
      await dialog.getByLabel('Bot token').fill(token);
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(open).toBeVisible();
      await page.waitForResponse('**/api/v1/telegram');
      await expect(open).not.toHaveAttribute('href', first);
      telegram.press((await open.getAttribute('href'))!);
      await expect(dialog.getByRole('status')).toContainText('Connected to @owner');
      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(settings).toContainText('Connected to @owner');
      await settings.getByRole('button', { name: 'Manage Telegram' }).click();
      await dialog.getByRole('button', { name: 'Disconnect' }).click();
      await expect(dialog.getByLabel('Bot token')).toBeVisible();
    });
  } finally {
    release.resolve();
    telegram.restore();
  }
});
