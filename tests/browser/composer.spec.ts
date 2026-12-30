import { expect, type Page } from '@playwright/test';
import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
import { pdf } from '../../packages/server/test/pdf-fixture.ts';
import { openInTasks, openWorkspace, refreshSnapshot, streamSnapshot } from './actions.ts';
import { test, type Harness } from './harness.ts';

test.use({ inProcess: true });

async function openIdleChat(page: Page, harness: Harness) {
  const api = harness.url + '/api/v1';
  const headers = { Origin: harness.origin };
  await expect(await page.request.post(api + '/session', { headers, data: { token: harness.token } })).toBeOK();
  const created = await page.request.post(api + '/conversations', { headers, data: { title: 'Reports' } });
  await expect(created).toBeOK();
  const { id } = await created.json();
  await page.goto(harness.url + '/chats/' + id);
  await expect(page.locator('main footer .connection-status')).toHaveText('Ready');
  return api + '/conversations/' + id;
}

test('retries a lost message receipt even after restarting a slow upload', async ({ page, harness, message }) => {
  const chat = await openIdleChat(page, harness);
  await message.fill('Read this');
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name: 'train.pdf', mimeType: 'application/pdf', buffer: pdf('BT /F1 8 Tf 1 50 Td (Timetable) Tj ET')
  });
  let uploads = 0;
  await page.route('**/api/v1/uploads', async route => {
    if (++uploads === 1) return route.abort();
    await page.evaluate(() => {
      const now = performance.now.bind(performance);
      performance.now = () => now() + 50_000;
    });
    await route.continue();
  });
  const posts: string[] = [];
  await page.route(chat + '/messages', async route => {
    posts.push(route.request().postDataJSON().requestId);
    if (posts.length > 1) return route.continue();
    await expect(await route.fetch()).toBeOK();
    await route.abort();
  });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => posts.length, { timeout: 15_000 }).toBe(2);
  expect(posts[1]).toBe(posts[0]);
  expect(uploads).toBe(2);
  await expect(message).toBeEditable();
  await expect(message).toHaveValue('');
  await expect(page.locator('article.user')).toHaveCount(1);
});

test('Enter preserves archive prefixes and keeps routines active until /archive is complete', async ({ page, harness, message, isMobile }) => {
  const chat = await openIdleChat(page, harness);
  const routines = chat + '/routines';
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
  await expect(await page.request.post(routines, { headers: { Origin: harness.origin }, data: {
    name: 'Report', prompt: 'Report', schedule: { kind: 'once', localTime: tomorrow, timezone: 'UTC' }
  }})).toBeOK();

  const archive = page.getByRole('option', { name: /Archive conversation/ });
  for (const prefix of ['/', '/a']) {
    await message.fill(prefix);
    await expect(archive).toBeVisible();
    if (prefix === '/a' && !isMobile) await archive.hover();
    await message.press('Enter');
    await expect(archive).toBeHidden();
    await expect(message).toHaveValue(prefix);
    await expect(message).toBeFocused();
  }
  // The quick switcher keeps to the same rule.
  await message.press('Control+k');
  const search = page.getByRole('combobox', { name: /Search chats/ });
  await search.fill('/a');
  await expect(archive).toBeVisible();
  await search.press('Enter');
  await expect(search).toBeVisible();
  await search.press('Escape');
  expect(await (await page.request.get(chat)).json()).toMatchObject({ archived: false, messages: [] });
  expect(await (await page.request.get(routines)).json()).toMatchObject([{ state: 'active' }]);

  await message.pressSequentially('rchive');
  await message.press('Enter');
  await expect(message).toBeDisabled();
  expect(await (await page.request.get(routines)).json()).toMatchObject([{ state: 'paused' }]);
});

test('Enter runs an ordinary suggestion and explicit selection still archives', async ({ page, harness, message, isMobile }) => {
  await openIdleChat(page, harness);
  await message.fill('/ses');
  await message.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Info' })).toBeVisible();
  await page.keyboard.press('Escape');

  await message.fill('/a');
  await message.press('Tab');
  await expect(message).toHaveValue('/archive');

  await message.fill('/');
  const archive = page.getByRole('option', { name: /Archive conversation/ });
  await expect(archive).toHaveAttribute('aria-selected', 'false');
  if (isMobile) await archive.tap();
  else {
    await message.press('ArrowDown');
    await expect(archive).toHaveAttribute('aria-selected', 'true');
    await message.press('Enter');
  }
  await expect(message).toBeDisabled();
});

async function openSnapshot(page: Page, harness: Harness, change: Partial<ConversationSnapshot>) {
  const chat = await openIdleChat(page, harness);
  const snapshot: ConversationSnapshot = { ...await (await page.request.get(chat)).json(), ...change };
  await streamSnapshot(page, snapshot);
  await page.reload();
  return snapshot;
}

test('a tap that takes focus from Message still reaches its button', { tag: '@mobile' }, async ({ page, harness, message }) => {
  // A chat longer than the screen follows its end, which moves as the composer collapses.
  const text = 'A long reply.\n\n'.repeat(60);
  await openSnapshot(page, harness, { status: 'running', runId: '7', messages: [{ id: '1.0', role: 'user', text: 'Go on' }, { id: '2.0', role: 'assistant', text }], liveTools: [{ name: 'bash', status: 'sleeping', output: '',
    approval: { taskId: '7', park: 1, arguments: '{\n  "command": "pwd"\n}' } }] });
  const decisions: unknown[] = [];
  await page.route('**/workspace-approvals/7', route => {
    decisions.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  const approve = page.getByRole('button', { name: 'Approve', exact: true });
  const form = page.locator('.message-form');
  await message.tap();
  await expect(form).not.toHaveClass(/collapsed/);
  await expect(approve).toBeEnabled();
  // The stream above ends at once. The line about it moves the button too, so measure after that.
  await expect(page.getByText('Reconnecting…')).toBeVisible();
  const { x, y, width, height } = (await approve.boundingBox())!;
  await page.touchscreen.tap(x + width / 2, y + height / 2);
  await expect.poll(() => decisions).toEqual([{ allow: true, park: 1 }]);
  await expect(form).toHaveClass(/collapsed/);
  await expect.poll(async () => (await approve.boundingBox())!.y).toBeGreaterThan(y + height);
});

test('attaches files dropped on the conversation and shows where they go', async ({ page, harness, message }) => {
  await openIdleChat(page, harness);
  const transcript = page.locator('.transcript');
  const hint = page.getByText('Drop files to attach them');
  const drag = (type: string, kind: 'file' | 'text' = 'file') => transcript.evaluate((element, { type, kind }) => {
    const dataTransfer = new DataTransfer();
    if (kind === 'file') dataTransfer.items.add(new File(['Notes'], 'dropped.txt', { type: 'text/plain' }));
    else dataTransfer.setData('text/plain', 'Words');
    // True when the page leaves the drag to the browser.
    return element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  }, { type, kind });
  expect(await drag('dragover', 'text')).toBe(true);
  await expect(hint).toHaveCount(0);
  expect(await drag('dragover')).toBe(false);
  await expect(hint).toBeVisible();
  await drag('dragleave');
  await expect(hint).toHaveCount(0);
  await drag('dragover');
  expect(await drag('drop')).toBe(false);
  await expect(hint).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Remove dropped.txt' })).toBeVisible();
  await expect(message).toHaveValue('');
});

test('lays out drafts, sent messages and replies by the direction of their own text', async ({ page, harness, message }) => {
  await openSnapshot(page, harness, { messages: [
    { id: '1.0', role: 'user', text: 'שלום world!' },
    { id: '2.0', role: 'assistant', text: ['English first.', 'שלום לכולם.', '- פריט\n- עוד `npm test`', '> ציטוט',
      '| עמודה | עוד |\n| --- | --- |\n| Hello! | ב |', '```js\n// שלום\n```'].join('\n\n') }
  ] });
  await expect(page.locator('article.user .plain')).toHaveCSS('direction', 'rtl');
  const blocks = page.locator('.markdown').locator('> :not(.code-bar), li > code');
  await expect.poll(() => blocks.evaluateAll(elements => elements.map(element => element.tagName + ' ' + getComputedStyle(element).direction)))
    .toEqual(['P ltr', 'P rtl', 'UL rtl', 'CODE ltr', 'BLOCKQUOTE rtl', 'DIV rtl', 'PRE ltr']);
  // The English cell's punctuation belongs on the right, even in a Hebrew table.
  expect(await page.locator('.markdown td').first().evaluate(cell => {
    const range = document.createRange();
    const left = (at: number) => {
      range.setStart(cell.firstChild!, at);
      range.setEnd(cell.firstChild!, at + 1);
      return range.getBoundingClientRect().left;
    };
    return left(5) > left(0);
  })).toBe(true);
  // Rewriting dir on each edit slows typing after a multiline paste.
  const dirWrites = await message.evaluateHandle(input => {
    let writes = 0;
    const observer = new MutationObserver(records => writes += records.length);
    observer.observe(input, { attributeFilter: ['dir'] });
    return () => { observer.disconnect(); return writes; };
  });
  await message.fill('שלום world!');
  await expect(message).toHaveCSS('direction', 'rtl');
  await message.fill('Hello');
  await expect(message).toHaveCSS('direction', 'ltr');
  expect(await dirWrites.evaluate(finish => finish())).toBe(0);
});

test('names the Stop button in full and describes waiting tools in words', async ({ page, harness, isMobile }) => {
  const call = (id: string, name: string) => ({ id, name, arguments: '{}' });
  await openSnapshot(page, harness, { status: 'running', runId: '7',
    messages: [{ id: '1.0', role: 'user', text: 'Check both.' },
      { id: '2.0', role: 'assistant', text: '', calls: [call('a', 'bash'), call('b', 'wait_delegate'), call('c', 'read')] }],
    liveTools: [
      { callId: 'a', name: 'bash', status: 'sleeping', output: '', approval: { taskId: '7', park: 1, arguments: '{}' } },
      { callId: 'b', name: 'wait_delegate', status: 'sleeping', output: '' }, { callId: 'c', name: 'read', status: 'pending', output: '' }
    ] });
  const stop = page.getByRole('button', { name: 'Stop response' });
  await expect(stop).toBeVisible();
  if (!isMobile) expect(await stop.innerText()).toBe('Stop response');
  await expect(page.locator('main footer .connection-status')).toHaveText('Replying…');
  const group = page.locator('.activity-line');
  await expect(group).toContainText('1 waiting for approval · 2 waiting');
  await openInTasks(group);
  await expect(page.locator('.tool-activity .status')).toHaveText(['waiting', 'waiting', 'waiting for approval']);
});

test('a press on Stop still counts after a tool round, but not for the next reply', async ({ page, harness }) => {
  const snapshot = await openSnapshot(page, harness, { status: 'running', runId: '7', responseId: '5',
    messages: [{ id: '5.0', role: 'user', text: 'Check both.' }], partial: 'First step.' });
  const stopped: (string | null)[] = [];
  await page.route('**/stop?*', route => {
    stopped.push(new URL(route.request().url()).searchParams.get('runId'));
    if (stopped.length === 2) return route.abort();
    return route.fulfill({ status: 202, json: { ok: true } });
  });
  const stop = page.getByRole('button', { name: 'Stop response' });
  const pressDuring = async (change: Partial<ConversationSnapshot>, sameReply: boolean) => {
    await stop.focus();
    await stop.dispatchEvent('pointerdown');
    Object.assign(snapshot, change);
    await refreshSnapshot(page);
    await expect(page.getByText(change.partial!, { exact: true })).toBeVisible();
    await (sameReply ? expect(stop) : expect(stop).not).toBeFocused();
    await stop.dispatchEvent('click', { detail: 1 });
  };
  await expect(page.getByText('First step.', { exact: true })).toBeVisible();
  await pressDuring({ runId: '9', partial: 'Second step.' }, true);
  await expect.poll(() => stopped).toEqual(['9']);
  await pressDuring({ runId: '12', responseId: '11', partial: 'Next reply.' }, false);
  // The dropped press sends nothing. A new one does.
  await stop.click();
  await expect.poll(() => stopped).toEqual(['9', '12']);
  // A later snapshot confirms the stop even though the POST reply was lost.
  await expect(page.getByRole('alert')).toContainText('Could not reach Pilot.');
  Object.assign(snapshot, { status: 'stopped', runId: undefined, responseId: undefined, partial: '' });
  await refreshSnapshot(page);
  await expect(stop).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('keeps the header buttons in place while the first message creates a chat', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  const appearance = page.getByRole('button', { name: 'Appearance', exact: true });
  const position = async () => (await appearance.boundingBox())!.x;
  const before = await position();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/conversations', async route => {
    if (route.request().method() === 'POST') await release.promise;
    await route.continue();
  });
  try {
    await message.fill('First');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('Sending…')).toBeVisible();
    expect(await position()).toBe(before);
  } finally { release.resolve(); }
  await expect(page.getByRole('heading', { name: 'First', exact: true })).toBeVisible();
  expect(await position()).toBe(before);
});
