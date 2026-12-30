import { expect } from '@playwright/test';
import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
import { openWorkspace, refreshSnapshot, send, streamSnapshot } from './actions.ts';
import { test } from './harness.ts';

test('shows Tasks and Files only once the chat has something in them, with Tasks first', async ({ page, harness }) => {
  const create = async (title: string, messages: ConversationSnapshot['messages'], before?: number) => {
    const response = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title } });
    const chat: ConversationSnapshot = { ...await response.json(), messages, before };
    await streamSnapshot(page, chat);
    return chat;
  };
  const probes: string[] = [];
  await page.route('**/files?probe=1', async route => {
    const found = route.request().url().includes('/' + older.id + '/');
    probes.push(found ? 'older' : 'empty');
    await route.fulfill({ json: { found } });
  });
  await page.route('**/files', route => route.fulfill({ json: { files: [] } }));
  await openWorkspace(page, harness);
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
  await expect(tab('Files')).toHaveCount(0);
  await expect(tab('Tasks')).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  // A command still opens it, and says what belongs there.
  await send(page, '/files');
  await expect(tab('Files')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Sources' })).toHaveCount(0);
  await tab('Info').click();
  await expect(tab('Files')).toHaveCount(0);
});

test('shows and hides both sidebars with buttons and shortcuts', async ({ page, harness, message, isMobile }) => {
  await openWorkspace(page, harness);
  await expect(message).toBeVisible();
  const list = page.locator('#workspace-navigation'), panel = page.locator('#side-panel');
  if (isMobile) {
    await page.keyboard.press('Control+d');
    await expect(page.getByRole('dialog', { name: 'Workspace navigation' })).toBeVisible();
    await page.keyboard.press('Control+d');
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
  await message.fill('A draft');
  await message.press('Control+d');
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
  await search.press('Control+d');
  await expect(show).toBeFocused();
  await show.click();
  await expect(list).toBeVisible();
});
