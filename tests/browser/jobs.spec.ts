import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { RuntimeOptions } from '@starbayhq/pilot-core';
import type { ProjectChanges } from '@starbayhq/pilot-core/contracts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { authenticate, openWorkspace } from './actions.ts';

const run = (command: string) => fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' });
const say = (text: string) => fauxAssistantMessage(text);

/** A project on this computer, where the check passes once the command "fix" ran. */
function project(replies: (ReturnType<typeof run> | Promise<ReturnType<typeof run>>)[]) {
  const calls: string[] = [];
  const extension = defineExtension({ name: 'pilot.bash', tools: [defineTool({
    name: 'bash', description: 'Run a command.', parameters: obj({ command: str() }), replay: 'unsafe',
    async execute({ command }) {
      calls.push(command);
      return { isError: command !== 'fix' && !calls.includes('fix'), output: [{ type: 'text', text: 'Output.' }] };
    }
  })] });
  const changed = (path: string): ProjectChanges => ({ files: [{ path, plus: 1, minus: 0, binary: false, lines: [[0, 1, '+export const fixed = true;']] }], omitted: false });
  const local = { scope: 'local', projects: [{ id: 'app', directory: '/projects/app', scope: 'local-app' }], changes: async () => changed('uncommitted.ts'),
    replies: { begin: async () => {}, end: async () => {}, changes: async ({ id }: { id?: string }) => changed(id ? 'fixed.ts' : 'earlier.ts'), undo: async () => undefined } };
  let requests = 0;
  const options: Omit<RuntimeOptions, 'dataDir'> = {
    extensions: [extension], agent: { model: 'faux/faux-1', instructions: '' },
    workspaceApproval: { scope: 'local', extensions: [extension.name], locations: {
      settings: () => ({ revision: 1, enabled: ['local'], defaultLocation: 'local', locations: [{ id: 'local', projects: ['app'] }] }),
      binding: id => id === 'local' ? local : undefined,
      save: async () => { throw new Error('Unexpected settings write.'); }
    } },
    mockResponse: () => replies[requests++] ?? say('Nothing more to do.')
  };
  return { calls, options };
}

test('hands over a job, keeps at it until the check passes, and offers the changes for review', async ({ page }) => {
  const gate = Promise.withResolvers<ReturnType<typeof run>>();
  const { calls, options } = project([run('npm test'), say('All good.'), gate.promise, run('npm test'), say('Fixed the parser.'), say('You’re welcome.')]);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('Fix the failing test.');
    await page.getByRole('button', { name: 'Hand over as a job' }).click();
    const setup = page.getByRole('group', { name: 'Hand over a job' });
    const check = setup.getByRole('textbox', { name: 'Done when this command succeeds' }), start = page.getByRole('button', { name: 'Start job' });
    await expect(check).toBeFocused();
    await expect(start).toBeDisabled();
    await check.fill('npm test');
    await setup.getByRole('combobox', { name: 'Time limit' }).selectOption('12 hours');
    await setup.getByRole('combobox', { name: 'Cost limit' }).selectOption('$5');
    await setup.getByRole('checkbox', { name: /without asking/ }).check();
    if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/job-setup.png' });
    await start.click();

    const line = page.locator('.job-line');
    await expect(line).toContainText(/Job · ends by .*npm test/);
    await expect(setup).toHaveCount(0);
    await expect(page.getByText('The check has not passed yet. Pilot keeps working.')).toBeVisible();
    gate.resolve(run('fix'));
    await expect(page.getByText('Fixed the parser.')).toBeVisible();
    await expect(line).toContainText('Job done · check passed · under a minute');
    if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/job-done.png' });
    expect(calls).toEqual(['npm test', 'fix', 'npm test']);
    await line.getByRole('button', { name: 'Review changes' }).click();
    const panel = page.getByRole('tabpanel', { name: 'Changes' });
    await expect(panel.getByRole('combobox')).toHaveValue('reply');
    await expect(panel.locator('summary.activity-heading')).toHaveText([/fixed\.ts/]);
    await panel.getByRole('combobox').selectOption('chat');
    await expect(panel.locator('summary.activity-heading')).toHaveText([/earlier\.ts/]);
    await line.getByRole('button', { name: 'Review changes' }).click();
    await expect(panel.getByRole('combobox')).toHaveValue('reply');
    await expect(panel.locator('summary.activity-heading')).toHaveText([/fixed\.ts/]);

    // The next job in this project starts with the same check, but it asks for trust again.
    await message.fill('/job');
    await message.press('Enter');
    await expect(check).toHaveValue('npm test');
    await expect(setup.getByRole('combobox', { name: 'Time limit' })).toHaveValue('720');
    await expect(setup.getByRole('combobox', { name: 'Cost limit' })).toHaveValue('5');
    await expect(setup.getByRole('checkbox')).not.toBeChecked();
    await page.reload();
    await expect(check).toHaveValue('npm test');
    await setup.getByRole('button', { name: 'Send as an ordinary message' }).click();
    await expect(setup).toHaveCount(0);
    await message.fill('Thanks.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('You’re welcome.')).toBeVisible();
    await expect(line).toHaveCount(0);
  });
});

test('asks for a project first, and for no trust where the chat already has it', async ({ page }) => {
  const { options } = project([say('Nothing to do.'), run('fix'), say('Fixed.')]);
  const gate = Promise.withResolvers<void>();
  const { mockResponse } = options;
  let requests = 0;
  await withBrowserHost({ ...options, mockResponse: async (...args) => {
    if (++requests === 1) await gate.promise;
    return mockResponse!(...args);
  } }, async host => {
    const api = await authenticate(page.request, host);
    const headers = { Origin: new URL(api).origin };
    const chats = await Promise.all([{ location: 'none' }, { location: 'local', project: 'app', yolo: true }].map(async data =>
      (await (await page.request.post(api + '/conversations', { headers, data })).json() as { id: string }).id));
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    const setup = page.getByRole('group', { name: 'Hand over a job' }), start = page.getByRole('button', { name: 'Start job' });
    async function prepare(id: string) {
      await page.goto(host.url + 'chats/' + id);
      await message.fill('/job');
      await message.press('Enter');
      await setup.getByRole('textbox').fill('npm test');
      await message.fill('Fix it.');
    }
    await prepare(chats[0]);
    await expect(setup.getByRole('status')).toHaveText('Choose a project first. A job needs one to run its command.');
    await expect(start).toBeDisabled();

    await prepare(chats[1]);
    await expect(setup.getByRole('checkbox')).toHaveCount(0);
    await expect(start).toBeEnabled();
    // Another tab sends a message meanwhile. The draft waits for its reply.
    await expect(await page.request.post(`${api}/conversations/${chats[1]}/messages`, { headers, data: { text: 'Hello.', requestId: 'other-tab' } })).toBeOK();
    await expect(setup.getByRole('status')).toHaveText('You can start the job once this response finishes.');
    await expect(page.getByRole('button', { name: 'Steer' })).toBeDisabled();
    gate.resolve();
    await start.click();
    await expect(page.locator('.job-line')).toContainText('Job not done · check not passed');
  });
});

test('pauses a job at a usage limit, and lets the owner end it or go on at once', async ({ page }) => {
  const limit = fauxAssistantMessage([], { stopReason: 'error', errorMessage: '429 subscription_sharing_usage_limit_exceeded' });
  const { calls, options } = project([limit, limit, run('fix'), run('npm test'), say('Fixed the parser.')]);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Fix the failing test.');
    await page.getByRole('button', { name: 'Hand over as a job' }).click();
    const setup = page.getByRole('group', { name: 'Hand over a job' });
    await setup.getByRole('textbox', { name: 'Done when this command succeeds' }).fill('npm test');
    await setup.getByRole('checkbox', { name: /without asking/ }).check();
    await page.getByRole('button', { name: 'Start job' }).click();

    const line = page.locator('.job-line'), resume = page.getByRole('button', { name: 'Try again' });
    await expect(line).toContainText('Job paused · tries again at');
    await expect(page.getByText('The provider’s usage limit was reached.')).toBeVisible();
    await resume.click();
    await expect(page.getByText('Try again', { exact: true }).and(page.locator('article *'))).toHaveCount(1);
    await expect(line).toContainText('Job paused · tries again at');
    await line.getByRole('button', { name: 'Stop trying' }).click();
    await expect(line).toContainText('Job stopped · check not passed');
    await expect(line.getByRole('button', { name: 'Stop trying' })).toHaveCount(0);
    await resume.click();
    await expect(line).toContainText('Job done · check passed');
    expect(calls).toEqual(['fix', 'npm test']);
  });
});
