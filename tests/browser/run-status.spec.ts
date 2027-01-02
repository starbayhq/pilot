import { captureClipboard, openWorkspace, send, silenceFirstStream } from './actions.ts';
import { expect, test } from '@playwright/test';
import { lastMessage, waitForAbort } from '../faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { configure, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

test('a second tap on Stop cannot send the draft underneath it', { tag: '@mobile' }, async ({ page, isMobile }) => {
  await withBrowserHost({ mockResponse: async (_, options) => {
    await waitForAbort(options?.signal);
    return fauxAssistantMessage('');
  } }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Explain this.');
    const stop = page.getByRole('button', { name: 'Stop response', exact: true });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await expect(stop).toBeVisible();
    await message.fill('Unsent draft');
    await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeEnabled();
    const box = (await stop.boundingBox())!;
    const x = box.x + box.width - 16, y = box.y + box.height / 2;
    const tap = () => isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    // Pilot ignores a second tap within 350 ms. On a stopped clock, a busy computer can't be too late with it.
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 60_000);
    await tap();
    await page.clock.runFor(100);
    const sendButton = page.getByRole('button', { name: 'Send', exact: true });
    await expect(sendButton).toBeEnabled();
    await tap();
    await expect(page.getByRole('dialog', { name: 'Info' })).toHaveCount(0);
    await expect(message).toHaveValue('Unsent draft');
    await expect(sendButton).toBeEnabled();
    expect((await sendButton.boundingBox())!.x).toBeGreaterThan(box.x + box.width);
  });
});

test('answers a side question while the response goes on, and keeps it out of the chat', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const link = 'https://example.org/' + 'a'.repeat(120);
  await withBrowserHost({ mockResponse: async ctx => {
    if (contentText(lastMessage(ctx)!.content).startsWith('<chat>')) return fauxAssistantMessage('Changing **map.ts**.\nVisit ' + link);
    await release.promise;
    return fauxAssistantMessage('Original answer.');
  } }, async host => {
    try {
      await openWorkspace(page, host);
      await send(page, 'Explain this.');
      await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeVisible();
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      await message.fill('/side');
      await page.getByRole('option', { name: /\/side/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Ask' });
      const question = dialog.getByLabel('Question', { exact: true });
      await expect(question).toBeFocused();
      const suggest = dialog.getByRole('button', { name: 'Handover for a new chat' });
      await expect(suggest).toBeVisible();
      await suggest.focus();
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter'); // Holding the key must not submit the suggestion.
      await page.keyboard.up('Enter');
      await expect(question).toBeFocused();
      await expect(question).toBeEditable();
      await expect(question).toHaveValue(/handover.*next step/i);
      await page.keyboard.press('Enter');
      await expect(dialog.getByRole('status').locator('strong')).toHaveText('map.ts');
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      await question.fill('And next?');
      const hold = Promise.withResolvers<void>();
      let requests = 0;
      await page.route('**/side-questions', async route => { requests++; await hold.promise; await route.fulfill({ json: { answer: 'Late reply' } }); });
      const cancelled = page.waitForEvent('requestfailed', request => request.url().endsWith('/side-questions'));
      await question.press('Enter');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await cancelled;
      hold.resolve();
      await page.getByRole('tab', { name: 'Info' }).click();
      await page.getByRole('tab', { name: 'Ask', exact: true }).click();
      await expect(question).toHaveValue('And next?');
      expect(requests).toBe(1);
      await expect(dialog.getByRole('status').locator('strong')).toHaveText('map.ts');
      // The question goes on under another tab and in a closed sidebar. Its answer or error is there on return.
      let reply = Promise.withResolvers<void>(), failed = true;
      await page.unroute('**/side-questions');
      await page.route('**/side-questions', async route => {
        await reply.promise;
        await (failed ? route.fulfill({ status: 503, json: { error: 'The model is busy.' } }) : route.continue());
      });
      await question.press('Enter');
      await page.getByRole('tab', { name: 'Info' }).click();
      reply.resolve();
      await expect(question).toBeHidden();
      await page.getByRole('tab', { name: 'Ask', exact: true }).click();
      await expect(dialog.getByRole('alert')).toHaveText('The model is busy.');
      await expect(question).toHaveValue('And next?');
      reply = Promise.withResolvers<void>();
      failed = false;
      await question.press('Enter');
      await dialog.getByRole('button', { name: 'Close sidebar' }).click();
      await expect(dialog).toBeHidden();
      await message.fill('/side');
      await page.getByRole('option', { name: /\/side/ }).click();
      await expect(dialog.getByRole('status')).toHaveText('Asking…');
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
      await page.getByRole('tab', { name: 'Info' }).click();
      const answered = page.waitForResponse(response => response.url().endsWith('/side-questions'));
      reply.resolve();
      await answered;
      await page.getByRole('tab', { name: 'Ask', exact: true }).click();
      await expect(dialog.getByRole('heading', { name: 'And next?' })).toBeVisible();
      await expect(question).toHaveValue('');
      await expect(dialog.getByRole('alert')).toBeHidden();
      const use = dialog.getByRole('button', { name: 'Use in new chat' });
      await use.press('Enter');
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(host.url + 'chats/new');
      await expect(message).toBeFocused();
      await expect(message).toHaveValue('Background from an earlier chat, for information only:\n\n> Changing **map.ts**.\n> Visit ' + link + '\n\n');
      await expect(page.getByRole('button', { name: /^Runtime settings/ })).toHaveAccessibleName(/web access off/);
      await page.goBack();
      await expect(message).toHaveValue('');
      release.resolve();
      await expect(page.getByText('Original answer.')).toBeVisible();
      await expect(page.locator('article')).toHaveCount(2);
    } finally { release.resolve(); }
  });
});

test('keeps steers across reload and removes one without interrupting the response', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async ctx => {
    const input = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '');
    if (input.includes('Make it shorter.')) return fauxAssistantMessage('Short answer.');
    await release.promise;
    return fauxAssistantMessage('Original answer.');
  } }, async host => {
    try {
      await openWorkspace(page, host);
      await send(page, 'Explain this.');
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      await message.fill('Make it shorter.');
      const steer = page.getByRole('button', { name: 'Steer', exact: true });
      await expect(steer).toBeInViewport({ ratio: 1 });
      await message.press('Enter');
      const queued = page.getByText(/Queued.*Make it shorter\./);
      await expect(queued).toBeVisible();
      await message.fill('Use bullets.');
      await steer.click();
      const extra = page.getByText(/Queued.*Use bullets\./);
      await expect(extra).toBeVisible();
      await expect(message).toHaveValue('');
      // The removal succeeds over HTTP even when updates stall after reload.
      await silenceFirstStream(page);
      await page.reload();
      await expect(extra).toBeVisible();
      await message.fill('Next draft');
      const copied = await captureClipboard(page);
      const copy = page.getByRole('button', { name: 'Copy queued message' }).last();
      await expect(copy).toHaveAccessibleDescription('Queued · Use bullets.');
      await copy.click();
      await expect.poll(copied).toBe('Use bullets.');
      await expect(message).toHaveValue('Next draft');
      await expect(page.getByRole('button', { name: 'Stop response' })).toHaveAccessibleDescription('Stopping discards queued messages.');
      await page.getByRole('button', { name: 'Remove queued message' }).last().click();
      await expect(extra).toHaveCount(0);
      await expect(message).toHaveValue('Next draft');
      await expect(queued).toBeVisible();
      await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeEnabled();
      // Touch devices can direct the click to Send after the pressed Steer button disappears.
      await steer.dispatchEvent('pointerdown');
      release.resolve();
      await expect(page.locator('.markdown')).toHaveText(['Original answer.', 'Short answer.']);
      await expect(page.getByText('Use bullets.', { exact: true })).toHaveCount(0);
      await expect(queued).toHaveCount(0);
      const submit = page.getByRole('button', { name: 'Send', exact: true });
      await expect(submit).toBeEnabled();
      await submit.dispatchEvent('click', { detail: 1 });
      await expect(message).toHaveValue('Next draft');
    } finally { release.resolve(); }
  });
});

test('sends after the reply by button or Alt+Enter and lets another tab remove a waiting message', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async ({ messages }) => {
    await release.promise;
    return fauxAssistantMessage(messages.filter(m => m.role === 'user').length === 1 ? 'First answer.' : 'Second answer.');
  } }, async host => {
    const other = await page.context().newPage();
    try {
      await openWorkspace(page, host);
      await send(page, 'Review the report.');
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      const later = page.getByRole('button', { name: 'Send after this reply' });
      await expect(page.getByRole('button', { name: 'Stop response' })).toBeVisible();
      await expect(later).toBeHidden();
      await message.fill('Draft an email.');
      await expect(later).toBeInViewport({ ratio: 1 });
      await later.click();
      await expect(page.getByText('After this reply · Draft an email.')).toBeVisible();
      await message.fill('Send a copy.');
      await message.press('Alt+Enter');
      const extra = 'After this reply · Send a copy.';
      await expect(page.getByText(extra)).toBeVisible();
      await other.goto(page.url());
      await other.getByRole('button', { name: 'Remove queued message', description: extra }).click();
      await expect(page.getByText(extra)).toHaveCount(0);
      release.resolve();
      await expect(page.locator('.markdown')).toHaveText(['First answer.', 'Second answer.']);
      await expect(page.getByText('Draft an email.', { exact: true })).toBeVisible();
    } finally { release.resolve(); await other.close(); }
  });
});

test('marks an interrupted answer after a follow-up and reload', async ({ page }) => {
  let attempt = 0;
  await withBrowserHost({ mockResponse: () => ++attempt === 1
    ? fauxAssistantMessage('First words', { stopReason: 'error', errorMessage: 'Prompt is too long' })
    : fauxAssistantMessage('Complete answer.')
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Explain this.');
    await expect(page.locator('.markdown')).toHaveText('First words');
    await send(page, 'Try again.');
    await expect(page.getByText('Complete answer.')).toBeVisible();
    await page.reload();
    const replies = page.locator('article:not(.user)');
    await expect(replies.locator('.markdown')).toHaveText(['First words', 'Complete answer.']);
    await expect(replies.first().getByText('Response incomplete.')).toBeVisible();
    await expect(replies.last().getByText('Response incomplete.')).toHaveCount(0);
  });
});

test('offers another try when a request fails before any text and names an empty reply', async ({ page }) => {
  let replies = 0;
  await withBrowserHost({ mockResponse: () => ++replies === 1
    ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429: private-provider-diagnostic' })
    : replies === 2 ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: private-provider-diagnostic' }) : fauxAssistantMessage('')
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Check the log.');
    await expect(page.getByRole('alert')).toHaveText('The provider rejected the credentials. Check its API key or sign-in, or choose another model.');
    // The attempt that Pilot repeated leaves no row of its own.
    await expect(page.getByText('Response incomplete.')).toHaveCount(1);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('The model stopped before its answer. Pilot asked it to finish.')).toBeVisible();
    await expect(page.getByText('The model finished without a reply.')).toHaveCount(1);
    await expect(page.locator('footer').getByRole('status')).toHaveText('No reply from the model');
    await expect(page.getByRole('button', { name: 'Resume response' })).toBeVisible();
    await expect(page.locator('article.user')).toHaveCount(2);
    await expect(page.getByText(/reached its turn limit/)).toHaveCount(0);
  });
});

test('shows steering that a failed reply did not read and sends it with Resume', async ({ page }) => {
  const fail = Promise.withResolvers<void>();
  let replies = 0;
  await withBrowserHost({ mockResponse: async () => {
    if (++replies > 1) return fauxAssistantMessage('Done.');
    await fail.promise;
    return fauxAssistantMessage('Partial', { stopReason: 'error', errorMessage: 'terminated' });
  } }, async host => {
    try {
      await openWorkspace(page, host);
      await send(page, 'Deploy it.');
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      const steer = async (text: string) => {
        await message.fill(text);
        await page.getByRole('button', { name: 'Steer', exact: true }).click();
        await expect(page.getByText('Queued · ' + text)).toBeVisible();
      };
      await steer('Dismiss this.');
      await page.route('**/conversations/*/messages', async route => route.fulfill({ response: await route.fetch(), json: {} }), { times: 1 });
      await steer('Only touch staging.');
      await expect(page.getByText(/Delivery is unconfirmed/)).toBeVisible();
      fail.resolve();
      const lost = page.getByText(/^Not delivered · /);
      await expect(lost).toHaveText(['Not delivered · Dismiss this.', 'Not delivered · Only touch staging.']);
      await expect(page.getByText('Resume response includes undelivered messages.')).toBeVisible();
      await page.getByRole('button', { name: 'Remove undelivered message' }).first().click();
      await expect(lost).toHaveCount(1);
      await page.reload();
      await page.getByRole('button', { name: 'Resume response' }).click();
      await expect(page.getByText('Done.', { exact: true })).toBeVisible();
      await expect(lost).toHaveCount(0);
      await expect(page.locator('article.user').last()).toContainText('Only touch staging.');
      const submit = page.getByRole('button', { name: 'Send', exact: true });
      await submit.click();
      const notice = page.getByText(/This message is no longer queued/);
      await expect(notice).toBeVisible();
      await message.press('End');
      await message.press('x');
      await expect(notice).toHaveCount(0);
      await message.press('Control+z');
      await expect(notice).toBeVisible();
      await message.press('Control+a');
      await message.press('Backspace');
      await expect(notice).toHaveCount(0);
      await message.press('Control+z');
      await expect(notice).toBeVisible();
      await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
        name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('Details')
      });
      await expect(notice).toHaveCount(0);
      await page.route('**/conversations/*/messages', route => route.fulfill({ status: 429, json: { error: 'Busy' } }), { times: 1 });
      await submit.click();
      await expect(page.getByRole('alert')).toHaveText('Busy');
      await page.getByRole('button', { name: 'Remove note.txt' }).click();
      await expect(notice).toBeVisible();
      let prompt = '';
      page.once('dialog', dialog => { prompt = dialog.message(); return dialog.dismiss(); });
      await submit.click();
      expect(prompt).toContain('Send a new copy?');
      await expect(message).toHaveValue('Only touch staging.');
      page.once('dialog', dialog => dialog.accept());
      await submit.click();
      await expect(page.locator('article.user')).toHaveCount(3);
    } finally { fail.resolve(); }
  });
});

for (const mode of ['blocking', 'background']) {
  test(`restores ${mode} summary activity on reload and clears it when the task ends`, async ({ page }) => {
    const blocking = mode === 'blocking';
    const setup = defineExtension({ name: 'test.compaction', tools: [defineTool({
      name: 'prepare_summary', description: 'Set summary thresholds for this test.', parameters: obj({}),
      async execute(_args, api, ctx) {
        await api.commit(tx => configure(tx, api.conversationId, { compaction: {
          keepRecentTokens: 1, reserveTokens: blocking ? 128000 : 16384, backgroundTokens: 128000
        } }), ctx);
        return {};
      }
    })] });
    const release = Promise.withResolvers<void>();
    await withBrowserHost({
      extensions: [setup], agent: { instructions: '' },
      mockResponse: async ctx => {
        if (getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) {
          await release.promise;
          return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: private-provider-diagnostic' });
        }
        return ctx.messages.some(msg => msg.role === 'toolResult') ? fauxAssistantMessage('Here is the answer.')
          : fauxAssistantMessage(fauxToolCall('prepare_summary', {}), { stopReason: 'toolUse' });
      }
    }, async host => {
      try {
        await openWorkspace(page, host);
        await send(page, 'Continue.');
        const activity = page.getByText(blocking ? 'Summarizing earlier messages…' : 'Summarizing earlier messages in the background…', { exact: true });
        await expect(activity).toBeVisible();
        await page.reload();
        await expect(activity).toBeVisible();
        if (blocking) {
          await expect(page.getByText('Waiting for response…')).toHaveCount(0);
          await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeEnabled();
        } else {
          await expect(page.getByText('Here is the answer.')).toBeVisible();
          await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Another request');
          await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
        }
        release.resolve();
        await expect(activity).toHaveCount(0);
        if (blocking) await expect(page.getByRole('alert')).toHaveText('Earlier messages could not be summarized. Try again or choose another model.');
        else await expect(page.getByRole('alert')).toHaveCount(0);
        await page.setViewportSize({ width: 930, height: 360 });
        await page.getByRole('button', { name: /^Context window, .*last compaction failed/ }).click();
        const panel = page.getByRole('dialog', { name: 'Info' });
        await expect(panel).toBeInViewport({ ratio: 1 });
        await expect(panel.getByRole('button', { name: 'Close sidebar' })).toBeInViewport({ ratio: 1 });
        await expect(panel.getByText('Last compaction failure')).toBeVisible();
        await expect(panel.getByText(/The provider rejected the credentials/)).toBeVisible();
        await expect(page.getByText(/private-provider-diagnostic/)).toHaveCount(0);
      } finally { release.resolve(); }
    });
  });
}

test('shows the scheduled provider retry and clears it while the next attempt is running', async ({ page }) => {
  const fail = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  await withBrowserHost({ mockResponse: async () => {
    if (++calls === 1) {
      await fail.promise;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429: private-provider-diagnostic' });
    }
    await finish.promise;
    return fauxAssistantMessage('Recovered.');
  } }, async host => {
    try {
      await openWorkspace(page, host);
      await send(page, 'Continue.');
      await expect(page.getByText('Waiting for response…')).toBeVisible();
      const retry = page.getByRole('timer').filter({ hasText: 'Retrying the model request' });
      const backoff = expect(retry).toContainText('(attempt 2). The provider received too many requests.');
      fail.resolve();
      await backoff;
      await expect(retry).toHaveCount(0);
      await expect(page.getByText('Waiting for response…')).toBeVisible();
      finish.resolve();
      await expect(page.getByText('Recovered.', { exact: true })).toBeVisible();
      await expect(page.getByText(/private-provider-diagnostic/)).toHaveCount(0);
    } finally { fail.resolve(); finish.resolve(); }
  });
});
