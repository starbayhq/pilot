import { expect, test } from '@playwright/test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace } from './actions.ts';

const token = '123456789:AAEabcdefghijklmnopqrstuvwxyz-_12345';

/** Telegram's side: a bot whose owner opens the link in `press`. */
function fakeTelegram() {
  const original = globalThis.fetch;
  let updates: object[] = [];
  const replies: string[] = [], posts: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.telegram.org/')) return original(url, init);
    if (!String(url).includes(token)) return Response.json({ ok: false }, { status: 401 });
    if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'my_pilot_bot' } });
    if (String(url).endsWith('/sendRichMessage')) replies.push(JSON.parse(String(init!.body)).rich_message.html);
    if (String(url).endsWith('/sendMessage')) posts.push(JSON.parse(String(init!.body)).chat_id);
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
    replies, posts,
    ask() {
      const from = { id: 321, is_bot: false };
      updates.push({ update_id: 2, message: { message_id: 2, from, chat: { id: 321, type: 'private' }, text: 'Show me the report.' } });
    },
    restore() { globalThis.fetch = original; }
  };
}

test('connects Telegram in Settings, and links from an answer there to its place in the chat', async ({ page }) => {
  const telegram = fakeTelegram();
  try {
    await withBrowserHost({ withAddons: true, mockResponse: () => fauxAssistantMessage('Partial report', { stopReason: 'length' }) }, async host => {
      await openWorkspace(page, host);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
      await settings.getByRole('button', { name: 'Open add-ons' }).click();
      await settings.getByRole('checkbox', { name: 'Telegram' }).check();
      const input = settings.getByLabel('Paste the token'), open = settings.getByRole('link', { name: 'Open @my_pilot_bot' });
      await input.fill('not a token');
      await settings.getByRole('button', { name: 'Continue' }).click();
      await expect(input).toHaveAccessibleDescription(/not a bot token/);
      await input.fill('Use this token to access the HTTP API:\n' + token);
      await settings.getByRole('button', { name: 'Continue' }).click();
      await expect(open).toBeFocused();
      const first = (await open.getAttribute('href'))!;
      // Whoever leaves this page ends the link.
      await settings.getByRole('button', { name: 'Close settings' }).click();
      telegram.press(first);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await settings.getByRole('tab', { name: 'Add-ons' }).click();
      await input.fill(token);
      await settings.getByRole('button', { name: 'Continue' }).click();
      telegram.press((await open.getAttribute('href'))!);
      await expect(settings.getByRole('status').filter({ hasText: 'Connected to @owner' })).toBeVisible();
      await settings.getByLabel('Channel for the results of routines').fill('@my_channel');
      await settings.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(() => telegram.posts).toContain('@my_channel');

      telegram.ask();
      await expect.poll(() => telegram.replies[0]).toContain('Details in Pilot');
      const url = /href="([^"]+)"/.exec(telegram.replies[0])![1];
      expect(url).toMatch(/\/chats\/\d+#end-\d+$/);
      const tab = await page.context().newPage();
      await tab.goto(url);
      await expect(tab.getByRole('article').filter({ hasText: 'Partial report' })).toBeFocused();
      await tab.close();
      await settings.getByRole('button', { name: 'Disconnect' }).click();
      await expect(input).toBeVisible();
    });
  } finally { telegram.restore(); }
});
