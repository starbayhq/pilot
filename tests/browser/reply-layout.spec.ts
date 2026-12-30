import { expect, type Locator } from '@playwright/test';
import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
import { captureClipboard, openWorkspace, refreshSnapshot, streamSnapshot } from './actions.ts';
import { test } from './harness.ts';

test('reads as one reply: one name, one column, and controls only where they belong', async ({ page, harness, message, isMobile }) => {
  await openWorkspace(page, harness);
  const response = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title: 'Fix CI' } });
  const chat: ConversationSnapshot = await response.json();
  const call = (id: string, description: string) => ({ id, name: 'bash', arguments: JSON.stringify({ command: 'x', description }) });
  const timestamp = Date.now();
  chat.status = 'running';
  chat.plan = { steps: [{ step: 'Fix lint', status: 'in_progress' }] };
  chat.messages = [
    { id: '10.0', role: 'user', text: 'Please check CI', timestamp },
    { id: '11.0', role: 'assistant', text: 'I’ll check the run.', timestamp, calls: [call('a', 'List checks')] },
    { id: '12.0', role: 'tool', name: 'bash', callId: 'a', text: 'ok', durationMs: 5000 },
    { id: '13.0', role: 'assistant', text: 'Lint is red.', timestamp, calls: [call('b', 'Run lint')] },
    { id: '14.0', role: 'tool', name: 'bash', callId: 'b', text: 'ok', durationMs: 3000 }
  ];
  await streamSnapshot(page, chat);
  await page.goto(harness.url + '/chats/' + chat.id);
  const entry = (id: string) => page.locator(`[data-message-id="${id}"]`);
  const waiting = page.getByText('Waiting for response…');
  await expect(waiting).toBeVisible();
  // The logo marks where the reply starts. Every part keeps a heading for screen readers.
  await expect(page.locator('.thread .brand-mark').filter({ visible: true }).and(page.locator('article:not(.continued) *'))).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Pilot' })).toHaveCount(2);
  const composer = page.locator('[data-pilot-region="composer"]');
  const edges = async (item: Locator) => { const box = (await item.boundingBox())!; return [box.x, box.x + box.width].map(Math.round); };
  const column = await edges(composer);
  for (const item of [entry('11.0').locator('.markdown'), entry('13.0').locator('.markdown'), ...await page.locator('.activity').all(), page.locator('.plan-line')])
    expect(await edges(item)).toEqual(column);
  expect((await edges(waiting))[0]).toBe(column[0]);
  // The gaps above and below a line of steps match.
  const [first, steps, next] = await Promise.all([entry('11.0'), page.locator('.activity').first(), entry('13.0')].map(async item => (await item.boundingBox())!));
  expect(Math.abs((steps.y - first.y - first.height) - (next.y - steps.y - steps.height))).toBeLessThan(2);

  // A note on the way keeps its controls, out of sight until they are wanted.
  const copied = await captureClipboard(page), actions = entry('13.0').locator('.actions');
  await message.focus();
  await page.mouse.move(0, 0);
  if (isMobile) {
    expect((await actions.boundingBox())!.height).toBeLessThan(2);
    await entry('13.0').locator('.markdown').tap();
  } else {
    await expect(actions).toHaveCSS('opacity', '0');
    await entry('13.0').hover();
    await expect(actions).toHaveCSS('opacity', '1');
  }
  // They cover neither the note nor the steps below it.
  const box = async (item: Locator) => (await item.boundingBox())!;
  const copy = actions.getByRole('button', { name: 'Copy Markdown' });
  const note = await box(entry('13.0').locator('.markdown')), button = await box(copy.locator('svg')), below = await box(page.locator('.activity').last());
  expect(button.y).toBeGreaterThanOrEqual(note.y + note.height - 1);
  expect(button.y + button.height).toBeLessThanOrEqual(below.y);
  await (isMobile ? copy.tap() : copy.click());
  await expect.poll(copied).toBe('Lint is red.');

  // A reply that ends here has no other text, so this is the answer and shows its controls.
  chat.status = 'idle';
  await refreshSnapshot(page);
  await message.focus();
  await page.mouse.move(0, 0);
  await expect(entry('13.0')).not.toHaveClass(/interim/);
  await expect(entry('11.0')).toHaveClass(/interim/);
  await expect(actions).toHaveCSS('opacity', '1');
  expect((await actions.boundingBox())!.height).toBeGreaterThan(15);

  chat.messages.push({ id: '15.0', role: 'assistant', text: 'Lint passes.', timestamp }, { id: '16.0', role: 'user', text: 'Thanks', timestamp },
    { id: '17.0', role: 'assistant', text: 'Glad to help.', timestamp });
  await refreshSnapshot(page);
  await expect(entry('17.0')).toBeVisible();
  await expect(entry('15.0')).toHaveClass(/continued/);
  await expect(entry('17.0')).not.toHaveClass(/continued/);
  await expect(entry('17.0').getByRole('button', { name: 'Copy Markdown' })).toBeInViewport({ ratio: 1 });
});
