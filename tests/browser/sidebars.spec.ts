import { expect } from '@playwright/test';
import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
import { authenticate, openSnapshot, openWorkspace, refreshSnapshot, seedChat, send, streamSnapshot } from './actions.ts';
import { test } from './harness.ts';

test.use({ inProcess: true });

test('shows Tasks and Files only once the chat has something in them, with Tasks first', { tag: '@launcher' }, async ({ page, harness }) => {
  const create = async (title: string, messages: ConversationSnapshot['messages'], before?: number) => {
    const response = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title } });
    const chat: ConversationSnapshot = { ...await response.json(), messages, before };
    await streamSnapshot(page, chat);
    return chat;
  };
  const probes: string[] = [];
  await page.route('**/files?probe=1', async route => {
    const olderChat = route.request().url().includes('/' + older.id + '/');
    const lookup = empty.messages.at(-1);
    probes.push(olderChat ? 'older' : lookup?.role === 'tool' ? lookup.text : 'empty');
    if (probes.at(-1) === 'empty' && probes.filter(name => name === 'empty').length === 1) return route.fulfill({ status: 503 });
    await route.fulfill({ json: { found: olderChat || lookup?.text === 'Note' } });
  });
  await page.route('**/files', route => route.fulfill({ json: { files: [] } }));
  await authenticate(page.request, harness);
  const hello = (): ConversationSnapshot['messages'] => [{ id: '10.0', role: 'user', text: 'Hello' }, { id: '11.0', role: 'assistant', text: 'Hello to you' }];
  const plain = await create('Plain', hello()), older = await create('Older', hello(), 9), empty = await create('Empty', hello(), 9);
  const tabs = page.locator('#side-panel').getByRole('tab');
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  const show = page.getByRole('button', { name: 'Show sidebar' });
  const open = async (chat: ConversationSnapshot) => {
    await page.goto(harness.url + '/chats/' + chat.id);
    await expect(page.getByText('Hello to you')).toBeVisible();
    if (!await tabs.count()) await show.click();
  };

  // Everything of a short chat is here, so nobody has to ask the server.
  await open(plain);
  await expect(tabs).toHaveText(['Ask', 'Info', 'Notes']);
  await expect(tab('Info')).toHaveAttribute('aria-selected', 'true');
  expect(probes).toEqual([]);
  // New steps and files bring their tabs, and leave the view alone.
  plain.messages.push({ id: '12.0', role: 'assistant', text: 'Looking', calls: [{ id: 'a', name: 'ls', arguments: '{}' }] },
    { id: '13.0', role: 'tool', name: 'ls', callId: 'a', text: 'notes.txt' });
  await refreshSnapshot(page);
  await expect(tabs).toHaveText(['Tasks', 'Ask', 'Info', 'Notes']);
  plain.messages.push({ id: '14.0', role: 'user', text: 'And this', attachments: [{ name: 'notes.txt', text: 'Hi' }] });
  await refreshSnapshot(page);
  await expect(tabs).toHaveText(['Tasks', 'Files', 'Ask', 'Info', 'Notes']);
  await expect(tab('Info')).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  // Without a view of the owner's own choice, a chat with both opens on its steps.
  await show.click();
  await expect(tab('Tasks')).toHaveAttribute('aria-selected', 'true');
  await tab('Files').click();
  await expect(tab('Files')).toHaveAttribute('aria-selected', 'true');

  // The server knows what is in earlier messages. A remembered view with nothing in it gives way.
  await open(older);
  await expect(tab('Files')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => probes).toContain('older');
  await expect(tab('Files')).toHaveAttribute('aria-selected', 'true');
  await open(empty);
  await expect.poll(() => probes).toContain('empty');
  // An inconclusive probe leaves Files available, but does not settle the next opening.
  await expect(tab('Files')).toBeVisible();
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await show.click();
  await expect.poll(() => probes.filter(probe => probe === 'empty')).toHaveLength(2);
  await expect(tab('Files')).toHaveCount(0);
  await expect(tab('Tasks')).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  // A command still opens it, and says what belongs there.
  await send(page, '/files');
  await expect(tab('Files')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Sources' })).toHaveCount(0);
  await tab('Info').click();
  await expect(tab('Files')).toHaveCount(0);

  // The first lookup found nothing. A later one in the same group can still bring a note.
  const name = 'mcp__logbook__read';
  for (const [id, text] of [[12, 'Nothing'], [14, 'Note']] as const) {
    empty.messages.push({ id: id + '.0', role: 'assistant', text: '', calls: [{ id: 'read', name, arguments: '{}' }] },
      { id: id + 1 + '.0', role: 'tool', name, callId: 'read', text, links: true });
    await refreshSnapshot(page);
    await expect.poll(() => probes).toContain(text);
  }
  await expect(tab('Files')).toBeVisible();
});

test('shows and hides both sidebars with buttons and shortcuts', { tag: '@mobile' }, async ({ page, harness, message, isMobile }) => {
  await openWorkspace(page, harness);
  await expect(message).toBeVisible();
  const list = page.locator('#workspace-navigation'), panel = page.locator('#side-panel');
  if (isMobile) {
    await page.keyboard.press('Control+b');
    await expect(page.getByRole('dialog', { name: 'Workspace navigation' })).toBeVisible();
    await page.keyboard.press('Control+b');
    await expect(list).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open navigation' })).toBeFocused();
    await page.keyboard.press('Control+e');
    await expect(panel).toBeVisible();
    await page.keyboard.press('Control+e');
    await expect(panel).toHaveCount(0);
    return;
  }
  const hide = page.getByRole('button', { name: 'Hide chat list' }), show = page.getByRole('button', { name: 'Show chat list' });
  const work = page.locator('.work');
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
  // Both buttons are as far from their side.
  const inset = async () => {
    const [left, right, area] = await Promise.all([page.locator('.work > header > .menu'), page.getByRole('button', { name: 'Show sidebar' }), work].map(async item => (await item.boundingBox())!));
    return Math.abs((left.x - area.x) - (area.x + area.width - right.x - right.width));
  };
  expect(await inset()).toBeLessThan(1);
  await message.fill('A draft');
  await message.press('Control+b');
  await expect(list).toBeHidden();
  expect((await work.boundingBox())!.x).toBe(0);
  await expect(show).toHaveAttribute('aria-expanded', 'false');
  // Typing goes on where it was.
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('A draft');
  await message.press('Control+e');
  await expect(panel).toBeVisible();
  await page.keyboard.press('Control+e');
  await expect(panel).toHaveCount(0);
  await expect(message).toBeFocused();
  await message.fill('');
  await page.reload();
  await expect(show).toBeVisible();
  await expect(list).toBeHidden();
  // A search for messages needs the list.
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: /Search chats/ }).fill('zebra');
  await page.getByRole('option', { name: /Search messages for/ }).click();
  const search = page.getByRole('searchbox', { name: 'Search chats' });
  await expect(search).toBeFocused();
  // The focus never stays in a hidden list.
  await search.press('Control+b');
  await expect(show).toBeFocused();
  await show.click();
  await expect(list).toBeVisible();
});

test('keeps the reader in place when a sidebar opens or closes', async ({ page, harness }) => {
  // Both sidebars together leave a narrow column, so lines wrap again above the message being read.
  await page.setViewportSize({ width: 1000, height: 700 });
  const chat = await seedChat(page, harness, 'Long');
  const text = 'A line that wraps differently in a narrow column. '.repeat(12);
  chat.messages = Array.from({ length: 24 }, (_, index) => ({ id: 10 + index + '.0', role: index % 2 ? 'assistant' : 'user', text }));
  await openSnapshot(page, harness, chat, 'static');
  const reading = page.locator('[data-message-id="23.0"]');
  await reading.waitFor();
  await page.locator('.transcript').evaluate((transcript, id) => {
    transcript.scrollTop += document.querySelector(`[data-message-id="${id}"]`)!.getBoundingClientRect().top - transcript.getBoundingClientRect().top + 20;
  }, '23.0');
  const top = async () => Math.round((await reading.boundingBox())!.y);
  const width = async () => Math.round((await reading.boundingBox())!.width);
  await expect(page.getByRole('button', { name: 'Latest message' })).toBeVisible();
  const [place, wide] = [await top(), await width()];
  for (const key of ['e', 'e', 'b', 'b']) {
    const before = await width();
    await page.keyboard.press('Control+' + key);
    await expect.poll(width).not.toBe(before);
    await expect.poll(async () => Math.abs(await top() - place)).toBeLessThan(3);
  }
  expect(await width()).toBe(wide);
});
