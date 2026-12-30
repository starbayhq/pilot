import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { planExtension } from '@starbayhq/pilot-core/plan';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace, send } from './actions.ts';

test('shows where the plan stands above the message box and all of it in Tasks', async ({ page, isMobile }) => {
  const steps = ['Find the cause', 'Correct the setup', 'Run the specs'];
  const update = (at: number, explanation?: string) => fauxAssistantMessage([fauxToolCall('update_plan', { ...(explanation && { explanation }),
    steps: steps.map((step, i) => ({ step, status: i < at ? 'completed' : i === at ? 'in_progress' : 'pending' })) })], { stopReason: 'toolUse' });
  const gates = [0, 1].map(() => Promise.withResolvers<void>());
  let requests = 0;
  await withBrowserHost({ extensions: [planExtension], mockResponse: async () => {
    switch (++requests) {
      case 1: return update(0);
      case 2: await gates[0].promise; return update(1, 'The specs share one database.');
      case 3: return fauxAssistantMessage('I need the database password first.');
      case 4: return update(3);
      case 5: await gates[1].promise; return fauxAssistantMessage('All specs pass.');
      default: return fauxAssistantMessage('Done.');
    }
  } }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Fix the specs.');
    const line = page.locator('.plan-line');
    await expect(line).toHaveText(/Step 1 of 3\s*Find the cause/);
    // The plan is not a step of its own.
    await expect(page.locator('.activity-line')).toHaveCount(0);
    if (isMobile) expect((await line.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const plan = page.getByRole('tabpanel', { name: 'Tasks' }).getByRole('region', { name: 'Plan' });
    await line.click();
    await expect(plan.getByRole('listitem').first()).toHaveText(/Find the cause\s*In progress/);
    await page.getByRole('button', { name: 'Close sidebar' }).click();
    gates[0].resolve();
    await expect(page.getByText('I need the database password first.')).toBeVisible();
    await expect(line).toHaveText(/Stopped at step 2 of 3\s*Correct the setup/);

    await line.click();
    await expect(plan.getByRole('heading')).toHaveText(/Plan\s*1 of 3 done/);
    await expect(plan.getByText('The specs share one database.')).toBeVisible();
    await expect(plan.getByRole('listitem')).toHaveText([/Find the cause\s*Completed/, /Correct the setup\s*Stopped here/, /Run the specs\s*Pending/]);
    await expect(plan.locator('[aria-current="step"]')).toContainText('Correct the setup');
    await page.getByRole('button', { name: 'Close sidebar' }).click();
    await expect(line).toBeFocused();
    await page.reload();
    await expect(line).toContainText('Stopped at step 2 of 3');

    await send(page, 'Use the test password.');
    await expect(line).toHaveText(/All 3 steps done/);
    gates[1].resolve();
    await expect(page.getByText('All specs pass.')).toBeVisible();
    await expect(line).toHaveCount(0);
  });
});
