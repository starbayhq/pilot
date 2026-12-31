import { openWorkspace, send } from './actions.ts';
import { expect, test } from '@playwright/test';
import { lastMessage } from '../faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

test('shows why one parallel task failed and cancels only the chosen task', async ({ page, isMobile }) => {
  const started = new Set<string>();
  const release = Promise.withResolvers<void>();
  const extension = defineExtension({ name: 'test.parallel', tools: [defineTool({
    name: 'research', description: 'Research a topic in the fixture.', parameters: obj({ topic: str() }),
    async execute({ topic }, _api, ctx) {
      started.add(topic);
      await Promise.race([release.promise, new Promise<void>(resolve => {
        if (ctx.abortSignal?.aborted) resolve();
        else ctx.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
      })]);
      return { output: [{ type: 'text', text: topic + ' researched.' }] };
    }
  })] });
  try {
    await withBrowserHost({ extensions: [extension], maxConcurrentRuns: 3, mockResponse: ctx => {
      const task = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '').replace(/^<pilot_request_time>[\s\S]*?<\/pilot_request_time>\s*/, '');
      const answered = lastMessage(ctx)?.role === 'toolResult';
      if (task === 'Check insurance') return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '402: quota exceeded' });
      if (task === 'Compare pricing' || task === 'Check availability') {
        return answered ? fauxAssistantMessage(task + ' is finished.')
          : fauxAssistantMessage(fauxToolCall('research', { topic: task }), { stopReason: 'toolUse' });
      }
      if (task.startsWith('Also')) return fauxAssistantMessage('Noted.');
      return answered ? fauxAssistantMessage('I can keep working while both tasks run.')
        : fauxAssistantMessage([
          fauxToolCall('delegate', { task: 'Compare pricing' }),
          fauxToolCall('delegate', { task: 'Check availability' }),
          fauxToolCall('delegate', { task: 'Check insurance' })
        ], { stopReason: 'toolUse' });
    } }, async host => {
      await openWorkspace(page, host);
      await send(page, 'Research both options.');
      await expect(page.getByText('I can keep working while both tasks run.', { exact: true })).toBeVisible();
      await expect.poll(() => started.size).toBe(2);
      const first = page.getByRole('button', { name: /Compare pricing transcript/ });
      const second = page.getByRole('button', { name: /Check availability transcript/ });
      await expect(first).toContainText('running');
      await expect(second).toContainText('running');
      await expect(page.locator('.delegation')).toHaveCount(3);
      await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
      await page.clock.setFixedTime(Date.now() + 125_000);
      await page.reload();
      await expect(first).toContainText('running');
      await expect(second).toContainText('running');
      const failed = page.getByRole('button', { name: /Check insurance transcript/ });
      await expect(failed).toContainText('failed');
      await failed.click();
      await expect(page.getByRole('region', { name: 'Check insurance transcript' })).toContainText('The provider’s usage limit was reached.');
      const tasks = page.getByRole('tabpanel', { name: 'Tasks' });
      if (isMobile) await page.goBack();
      else await page.getByRole('button', { name: /Back/ }).click();
      if (isMobile) {
        await expect(failed).toBeFocused();
        await page.getByRole('button', { name: 'Show sidebar' }).click();
      }
      await expect(tasks.getByRole('button', { name: /Compare pricing transcript/ })).toContainText('running · 2 min');
      const cancel = tasks.getByRole('button', { name: 'Cancel task: Compare pricing', exact: true });
      if (isMobile) expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await cancel.click();
      await expect(tasks.getByRole('button', { name: /Compare pricing transcript/ })).toContainText('stopped');
      await page.getByRole('button', { name: 'Close sidebar' }).click();
      await expect(first).toContainText('stopped');
      await expect(second).toContainText('running');
      await expect(page.getByRole('button', { name: 'Cancel task: Compare pricing', exact: true })).toHaveCount(0);
      // A finished task stays below its turn, and what follows goes below it.
      const order = () => page.locator('.thread > :is(article, .delegation)').evaluateAll(rows =>
        rows.flatMap(row => /Compare pricing|Check availability|Research|Also \w+/.exec(row.textContent)?.[0] ?? []));
      await send(page, 'Also flights.');
      await expect.poll(order).toEqual(['Research', 'Compare pricing', 'Also flights', 'Check availability']);
      release.resolve();
      await expect(page.getByText('Delegated task “Check availability” finished.', { exact: true })).toBeVisible();
      await expect(second).toHaveCount(0);
      await page.getByRole('button', { name: 'Show sidebar' }).click();
      const completed = tasks.getByRole('button', { name: /Check availability transcript/ });
      await expect(completed.locator('.delegate-status')).toHaveText('completed');
      await completed.click();
      const transcript = page.getByRole('region', { name: 'Check availability transcript' });
      await expect(transcript.getByText('Check availability is finished.', { exact: true })).toBeVisible();
      const opened = await transcript.elementHandle();
      if (!isMobile) {
        await send(page, 'Also trains.');
        await expect.poll(order).toEqual(['Research', 'Compare pricing', 'Also flights', 'Check availability', 'Also trains']);
        expect(await opened!.evaluate(element => element.isConnected)).toBe(true);
      }
      if (isMobile) await page.goBack();
      else await page.getByRole('button', { name: /Back/ }).click();
      await expect(completed).toBeFocused();
      if (isMobile) {
        // Back from the transcript restores focus before the browser restores the sidebar entry.
        await page.waitForFunction(() => history.state?.sheet);
        await page.goBack();
        await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeFocused();
      }
      await expect(page.locator('.delegation')).toHaveCount(2);
    });
  } finally { release.resolve(); }
});
