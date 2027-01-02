import { expect, test, type Page, type Route } from '@playwright/test';
import type { Context } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { lastMessage } from '../faux.ts';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineExtension } from '@earendil-works/pi-durable';
import type { ConversationActivity, Routine } from '@starbayhq/pilot-core/contracts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { authenticate, openWorkspace, send } from './actions.ts';

type Host = Parameters<Parameters<typeof withBrowserHost>[1]>[0];
const asked = (ctx: Context) => contentText(ctx.messages.findLast(message => message.role === 'user')!.content);
const long = 'Line 1\n\n' + 'x\n\n'.repeat(78) + 'Line 80';

async function reply(ctx: Context) {
  const text = asked(ctx);
  if (text.endsWith('Ask')) {
    return fauxAssistantMessage(fauxToolCall('ask_user', { questions: [{ question: 'Which format?', options: [] }] }), { stopReason: 'toolUse' });
  }
  if (text.endsWith('Fail')) return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid_request_error' });
  // Pilot asks once for a shorter call.
  if (/(Cut|in several steps if needed\.)$/.test(text)) return fauxAssistantMessage(fauxToolCall('clock', {}), { stopReason: 'length' });
  return fauxAssistantMessage(text.endsWith('Long') ? long : 'All done.');
}

// What another device does, over the same API.
function device(page: Page, { url }: Host) {
  const headers = { Origin: new URL(url).origin };
  const activity = async (): Promise<ConversationActivity> => (await page.request.get(url + 'api/v1/conversations/activity')).json();
  return {
    activity,
    async start(title: string, text: string) {
      const created = await page.request.post(url + 'api/v1/conversations', { headers, data: { title } });
      const { id } = await created.json();
      await this.say(id, text);
      return id as string;
    },
    async say(id: string, text: string) {
      await expect(await page.request.post(url + 'api/v1/conversations/' + id + '/messages',
        { headers, data: { text, requestId: crypto.randomUUID(), allowQuestions: true } })).toBeOK();
      await expect.poll(async () => (await activity()).running.length).toBe(0);
    }
  };
}
async function setVisibility(page: Page, state: DocumentVisibilityState) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    Object.defineProperty(document, 'hidden', { configurable: true, value: value === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}
/** Ends setOffline(true). A computer without a network stays offline even then, so tell the page that the connection is back. */
async function reconnect(page: Page) {
  await page.context().setOffline(false);
  await page.evaluate(() => {
    if (navigator.onLine) return;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  });
}
/** Returning to the page asks for the activity at once. */
async function refresh(page: Page) {
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
}
/** Sign in and stay on a new chat, instead of the latest one. */
async function openDraft(page: Page, host: Host) {
  await authenticate(page.request, host);
  await page.goto(host.url + 'chats/new');
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
}
const openList = async (page: Page, isMobile: boolean) => {
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
};
const list = (page: Page) => page.getByRole('navigation', { name: 'Conversations' });
/** The list as text: its headings, and each chat with its mark. */
const outline = (page: Page) => list(page).locator('h2, .chat-row > a').evaluateAll(items => items.map(item =>
  item.tagName === 'H2' ? '# ' + item.textContent : [...item.querySelectorAll('.nav-title, .nav-mark')].map(part => part.textContent).join(': ')));

test('shows missing MCP tools until the server recovers, keeping a refusal in view', async ({ page, isMobile }) => {
  await withBrowserHost({}, async host => {
    const mcpIssues = [{ name: 'logbook', reason: 'down' }, { name: 'Docs', reason: 'denied' },
      { name: 'discourse', reason: 'failed', signIn: true }];
    await page.route('**/conversations/activity', route => route.fulfill({ json: { waiting: [], asking: [], running: [], unread: [], mcpIssues } }));
    await openWorkspace(page, host);
    const notices = page.locator('footer [aria-live=polite]');
    const retry = notices.getByText('Logbook is unavailable. Pilot keeps trying to reconnect.');
    const denied = notices.getByText('Docs refused access. Check its key.');
    await expect(retry).toBeVisible();
    await expect(notices.getByText('discourse needs you to sign in again.')).toBeVisible();
    await expect(denied).toBeVisible();
    mcpIssues.shift();
    await refresh(page);
    await expect(retry).toHaveCount(0);
    await expect(denied).toBeVisible();
    // This host has file servers but no pilot.mcp tab in Settings.
    await expect(notices.getByRole('button', { name: 'Open MCP servers' })).toHaveCount(0);
    await openList(page, isMobile);
    await page.getByRole('button', { name: 'Open quick switcher' }).click();
    await page.getByRole('combobox').fill('mcp');
    await expect(page.getByRole('option', { name: 'Add an MCP server' })).toHaveCount(0);
  });
});

test('checks for replies on reconnect after closing the chat list offline @mobile', async ({ page }) => {
  await withBrowserHost({ mockResponse: reply }, async host => {
    await openDraft(page, host);
    await expect(page).toHaveTitle(/^Starbay Pilot/);
    await page.context().setOffline(true);
    const failed = page.waitForEvent('requestfailed', r => r.url().endsWith('/conversations/activity'));
    await openList(page, true);
    await failed;
    await page.keyboard.press('Escape');
    await expect(list(page)).toBeHidden();
    await device(page, host).start('Report', 'Work');
    await reconnect(page);
    await expect(page).toHaveTitle(/^\(1\) /);
  });
});

test('gathers what happened while the owner was away, and clears it on every device once read', async ({ page, browser, isMobile }) => {
  const release = Promise.withResolvers<void>();
  const mockResponse = async (ctx: Context) => {
    if (asked(ctx).endsWith('Wait')) await release.promise;
    return reply(ctx);
  };
  await withBrowserHost({ mockResponse }, async host => { try {
    await openDraft(page, host);
    await expect(page).toHaveTitle(/^Starbay Pilot/);
    const other = device(page, host);
    // Nothing here saw these chats run.
    await page.route('**/conversations/activity', route => route.abort());
    await other.start('Quiet', 'Hello');
    const { unread: [quiet] } = await other.activity();
    await page.request.post(host.url + 'api/v1/conversations/read',
      { headers: { Origin: new URL(host.url).origin }, data: { chats: [{ id: quiet.id, messageId: quiet.messageId }] } });
    await other.start('Report', 'Work');
    await other.start('Broken', 'Fail');
    await other.start('Plan', 'Ask');
    await other.start('Notes', 'Work');
    await page.unroute('**/conversations/activity');
    await page.goto(host.url);
    const badge = page.getByRole('button', { name: 'Open navigation' });
    if (isMobile) await expect(badge).toHaveAccessibleDescription('3 chats need attention');
    await openList(page, isMobile);
    // The page opened the latest chat, whose reply is now on screen.
    const away = ['# Needs attention', 'Plan: Has a question', 'Broken: Failed', 'Report: New reply', '# Today', 'Notes', 'Quiet'];
    await expect.poll(() => outline(page)).toEqual(away);
    await expect(page).toHaveTitle('(3) Notes · Pilot');

    // The second device is a desktop, also when the first is a phone.
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, isMobile: false, hasTouch: false });
    const second = await context.newPage();
    await openWorkspace(second, host);
    await expect.poll(() => outline(second)).toEqual(away);

    await list(page).getByRole('link', { name: /^Report/ }).click();
    await expect(page.getByText('All done.', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('(2) Report · Pilot');
    await openList(page, isMobile);
    await expect.poll(() => outline(page)).toEqual(['# Needs attention', 'Plan: Has a question', 'Broken: Failed', '# Today', 'Notes', 'Report', 'Quiet']);
    await expect.poll(async () => { await refresh(second); return outline(second); }).toEqual(await outline(page));

    // A failure is read once it was on screen. A question stays until it has an answer.
    for (const name of [/^Broken/, /^Plan/, /^Quiet/]) {
      await list(second).getByRole('link', { name }).click();
      await expect(second.locator('.thread')).toBeVisible();
      await expect(second.getByRole('heading', { level: 1, name })).toBeVisible();
      await expect.poll(async () => (await other.activity()).unread.length).toBe(name.source === '^Broken' ? 1 : 0);
    }
    await expect.poll(async () => { await refresh(page); return outline(page); })
      .toEqual(['# Needs attention', 'Plan: Has a question', '# Today', 'Notes', 'Broken', 'Report', 'Quiet']);
    await context.close();

    // An answer ends the wait. A chat that is still working needs nobody.
    await expect(await page.request.post(`${host.url}api/v1/conversations/${quiet.id}/messages`, { headers: { Origin: new URL(host.url).origin },
      data: { text: 'Wait', requestId: crypto.randomUUID() } })).toBeOK();
    await list(page).getByRole('link', { name: /^Plan/ }).click();
    await expect(page).toHaveTitle('(1) Plan · Pilot');
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await send(page, 'Decide yourself');
    await expect(page.getByText('All done.', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('Plan · Pilot');
    await openList(page, isMobile);
    await expect.poll(async () => { await refresh(page); return outline(page); }).toEqual(['# Today', 'Notes', 'Plan', 'Broken', 'Report', 'Quiet']);
    await expect(list(page).getByRole('link', { name: /^Quiet/ })).toHaveAccessibleName('Quiet Running');
  } finally { release.resolve(); } });
});

test('shows a notification for what happens while the owner looks at something else', { tag: '@desktop' }, async ({ page }) => {
  await page.addInitScript(() => {
    const shown: Notification[] = [];
    class Fake { static permission = 'default'; onclick?: () => void;
      static async requestPermission() { return Fake.permission = 'granted'; }
      constructor(readonly title: string, readonly options: NotificationOptions) { shown.push(this as never); }
      close() { shown.splice(shown.indexOf(this as never), 1); } }
    Object.assign(window, { Notification: Fake, shown, away: false });
    document.hasFocus = () => !(window as never as { away: boolean }).away;
  });
  const shown = () => page.evaluate(() => (window as never as { shown: { title: string; options: NotificationOptions }[] }).shown.map(({ title, options }) => `${title}: ${options.body}`));
  const look = (away: boolean) => page.evaluate(away => { Object.assign(window, { away }); if (!away) window.dispatchEvent(new Event('focus')); }, away);
  await withBrowserHost({ mockResponse: reply }, async host => {
    await openDraft(page, host);
    const other = device(page, host), message = page.getByRole('textbox', { name: 'Message', exact: true });
    async function settings(button: string, then: string) {
      await message.fill('/settings');
      await message.press('Enter');
      await page.getByRole('button', { name: button }).click();
      await expect(page.getByRole('button', { name: then })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog.settings')).toHaveCount(0);
    }
    await settings('Turn on notifications', 'Turn off notifications');
    await other.start('Seen', 'Work');
    await refresh(page);
    await expect(page).toHaveTitle(/^\(1\)/);
    await look(true);
    await other.start('Report', 'Work');
    await other.start('Plan', 'Ask');
    await refresh(page);
    await expect.poll(async () => (await shown()).sort()).toEqual(['Plan: Has a question', 'Report: New reply']);
    await page.evaluate(() => (window as never as { shown: { title: string; onclick: () => void }[] }).shown.find(({ title }) => title === 'Report')!.onclick());
    await expect(page.getByRole('heading', { level: 1, name: 'Report' })).toBeVisible();
    await expect.poll(shown).toEqual([]);
    // The window is open, but behind another one.
    await send(page, 'More work');
    await expect.poll(shown).toEqual(['Report: New reply']);
    await look(false);
    await expect.poll(shown).toEqual([]);

    await settings('Turn off notifications', 'Turn on notifications');
    await look(true);
    await other.start('Later', 'Work');
    await refresh(page);
    await expect(page).toHaveTitle(/^\(3\)/);
    expect(await shown()).toEqual([]);
  });
});

test('keeps a reply unread until its end was on screen', async ({ page, isMobile }) => {
  await withBrowserHost({ mockResponse: reply }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Long');
    await expect(page.getByText('Line 80', { exact: true })).toBeInViewport();
    const other = device(page, host);
    const unread = async () => (await other.activity()).unread.length;
    await expect.poll(unread).toBe(0);
    const [{ id }] = await (await page.request.get(host.url + 'api/v1/conversations')).json();

    // The reader is further up, so the next reply is out of sight.
    const transcript = page.locator('[data-pilot-region="transcript"]');
    await transcript.evaluate(element => { element.scrollTop = 0; });
    await expect(page.getByRole('button', { name: 'Latest message' })).toBeVisible();
    await other.say(id, 'Work');
    await expect(page.getByText('All done.', { exact: true })).toBeAttached();
    expect(await unread()).toBe(1);
    // Close to the end the chat follows new messages again, but the last lines are still out of sight. On a phone the
    // button had a row of its own, and the chat moves to its end as it takes over that space.
    await transcript.evaluate(element => { element.scrollTop = element.scrollHeight - element.clientHeight - 60; });
    await expect(page.getByRole('button', { name: 'Latest message' })).toHaveCount(0);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    if (!isMobile) expect(await unread()).toBe(1);
    await transcript.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect.poll(unread).toBe(0);

    // The same goes for a tab in the background and for a panel over the chat.
    await setVisibility(page, 'hidden');
    await other.say(id, 'Work');
    expect(await unread()).toBe(1);
    await page.keyboard.press('Control+K');
    await expect(page.getByRole('dialog')).toBeVisible();
    // On the phone, the failed request reaches the page after the online event.
    const poll = Promise.withResolvers<Route>();
    if (isMobile) await page.route('**/conversations/activity', route => poll.resolve(route), { times: 1 });
    await page.context().setOffline(true);
    await setVisibility(page, 'visible');
    await expect(page.getByText('Reconnecting…')).toBeAttached();
    await reconnect(page);
    await expect(page.getByText('All done.', { exact: true })).toHaveCount(2);
    if (isMobile) await (await poll.promise).abort();
    await expect(page).toHaveTitle(/^\(1\) /);
    expect(await unread()).toBe(1);
    await page.keyboard.press('Escape');
    await expect.poll(unread).toBe(0);
    // Some dialogs, such as a file preview, belong to a part of the page and not to the app.
    await page.evaluate(() => { document.body.append(document.createElement('dialog')); document.body.querySelector<HTMLDialogElement>(':scope > dialog')!.showModal(); });
    await other.say(id, 'Work');
    await expect(page.getByText('All done.', { exact: true })).toHaveCount(3);
    await expect(page.getByText('All done.', { exact: true }).last()).toBeInViewport();
    await refresh(page);
    expect(await unread()).toBe(1);
    await page.evaluate(() => { document.body.querySelector<HTMLDialogElement>(':scope > dialog')!.close(); });
    await expect.poll(unread).toBe(0);
    // An open panel leaves the page usable, but on a phone it covers the end of the chat.
    await page.getByRole('button', { name: /^Context window/ }).click();
    await expect(page.getByRole('dialog', { name: 'Info' })).toBeVisible();
    await other.say(id, 'Work');
    await expect(page.getByText('All done.', { exact: true })).toHaveCount(4);
    await refresh(page);
    await expect.poll(unread).toBe(isMobile ? 1 : 0);
    await page.getByRole('button', { name: 'Close sidebar' }).click();
    await expect.poll(unread).toBe(0);
    await openList(page, isMobile);
    await expect.poll(() => outline(page)).toEqual(['# Today', 'Long']);
  });
});

test('marks everything as read at once, and lists it again if that fails', async ({ page, isMobile }) => {
  await withBrowserHost({ mockResponse: reply }, async host => {
    await openDraft(page, host);
    const other = device(page, host);
    await other.start('Report', 'Work');
    const broken = await other.start('Broken', 'Fail');
    await other.start('Plan', 'Ask');
    await openList(page, isMobile);
    await refresh(page);
    const button = list(page).getByRole('button', { name: 'Mark all read' });
    await page.route('**/conversations/read', route => route.abort());
    await button.click();
    await expect(page.getByText('Could not reach Pilot.')).toBeAttached();
    await expect(button).toBeVisible();
    await page.unroute('**/conversations/read');
    if (isMobile) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await button.press('Enter');
    await expect(list(page).getByRole('link', { name: /^Plan/ })).toBeFocused();
    await expect.poll(() => outline(page)).toEqual(['# Needs attention', 'Plan: Has a question', '# Today', 'Broken', 'Report']);
    await expect.poll(async () => (await other.activity()).unread.length).toBe(0);
    // Coming back also shows what another device has renamed or added, next to a new result.
    const chats = host.url + 'api/v1/conversations', headers = { Origin: new URL(host.url).origin };
    await expect(await page.request.patch(chats + '/' + broken, { headers, data: { title: 'Mended' } })).toBeOK();
    await expect(await page.request.post(chats, { headers, data: { title: 'Ideas' } })).toBeOK();
    await other.start('Later', 'Work');
    await refresh(page);
    await expect.poll(() => outline(page)).toEqual(['# Needs attention', 'Plan: Has a question', 'Later: New reply', '# Today', 'Ideas', 'Mended', 'Report']);
    // So does an open search.
    await page.getByRole('searchbox', { name: 'Search chats' }).fill('mended');
    await expect.poll(() => outline(page)).toEqual(['# Search results', 'Mended']);
    await expect(await page.request.patch(chats + '/' + broken, { headers, data: { archived: true } })).toBeOK();
    await refresh(page);
    await expect.poll(() => outline(page)).toEqual([]);
  });
});

test('runs a routine now from its list', async ({ page, isMobile }) => {
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async ctx => {
    await release.promise;
    return lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Two trains are late.')
      : fauxAssistantMessage(fauxToolCall('unavailable', {}), { stopReason: 'toolUse' });
  } }, async host => {
    try {
      await authenticate(page.request, host);
      const headers = { Origin: new URL(host.url).origin };
      const { id } = await (await page.request.post(host.url + 'api/v1/conversations', { headers, data: { title: 'Trains' } })).json();
      await expect(await page.request.post(`${host.url}api/v1/conversations/${id}/routines`, { headers, data: {
        name: 'Morning', prompt: 'Check the trains.', schedule: { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } } })).toBeOK();
      await page.goto(host.url + 'chats/' + id);
      await openList(page, isMobile);
      await page.getByRole('button', { name: 'All routines', exact: true }).click();
      await page.getByRole('button', { name: 'Manage routines in Trains' }).click();
      const dialog = page.getByRole('dialog', { name: 'Routines', exact: true });
      const run = dialog.getByRole('button', { name: 'Run now' });
      await run.press('Enter');
      await expect(dialog).toContainText(/Last run .* running/);
      await expect(run).toBeDisabled();
      await expect(dialog.getByRole('button', { name: 'Edit' })).toBeFocused();
      await dialog.getByRole('button', { name: 'Close routines' }).click();
      await page.getByRole('button', { name: 'Show sidebar' }).click();
      await page.getByRole('tab', { name: 'Info' }).click();
      const info = page.getByRole('tabpanel', { name: 'Info' });
      await expect(info).toContainText(/Next run .*7:00 AM UTC/);
      await expect(info).toContainText(/Last run .* running/);
      release.resolve();
      await expect(info).toContainText(/Last run .* completed with a tool error/);
      await info.getByRole('button', { name: 'Manage' }).click();
      await expect(dialog.getByRole('button', { name: 'Edit' })).toBeFocused();
      await expect(dialog).toContainText(/Last run .* completed with a tool error/);
      await expect(run).toBeEnabled();
      await dialog.getByRole('button', { name: 'Close routines' }).click();
      await info.getByRole('button', { name: 'View in chat' }).click();
      await expect(page.locator('article').filter({ hasText: 'Two trains are late.' })).toBeFocused();
    } finally { release.resolve(); }
  });
});

/** Options for a host whose only workspace is an SSH machine that can go offline. */
function sshMachine() {
  const machine = { online: true };
  const tools = defineExtension({ name: 'test.workspace', tools: [] });
  const options: Parameters<typeof withBrowserHost>[0] = { mockResponse: reply, extensions: [tools], workspaceApproval: { scope: 'machine', extensions: [tools.name], locations: {
    settings: () => ({ revision: 1, enabled: ['ssh'], defaultLocation: 'ssh', defaultYolo: false, locations: [{ id: 'ssh' }] }),
    binding: id => id === 'ssh' && machine.online ? { scope: 'machine' } : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); }
  } } };
  return { machine, options };
}
/** Adds a one-off that is due soon. One that reaches Pilot after its time is refused, and then gets a new time. */
async function addOneOff(page: Page, { url }: Host, chat: string, name: string, prompt: string) {
  await expect.poll(async () => (await page.request.post(`${url}api/v1/conversations/${chat}/routines`, { headers: { Origin: new URL(url).origin }, data: {
    name, prompt, schedule: { kind: 'once', timezone: 'UTC', localTime: new Date(Date.now() + 700).toISOString().slice(0, -1) } } })).status()).toBe(201);
}

test('lists a routine that could not start, and says why in its chat', async ({ page, isMobile }) => {
  const { machine, options } = sshMachine();
  let failNextRead = false;
  await withBrowserHost({ ...options, mockResponse: ctx => {
    if (!failNextRead) return reply(ctx);
    failNextRead = false;
    return fauxAssistantMessage(fauxToolCall('unavailable', {}), { stopReason: 'toolUse' });
  } }, async host => {
    await authenticate(page.request, host);
    const headers = { Origin: new URL(host.url).origin };
    const create = async (title: string) => (await (await page.request.post(host.url + 'api/v1/conversations',
      { headers, data: { title, location: 'ssh' } })).json()).id as string;
    const trains = await create('Trains');
    const other = await create('Other');
    machine.online = false;
    await page.goto(host.url + 'chats/' + other);
    await expect(page.getByRole('heading', { level: 1, name: 'Other' })).toBeVisible();
    await addOneOff(page, host, trains, 'Morning', 'Check the trains.');
    await openList(page, isMobile);
    await expect.poll(async () => { await refresh(page); return outline(page); }).toEqual(['# Needs attention', 'Trains: Failed', '# Today', 'Other']);
    // Below it come a reply that was cut off and a long one, which fills the page. The list then leads to what is above.
    const { activity } = device(page, host);
    machine.online = true;
    await addOneOff(page, host, trains, 'Noon', 'Cut');
    await addOneOff(page, host, trains, 'Evening', 'Long');
    await expect.poll(async () => (await (await page.request.get(`${host.url}api/v1/conversations/${trains}`)).json()).messages.at(-1).text).toContain('Line 80');
    await page.goto(host.url + 'chats/' + trains);
    await expect(page.getByText('Line 80')).toBeInViewport();
    await expect.poll(async () => (await activity()).unread.map(row => row.failures?.at(-1) === row.messageId)).toEqual([true]);
    await openList(page, isMobile);
    await expect.poll(async () => { await refresh(page); return outline(page); }).toEqual(['# Needs attention', 'Trains: Failed', '# Today', 'Other']);
    await list(page).getByRole('link', { name: /^Trains/ }).click();
    const line = page.locator('.transcript article').filter({ hasText: 'Routine “Morning” could not start. The original routine workspace is unavailable.' });
    await expect(line).toBeInViewport();
    await expect(line.locator('time')).toHaveText(/\d/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await expect.poll(async () => (await activity()).unread).toEqual([]);
    await openList(page, isMobile);
    await expect.poll(async () => { await refresh(page); return outline(page); }).toEqual(['# Today', 'Other', 'Trains']);

    // Two reports while the owner is elsewhere. The list leads to the first one, and the end of the chat is out of sight.
    await list(page).getByRole('link', { name: /^Other/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Other' })).toBeVisible();
    const routines = `${host.url}api/v1/conversations/${trains}/routines`;
    const evening = (await (await page.request.get(routines)).json()).find((routine: { name: string }) => routine.name === 'Evening');
    failNextRead = true;
    for (const count of [1, 2]) {
      await expect(await page.request.post(`${routines}/${evening.id}/run`, { headers, data: {} })).toBeOK();
      await expect.poll(async () => (await activity()).unread[0]?.replies?.length).toBe(count);
    }
    await openList(page, isMobile);
    await expect.poll(async () => { await refresh(page); return outline(page); }).toEqual(['# Needs attention', 'Trains: 2 new replies · tool error', '# Today', 'Other']);
    await list(page).getByRole('link', { name: /^Trains/ }).click();
    await expect(page.getByText('Line 1', { exact: true }).nth(1)).toBeInViewport();
    expect((await activity()).unread[0].replies).toHaveLength(2);
    if (isMobile) await expect(page.getByRole('button', { name: 'Open navigation' })).toHaveAccessibleDescription('1 chat needs attention');
    // A fractional line height can leave the end just below the viewport after scrolling.
    const remainder = await page.getByText('Line 80').nth(1).evaluate(line => {
      const report = line.closest('article')!;
      const transcript = report.closest('.transcript')!;
      const gap = () => report.getBoundingClientRect().bottom - transcript.getBoundingClientRect().bottom;
      const distance = gap();
      report.style.paddingBottom = Math.ceil(distance) - distance + 0.25 + 'px';
      report.scrollIntoView({ block: 'end' });
      return gap();
    });
    expect(remainder).toBeGreaterThan(0);
    expect(remainder).toBeLessThan(1);
    await expect.poll(async () => (await activity()).unread[0]?.replies?.length).toBe(1);
    await openList(page, isMobile);
    await expect(list(page).getByRole('link', { name: 'Trains New reply', exact: true })).toBeVisible();
    // A reload does not lead back to what has been read.
    await page.reload();
    await expect(page.getByText('Line 80').nth(2)).toBeInViewport();
  });
});

test('leads to the first of many results, and takes none of those that it passes as read', async ({ page, isMobile }) => {
  await withBrowserHost({ mockResponse: reply }, async host => {
    await openDraft(page, host);
    const headers = { Origin: new URL(host.url).origin };
    const other = device(page, host);
    const replies = async () => (await other.activity()).unread[0]?.replies ?? [];
    const id = await other.start('Trains', 'Ask');
    const routines = `${host.url}api/v1/conversations/${id}/routines`;
    const routine = await (await page.request.post(routines, { headers, data: {
      name: 'Morning', prompt: 'Work', schedule: { kind: 'cron', expression: '0 7 1 1 *', timezone: 'UTC' } } })).json();
    // More than the chat loads at first.
    for (let count = 2; count <= 15; count++) {
      await expect(await page.request.post(`${routines}/${routine.id}/run`, { headers, data: {} })).toBeOK();
      await expect.poll(async () => (await replies()).length, { intervals: [50] }).toBe(count);
    }
    const all = await replies();
    await openList(page, isMobile);
    await expect.poll(async () => { await refresh(page); return outline(page); }).toEqual(['# Needs attention', 'Trains: Has a question']);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await page.route('**/history?**', async route => { arrived.resolve(); await release.promise; await route.continue(); });
    await list(page).getByRole('link', { name: /^Trains/ }).click();
    await arrived.promise;
    await expect(page.getByText('All done.', { exact: true }).first()).toBeVisible();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await replies()).toEqual(all);
    release.resolve();
    await expect(page.locator('.transcript').getByText('has a question for you')).toBeInViewport();
    await expect.poll(async () => (await replies()).includes(all[0])).toBe(false);
    expect(await replies()).toContain(all.at(-1));
  });
});

test('takes a routine that could not start as read while another reply is still running', async ({ page, isMobile }) => {
  const { machine, options } = sshMachine();
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ ...options, mockResponse: async ctx => { await release.promise; return reply(ctx); } }, async host => {
    try {
      await openDraft(page, host);
      const headers = { Origin: new URL(host.url).origin };
      const other = device(page, host);
      const { id } = await (await page.request.post(host.url + 'api/v1/conversations', { headers, data: { title: 'Trains', location: 'ssh' } })).json();
      machine.online = false;
      await addOneOff(page, host, id, 'Morning', 'Check the trains.');
      await expect.poll(async () => (await other.activity()).unread).toMatchObject([{ id, failures: [expect.any(String)] }]);
      // The machine is back, and the next routine is at work when the owner looks.
      machine.online = true;
      await addOneOff(page, host, id, 'Evening', 'Work, then Fail');
      await expect.poll(async () => (await other.activity()).running.length).toBe(1);
      const read = page.waitForResponse('**/conversations/read');
      await page.goto(host.url + 'chats/' + id);
      await expect(page.getByText(/^Routine “Morning” could not start/)).toBeInViewport();
      await expect(page.getByText('Waiting for response…')).toBeVisible();
      const { chats: [report] } = (await read).request().postDataJSON();
      expect(report).toEqual({ id, messageId: expect.any(String) });
      // The marker that watches for the end of the message takes no space.
      const above = await page.locator('.transcript-flow > :not(:first-child)').evaluateAll(items =>
        items.filter(item => item.getBoundingClientRect().height).map(item => getComputedStyle(item).marginBlockStart));
      expect(new Set(above).size).toBe(1);

      // The reply itself has yet to be seen, so its failure still counts.
      await page.goto(host.url + 'chats/new');
      release.resolve();
      await expect.poll(async () => (await other.activity()).running.length).toBe(0);
      expect((await other.activity()).unread).toMatchObject([{ id, failures: [expect.any(String)] }]);
      await openList(page, isMobile);
      await expect.poll(async () => { await refresh(page); return outline(page); }).toContain('Trains: Failed');
      await list(page).getByRole('link', { name: /^Trains/ }).click();
      await expect.poll(async () => (await other.activity()).unread.length).toBe(0);
      await openList(page, isMobile);
      await expect.poll(() => outline(page)).toEqual(['# Today', 'Trains']);
    } finally { release.resolve(); }
  });
});

test('still asks a question that many failed routines have pushed out of the chat’s last page', { tag: '@desktop' }, async ({ page }) => {
  const { machine, options } = sshMachine();
  await withBrowserHost(options, async host => {
    await authenticate(page.request, host);
    const headers = { Origin: new URL(host.url).origin };
    const other = device(page, host);
    const { id } = await (await page.request.post(host.url + 'api/v1/conversations', { headers, data: { title: 'Plan', location: 'ssh' } })).json();
    await other.say(id, 'Ask');
    machine.online = false;
    await Promise.all(Array.from({ length: 26 }, (_, i) => addOneOff(page, host, id, 'Routine ' + i, 'Check.')));
    // One that is still due would run once the machine is back.
    await expect.poll(async () => (await (await page.request.get(`${host.url}api/v1/conversations/${id}/routines`)).json() as Routine[])
      .filter(routine => routine.lastRun?.status === 'failed').length, { timeout: 15_000 }).toBe(26);
    // The thread automatically asks for older messages when the latest page has no prompt.
    await page.route('**/history?before=*', route => route.abort());
    await page.goto(host.url + 'chats/' + id);
    await expect(page.getByText(/^Routine “Routine \d+” could not start/)).toHaveCount(24);
    machine.online = true;
    await page.reload();
    await expect(page.getByRole('form', { name: 'Questions from the assistant' })).toContainText('Which format?');
    await page.getByRole('textbox', { name: 'Your answer' }).fill('PDF');
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.getByText('All done.', { exact: true })).toBeVisible();
  });
});
