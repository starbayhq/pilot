import { expect, type Page } from '@playwright/test';
import { openWorkspace, signIn } from './actions.ts';
import { test, type Harness } from './harness.ts';

async function openNote(page: Page, harness: Harness) {
  await page.clock.install();
  await openWorkspace(page, harness);
  const opener = page.getByRole('button', { name: 'Show sidebar', exact: true });
  await expect(opener).toBeVisible();
  const endpoint = harness.url + '/api/v1/extensions/eclipse/notes';
  const headers = { Origin: harness.origin };
  const created = await page.request.post(endpoint, { headers, data: { body: 'Original' } });
  await expect(created).toBeOK();
  const url = endpoint + '/' + (await created.json()).id;
  await opener.click();
  await page.getByRole('tab', { name: 'Notes' }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  await notes.getByRole('option', { name: /Original/ }).click();
  const editor = notes.getByRole('textbox', { name: 'Note', exact: true });
  await expect(editor).toHaveValue('Original');
  return {
    notes, editor, url,
    async edit(text: string) {
      await editor.fill(text);
      await page.clock.fastForward(500); // Autosave debounce.
    },
    saved: notes.getByText('Saved', { exact: true }),
    read: async () => (await page.request.get(url)).json(),
    editElsewhere: async (data: object) => expect(await page.request.patch(url, { headers, data })).toBeOK()
  };
}

test('Notes saves independent pin and text edits in either order, including typing during a save', async ({ page, harness, isMobile }) => {
  const { notes, editor, edit, url, saved, read, editElsewhere } = await openNote(page, harness);
  await editElsewhere({ version: 1, pinned: true });
  await page.route(url, async route => {
    const response = await route.fetch();
    await editor.fill('Still typing');
    await route.fulfill({ response });
  }, { times: 1 });
  await edit('Typing');
  await expect(saved).toBeVisible();
  await expect(editor).toHaveValue('Still typing');
  expect(await read()).toMatchObject({ version: 3, body: 'Still typing', pinned: true });

  await editElsewhere({ version: 3, body: 'Other window' });
  await notes.getByRole('button', { name: 'Unpin note' }).click();
  await expect(saved).toBeVisible();
  await expect(editor).toHaveValue('Other window');
  expect(await read()).toMatchObject({ version: 5, body: 'Other window', pinned: false });

  if (isMobile) return; // The sheet covers Message on a phone.
  // The sidebar closes once a slow save ends. The owner can type in Message by then.
  const save = Promise.withResolvers<void>();
  await page.route(url, async route => { await save.promise; await route.fallback(); }, { times: 1 });
  await editor.fill('Slow save');
  await notes.getByRole('button', { name: 'Close sidebar' }).click();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.click();
  save.resolve();
  await expect(notes).toHaveCount(0);
  await expect(message).toBeFocused();
});

test('Notes asks before replacing different text and preserves a remote pin', async ({ page, harness }) => {
  const { notes, editor, edit, saved, read, editElsewhere } = await openNote(page, harness);
  await editElsewhere({ version: 1, body: 'Theirs', pinned: true });
  await edit('Mine');
  await expect(notes.getByRole('alert')).toContainText('newer edits');
  await notes.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(editor).toHaveValue('Mine');
  expect(await read()).toMatchObject({ version: 2, body: 'Theirs', pinned: true });
  await notes.getByRole('button', { name: 'Keep mine' }).click();
  await expect(saved).toBeVisible();
  expect(await read()).toMatchObject({ version: 3, body: 'Mine', pinned: true });

  await editElsewhere({ version: 3, body: 'Newer' });
  await edit('Another edit');
  await expect(notes.getByRole('alert')).toContainText('newer edits');
  await editElsewhere({ version: 4, body: 'Newest' });
  await notes.getByRole('button', { name: 'Load theirs' }).click();
  await expect(editor).toHaveValue('Newest');
  await expect(saved).toBeVisible();
  expect(await read()).toMatchObject({ version: 5, body: 'Newest', pinned: true });
});

test('Notes recognizes a lost save response even after another window pins the note', async ({ page, harness }) => {
  const { notes, editor, edit, url, saved, read, editElsewhere } = await openNote(page, harness);
  await page.clock.pauseAt(Date.now() + 1000); // The error is on screen only until the next try.
  await page.route(url, async route => {
    await route.fetch();
    await editElsewhere({ version: 2, pinned: true });
    await route.abort();
  }, { times: 1 });
  await edit('Saved once');
  await expect(notes.getByRole('alert')).toContainText('Could not reach Pilot');
  await page.clock.fastForward(2000); // First retry after a lost response.
  await expect(saved).toBeVisible();
  await expect(notes.getByRole('button', { name: 'Unpin note' })).toBeVisible();
  expect(await read()).toMatchObject({ version: 3, body: 'Saved once', pinned: true });

  await page.route(url, async route => {
    await route.fetch();
    await editor.fill('Saved once');
    await route.abort();
  }, { times: 1 });
  await edit('Undone during the save');
  await expect(notes.getByRole('alert')).toContainText('Could not reach Pilot');
  await page.clock.fastForward(2000);
  await expect.poll(read).toMatchObject({ version: 5, body: 'Saved once', pinned: true });
  await expect(saved).toBeVisible();
});

test('deleting during a stale pin save protects unseen text and still allows undo', async ({ page, harness }) => {
  const { notes, editor, url, read, editElsewhere } = await openNote(page, harness);
  const remove = notes.getByRole('button', { name: 'Delete', exact: true });
  await editElsewhere({ version: 1, body: 'Unseen edit' });
  await page.route(url, async route => {
    const response = await route.fetch();
    await remove.click();
    await route.fulfill({ response });
  }, { times: 1 });
  await notes.getByRole('button', { name: 'Pin note' }).click();
  await expect(notes.getByRole('alert')).toContainText('newer edits');
  expect(await read()).toMatchObject({ version: 2, body: 'Unseen edit' });
  await notes.getByRole('button', { name: 'Load theirs' }).click();
  await expect(editor).toHaveValue('Unseen edit');
  await remove.click();
  await notes.getByRole('button', { name: 'Undo delete' }).click();
  await expect(notes.getByRole('option', { name: /Unseen edit/ })).toBeVisible();
  expect(await read()).toMatchObject({ version: 3, body: 'Unseen edit', pinned: false });
  await notes.getByRole('option', { name: /Unseen edit/ }).click();
  await editor.clear();
  await editor.press('Control+.');
  await expect(notes).toBeHidden();
  expect((await page.request.get(url)).status()).toBe(404);
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await notes.getByRole('button', { name: 'Undo delete' }).click();
  await expect(notes.getByRole('option', { name: /Unseen edit/ })).toBeVisible();
});

test('Notes brings back unsaved text after a session ends by itself and forgets it on Sign out', async ({ page, harness, isMobile }) => {
  const { notes, editor, edit, url, saved, read } = await openNote(page, harness);
  const kept = () => page.evaluate(() => Object.entries(sessionStorage).filter(([, value]) => value.includes('Changed')).length);
  // Keep the cookie until the error is on screen. Without it, a poll could lock the page first.
  await page.route(url, route => route.fulfill({ status: 401, json: { error: 'Sign in to Pilot.' } }), { times: 1 });
  await edit('Changed offline');
  await expect(notes.getByRole('alert')).toBeVisible();
  await page.context().clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Your session ended.')).toBeVisible();
  // Another tab closed its notes meanwhile.
  await page.evaluate(base => localStorage.setItem('pilot.panel:' + base, JSON.stringify({ open: false })), new URL(harness.url + '/').pathname);
  await signIn(page, harness.token);
  await expect(editor).toHaveValue('Changed offline');
  await expect(saved).toBeVisible();
  expect(await read()).toMatchObject({ version: 2, body: 'Changed offline' });
  expect(await kept()).toBe(0);
  // On a phone the open note covers Settings, and must not cover the message that a link opens.
  if (isMobile) {
    const chat = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: {} });
    await page.goto(harness.url + '/chats/' + (await chat.json()).id + '#message-1.0');
    await page.getByRole('textbox', { name: 'Message', exact: true }).click();
    await expect(notes).toBeHidden();
    return;
  }

  await page.route(url, route => route.abort());
  await edit('Changed in private');
  await expect(notes.getByRole('alert')).toContainText('Could not reach Pilot');
  await notes.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(notes.getByRole('alert')).toContainText('Could not reach Pilot');
  await expect(editor).toHaveValue('Changed in private');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  expect(await kept()).toBe(0);
});
