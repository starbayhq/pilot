import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace, send } from './actions.ts';

const format = { question: 'Which format should I prepare?', options: [
  { label: 'A short brief', description: 'One page for the team' }, { label: 'Full report', description: 'Includes the data' }
] };

test('asks above the composer, revisits choices and sends once without losing a draft or its files', async ({ page, isMobile }) => {
  const questions = [format, { question: 'Who will read it?', options: [] }];
  const inputs: string[] = [];
  await withBrowserHost({ mockResponse: ctx => {
    inputs.push(contentText(ctx.messages.findLast(message => message.role === 'user')!.content));
    return inputs.length === 1 ? fauxAssistantMessage(fauxToolCall('ask_user', { questions }), { stopReason: 'toolUse' })
      : fauxAssistantMessage('Report prepared.');
  } }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Please prepare the release notes.');
    const panel = page.getByRole('form', { name: 'Questions from the assistant' });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const answer = page.getByRole('textbox', { name: 'Your answer' });
    await expect(panel).toBeVisible();
    await message.fill('Keep this for later');
    await page.reload();
    await expect(message).toHaveValue('Keep this for later');
    await expect(panel).toBeInViewport();
    expect((await panel.boundingBox())!.y).toBeLessThan((await message.boundingBox())!.y);
    await expect(button('Next')).toBeDisabled();
    await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('draft only')
    });
    await expect(button('Remove notes.txt')).toBeVisible();
    await panel.getByRole('radio', { name: 'Write my own' }).click();
    await answer.fill('Custom format');
    const first = panel.getByRole('radio', { name: 'A short brief' });
    if (isMobile) await first.tap();
    else {
      await first.focus();
      await first.press('2');
      await expect(panel.getByRole('radio', { name: 'Full report' })).toBeChecked();
      await page.keyboard.press('ArrowUp');
    }
    await expect(first).toBeChecked();
    await button('Next').click();
    await expect(button('Send answer')).toBeDisabled();
    await answer.fill('Product team');
    if (isMobile) {
      await answer.press('Enter');
      await expect(answer).toHaveValue('Product team' + '\n');
    }
    await button('Back').click();
    await expect(first).toBeChecked();
    await panel.getByRole('radio', { name: 'Write my own' }).click();
    await expect(answer).toHaveValue('Custom format');
    await first.click();
    await first.press('Escape');
    await expect(panel).toBeHidden();
    await button(format.question).click();
    const next = button('Next');
    if (isMobile) {
      const box = (await next.boundingBox())!;
      const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await tap();
      await tap();
    } else await next.dblclick();
    expect(inputs).toHaveLength(1);
    await expect(answer).toHaveValue(/Product team/);
    await expect(button('Send answer')).toBeEnabled();
    await answer.press(isMobile ? 'Control+Enter' : 'Enter');
    await expect(panel).toBeHidden();
    await expect(page.getByText('Report prepared.', { exact: true })).toBeVisible();
    await page.keyboard.press(isMobile ? 'Control+Enter' : 'Enter');
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain('"option":1');
    expect(inputs[1]).toContain('Product team');
    expect(inputs[1]).not.toMatch(/Keep this|draft only|Custom format/);
    await expect(message).not.toBeFocused();
    await expect(message).toHaveValue('Keep this for later');
    await expect(button('Remove notes.txt')).toBeVisible();
  });
});

test('keeps a failed answer editable and lets a plain reply supersede it', async ({ page }) => {
  let calls = 0;
  await withBrowserHost({ mockResponse: () => ++calls === 1
    ? fauxAssistantMessage(fauxToolCall('ask_user', { questions: [format] }), { stopReason: 'toolUse' })
    : fauxAssistantMessage('Plain reply received.') }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Make a report');
    const panel = page.getByRole('form', { name: 'Questions from the assistant' });
    const radio = panel.getByRole('radio', { name: 'Full report' });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('unrelated draft');
    await radio.check();
    await page.route('**/answers', route => route.fulfill({ status: 429, json: { error: 'Please try later.' } }));
    await panel.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.getByText('Please try later.')).toBeVisible();
    await expect(message).not.toBeFocused();
    await expect(radio).toBeChecked();
    await panel.getByRole('button', { name: 'Skip' }).click();
    await expect(panel).toBeHidden();
    await send(page, 'Use the default instead');
    await expect(page.getByText('Plain reply received.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: format.question })).toHaveCount(0);
    expect(calls).toBe(2);
  });
});

test('keeps the answer locked across navigation until the stream moves on', async ({ page, isMobile }) => {
  let calls = 0;
  await withBrowserHost({ mockResponse: () => fauxAssistantMessage(fauxToolCall('ask_user', {
    questions: [{ question: ++calls === 1 ? 'What format?' : 'Which team?', options: [] }]
  }), { stopReason: 'toolUse' }) }, async host => {
    const answer = page.getByRole('textbox', { name: 'Your answer' });
    const submit = page.getByRole('button', { name: 'Send answer' });
    await openWorkspace(page, host);
    await send(page, 'Prepare the notes');
    await answer.fill('Brief');
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(page).toHaveURL(/chats\/new/);
    await page.goBack();
    await expect(answer).toHaveValue('Brief');
    const release = Promise.withResolvers<void>();
    await page.route('**/answers', async route => {
      await release.promise;
      await route.fulfill({ status: 429, json: { error: 'Please try again.' } });
    }, { times: 1 });
    try {
      await submit.click();
      await expect(answer).toBeDisabled();
      await page.goForward();
      await expect(page).toHaveURL(/chats\/new/);
      await page.goBack();
      await expect(answer).toHaveValue('Brief');
      await expect(answer).toBeDisabled();
    } finally { release.resolve(); }
    await expect(page.getByText('Please try again.')).toBeVisible();
    await expect(answer).toBeEditable();
    const response = Promise.withResolvers<void>();
    await page.route('**/answers', async route => {
      await route.fetch();
      await response.promise;
      await route.abort();
    });
    try {
      await submit.click();
      await expect(page.getByText('Which team?', { exact: true })).toBeVisible();
      await expect(answer).toBeEditable();
      await expect(answer).toHaveValue('');
    } finally { response.resolve(); }
    await page.unrouteAll({ behavior: 'wait' });
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(calls).toBe(2);
  });
});

test('counts the open chat in the title when it starts to wait in a hidden tab', async ({ page, isMobile }) => {
  test.skip(isMobile, 'A phone polls only while its chat list is open.');
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async () => {
    await release.promise;
    return fauxAssistantMessage(fauxToolCall('ask_user', { questions: [format] }), { stopReason: 'toolUse' });
  } }, async host => {
    try {
      const now = Date.now();
      await page.clock.install({ time: now - 60_000 });
      await page.clock.pauseAt(now);
      await openWorkspace(page, host);
      await send(page, 'Export it');
      await expect(page.getByRole('button', { name: 'Stop response' })).toBeVisible();
      const visibility = (state: DocumentVisibilityState) => page.evaluate(value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        Object.defineProperty(document, 'hidden', { configurable: true, value: value === 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
      const asking = async () => (await (await page.request.get(host.url + 'api/v1/conversations/activity')).json()).asking.length;
      await visibility('hidden');
      release.resolve();
      await expect.poll(asking).toBe(1);
      await expect(page).toHaveTitle(/^Export it/);
      await page.clock.fastForward(60_000);
      await expect(page).toHaveTitle(/^\(1\) Export it/);
      await visibility('visible');
      await expect(page.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();
      await expect(page).toHaveTitle(/^\(1\) Export it/);
    } finally { release.resolve(); }
  });
});

test('marks chats that run, have a new reply or ask something, and counts those that need the owner', async ({ page, isMobile }) => {
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async ctx => {
    const text = contentText(ctx.messages.findLast(message => message.role === 'user')!.content);
    if (text.endsWith('Ask')) return fauxAssistantMessage(fauxToolCall('ask_user', { questions: [format] }), { stopReason: 'toolUse' });
    if (text.endsWith('Work')) await release.promise;
    return fauxAssistantMessage('All done.');
  } }, async host => {
    const plain = 'Starbay Pilot · Your AI agent. Always on board.';
    await openWorkspace(page, host);
    await expect(page).toHaveTitle(plain);
    const navigation = page.getByRole('navigation', { name: 'Conversations' });
    const openList = async () => { if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click(); };
    // Returning to the page asks for the activity at once.
    const refresh = async () => {
      for (const state of ['hidden', 'visible']) await page.evaluate(value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    };
    await openList();
    await expect(navigation.getByText('No conversations yet.')).toBeVisible();

    // Another device starts both chats.
    const headers = { Origin: new URL(host.url).origin };
    const start = async (title: string, text: string) => {
      const created = await page.request.post(host.url + 'api/v1/conversations', { headers, data: { title } });
      await expect(created).toBeOK();
      const path = 'api/v1/conversations/' + (await created.json()).id + '/messages';
      await expect(await page.request.post(host.url + path, { headers, data: { text, requestId: crypto.randomUUID(), allowQuestions: true } })).toBeOK();
    };
    await start('Report', 'Work');
    await start('Plan', 'Ask');
    const report = navigation.getByRole('link', { name: /^Report/ });
    const plan = navigation.getByRole('link', { name: /^Plan/ });
    try {
      await expect(async () => {
        await refresh();
        await expect(plan).toHaveAccessibleName('Plan Has a question', { timeout: 500 });
      }).toPass();
      await expect(report).toHaveAccessibleName('Report Running');
      await expect(page).toHaveTitle('(1) ' + plain);
    } finally { release.resolve(); }
    await expect(async () => {
      await refresh();
      await expect(report).toHaveAccessibleName('Report New reply', { timeout: 500 });
    }).toPass();

    await report.click();
    await expect(page.getByText('All done.', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('(1) Report · Pilot');
    await openList();
    await expect(report).toHaveAccessibleName('Report');
    await plan.click();
    await expect(page).toHaveTitle('(1) Plan · Pilot');
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await send(page, 'Decide yourself');
    await expect(page.getByText('All done.', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('Plan · Pilot');
    await openList();
    await expect(plan).toHaveAccessibleName('Plan');
  });
});

test('marks a reply that ends after the owner leaves its chat, even if no poll saw it run', async ({ page, isMobile }) => {
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async () => { await release.promise; return fauxAssistantMessage('All done.'); } }, async host => {
    try {
      // Every poll falls outside the reply.
      await page.route('**/conversations/activity', route => route.fulfill({ json: { waiting: [], asking: [], running: [] } }));
      await openWorkspace(page, host);
      await send(page, 'Write the report');
      await expect(page.getByRole('button', { name: 'Stop response' })).toBeVisible();
      const menu = page.getByRole('button', { name: 'Open navigation' });
      if (isMobile) await menu.click();
      await page.getByRole('button', { name: 'New chat', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Stop response' })).toHaveCount(0);
      release.resolve();
      for (const state of ['hidden', 'visible']) await page.evaluate(value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
      if (isMobile) await menu.click();
      await expect(page.getByRole('navigation', { name: 'Conversations' }).getByRole('link', { name: /New reply$/ })).toBeVisible();
    } finally { release.resolve(); }
  });
});
