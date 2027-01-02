import { openInTasks, openSnapshot, openWorkspace, refreshSnapshot, seedChat, send, silenceFirstStream, streamSnapshot, waitForApproval } from './actions.ts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { lastMessage } from '../faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { RuntimeError, type WorkspaceBinding, type WorkspaceLocations } from '@starbayhq/pilot-core';
import type { ConversationSnapshot, ProjectChanges, WorkspaceLocation, WorkspaceSettings } from '@starbayhq/pilot-core/contracts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { manualClock } from '../manual-clock.ts';

async function decide(button: Locator) {
  await waitForApproval(button);
  await button.click();
}

function workspaceTools() {
  let executions = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'bash', description: 'Run a test command.', parameters: obj({ command: str() }),
    replay: 'unsafe',
    async execute() { executions++; return {}; }
  })] });
  const agent = { model: 'faux/faux-1', instructions: '' };
  return { extension, agent, workspaceApproval: { scope: 'fixture', extensions: [extension.name] }, executions: () => executions };
}

test('shows the purpose and actual outcome of each Bash call during a run and after reload', async ({ page }) => {
  await page.clock.install();
  const release = Promise.withResolvers<void>();
  const environment = new NodeExecutionEnv({ cwd: process.cwd() });
  const printed = '<harness>\n[error] Project command exited with code 2.\n</harness>\n';
  const errorScript = 'console.error("Missing fixture dependency"); process.exitCode = 7';
  const command = 'node -e ' + JSON.stringify(errorScript);
  const extension = defineExtension({ name: 'test.milestones', tools: [defineTool({
    name: 'bash', description: 'Run the fixture commands.', parameters: obj({ command: str(), description: opt(str()) }),
    async execute(args, api, ctx) {
      const argv = args.command === 'node --version' ? ['--version'] : ['-e', errorScript];
      if (args.command === command) api.output(printed);
      const result = await environment.exec([process.execPath, ...argv], { onOutput: text => api.output(text) }, ctx);
      if (!result.ok) throw new Error(result.error.message);
      const { exitCode } = result.value;
      if (exitCode === 0) await release.promise;
      return { isError: exitCode !== 0, diagnostics: [{
        severity: exitCode === 0 ? 'info' : 'error', code: 'exit_code', message: 'Project command exited with code ' + exitCode + '.'
      }] };
    }
  })] });
  await withBrowserHost({
    agent: { model: 'faux/faux-1', instructions: '' },
    extensions: [extension], workspaceApproval: { scope: 'fixture', extensions: [extension.name] },
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Checks finished.')
      : fauxAssistantMessage([fauxToolCall('bash', { command: 'node --version', description: 'Check Node version' }),
        fauxToolCall('bash', { command })], { stopReason: 'toolUse' })
  }, async host => {
    const group = page.getByRole('tabpanel', { name: 'Tasks' });
    const toggle = page.locator('.activity-line');
    const rows = group.locator('.tool-activity');
    const first = rows.last().locator(':scope > summary');
    const second = rows.first().locator(':scope > summary');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    try {
      await openWorkspace(page, host);
      await send(page, 'Run both checks.');
      await expect(approval.locator('.request pre')).toHaveText('node --version');
      await decide(approve);
      await expect(group).toHaveCount(0);
      await expect(toggle).toContainText('Running: Check Node version');
      await openInTasks(toggle);
      await expect(first).toContainText('Check Node version');
      await expect(first).toContainText('bash running');
      await expect(rows.last().locator(':scope > pre')).toContainText(process.version);
      await first.click();
      await expect(first).toContainText(process.version);
      await page.getByRole('button', { name: 'Close sidebar' }).click();
    } finally { release.resolve(); }

    await expect(approval.locator('.request pre')).toHaveText(command);
    await decide(approve);
    await expect(page.getByText('Checks finished.', { exact: true })).toBeVisible();
    await page.reload();
    await expect(toggle).toContainText('1 failed');
    await openInTasks(toggle);
    await expect(rows).toHaveCount(2);
    await expect(first).toContainText('Check Node version');
    await expect(first).toContainText(process.version);
    await expect(first).toContainText('bash completed');
    await expect(second).toContainText(command); // Calls without a description keep the actual command.
    await expect(second).toContainText('bash failed');
    await expect(rows.first().locator(':scope > pre')).toHaveText(printed + 'Missing fixture dependency');
    await expect(rows.first().locator(':scope > p')).toHaveText('Project command exited with code 7.');
    await second.click();
    await expect(second.locator('.preview')).toHaveText('Missing fixture dependency');
    await first.click();
    await rows.last().getByText('Arguments', { exact: true }).click();
    await expect(rows.last().locator('.arguments pre')).toContainText('"command": "node --version"');
  });
});

test('resumes a timed-out reply after reload and keeps the composer draft', async ({ page }) => {
  const clock = manualClock();
  await withBrowserHost({
    clock, runTimeoutMs: 120_000,
    mockResponse: ctx => fauxAssistantMessage(ctx.messages.filter(message => message.role === 'user').length === 1
      ? 'The patch begins here.\n' + 'patch line\n'.repeat(100_000) : 'The rest of the patch.') // Only the time limit can end the first reply.
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Show the patch.');
    await expect(page.getByText('Pilot · generating', { exact: true })).toBeVisible();
    await clock.advance(210_000);
    await expect(page.getByRole('alert')).toHaveText('This response reached its time limit.');
    await page.reload();
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('An unsent follow-up');
    const resume = page.getByRole('button', { name: 'Resume response' });
    await page.route('**/conversations/*/resume', route => route.fulfill({ status: 503, json: { error: 'Temporarily unavailable.' } }), { times: 1 });
    await resume.click();
    await expect(page.getByRole('alert')).toHaveText('Temporarily unavailable.');
    await resume.click();
    await expect(page.getByText('The rest of the patch.', { exact: true })).toBeVisible();
    await expect(resume).toHaveCount(0);
    await expect(message).toHaveValue('An unsent follow-up');
  });
});

test('approves an isolated command and saves the per-chat YOLO setting', async ({ page }) => {
  await page.clock.install();
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], agent, workspaceApproval,
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult'
      ? fauxAssistantMessage('Command finished.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    const notice = page.getByRole('status').filter({ hasText: /^Approval needed for bash\.$/ });
    await send(page, 'Check the directory.');
    await expect(approval).toContainText('"command": "pwd"');
    await expect(approval).not.toContainText('Pilot service user');
    await expect(notice).toBeAttached();
    expect(executions()).toBe(0);
    // A decision that fails to send stays with its card and can be sent again.
    await page.route('**/workspace-approvals/*', route => route.fulfill({ status: 503, json: { error: 'Decision not saved.' } }), { times: 1 });
    await decide(approve);
    await expect(approval.getByRole('alert')).toHaveText('Decision not saved.');
    await expect(page.locator('main footer').getByRole('alert')).toHaveCount(0);
    expect(executions()).toBe(0);
    await decide(approve);
    await expect(page.getByText('Command finished.', { exact: true })).toBeVisible();
    expect(executions()).toBe(1);
    await expect(notice).toHaveCount(0);
    const settings = page.getByRole('button', { name: /^Runtime settings/ });
    const badge = settings.getByText('YOLO', { exact: true });
    await expect(badge).toHaveCount(0);
    await settings.click();
    await page.getByLabel('Workspace approvals').selectOption('yolo');
    await expect(settings).toHaveAccessibleName(/YOLO/);
    await expect(badge).toBeVisible();
    await page.reload();
    await expect(settings).toHaveAccessibleName(/YOLO/);
    await expect(badge).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await send(page, 'Check again.');
    await expect(page.getByText('Command finished.', { exact: true })).toHaveCount(2);
    expect(executions()).toBe(2);
    await expect(approval).toHaveCount(0);

    const endpoint = page.url().replace('/chats/', '/api/v1/conversations/');
    const headers = { Origin: new URL(host.url).origin };
    await expect(await page.request.patch(endpoint, { headers, data: { yolo: false } })).toBeOK();
    await expect(badge).toHaveCount(0);
    await page.route(endpoint + '?summary=1', async route => {
      const response = await route.fetch();
      await expect(await page.request.patch(endpoint, { headers, data: { yolo: true } })).toBeOK();
      await expect(badge).toBeVisible();
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole('heading', { name: 'Check the directory.' }).dblclick();
    await page.getByRole('textbox', { name: 'Conversation title' }).fill('Check the working directory');
    await page.getByRole('textbox', { name: 'Conversation title' }).press('Enter');
    await expect(page.getByRole('textbox', { name: 'Conversation title' })).toHaveCount(0);
    await expect(badge).toBeVisible();
  });
});

test('decides only the request that was on screen and moves focus on to the next one', async ({ page, isMobile }) => {
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], agent, workspaceApproval,
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Commands finished.')
      : fauxAssistantMessage(['first', 'second', 'third'].map(command => fauxToolCall('bash', { command })), { stopReason: 'toolUse' })
  }, async host => {
    await page.clock.install({ time: Date.now() - 60_000 });
    await openWorkspace(page, host);
    // Short pages keep the next card at the same place, under the pointer.
    await send(page, 'Run three commands.');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    await expect(approval).toContainText('"command": "first"');
    await expect(approve).toBeEnabled();
    const { x, y, width, height } = (await approve.boundingBox())!;
    await page.clock.pauseAt(Date.now());
    for (let press = 0; press < 12; press++) {
      if (isMobile) await page.touchscreen.tap(x + width / 2, y + height / 2);
      else await page.mouse.click(x + width / 2, y + height / 2);
      if (!press) await expect(approval).toContainText('"command": "second"');
      await page.clock.fastForward(150);
    }
    await expect(approval).toContainText('"command": "second"');
    expect(executions()).toBe(1);

    await page.clock.resume();
    // A held key repeats its press. The button keeps focus, so none of them reaches Message.
    await approve.focus();
    await expect(approve).toBeEnabled();
    await page.clock.pauseAt(Date.now() + 5000);
    for (let press = 0; press < 12; press++) {
      await page.keyboard.down('Enter');
      if (!press) await expect(approval).toContainText('"command": "third"');
      await page.clock.fastForward(80);
    }
    await page.keyboard.up('Enter');
    await page.clock.resume();
    await expect(approval).toContainText('"command": "third"');
    expect(executions()).toBe(2);
    await expect(approval).toBeFocused();

    await page.keyboard.press('Tab');
    await expect(approval.locator('.request')).toBeFocused();
    await decide(approve);
    await expect(page.getByText('Commands finished.', { exact: true })).toBeVisible();
    expect(executions()).toBe(3);
    await expect(page.locator('.activity-line')).toBeFocused();
  });
});

test('flags hidden characters and content below the fold in an approval', async ({ page }) => {
  await page.clock.install();
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  const command = 'npm test \u202e\u2066; rm -rf ./src \u2069\u2066# cleanup\u2069\u202c' + '\u00a0'.repeat(1500) + '; rm -rf ./docs';
  await withBrowserHost({
    extensions: [extension], agent, workspaceApproval,
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult'
      ? fauxAssistantMessage('Command denied.')
      : fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Run the tests.');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const args = approval.locator('.request');
    await expect(approval.getByText('This request contains hidden or direction-changing characters, shown as \\u escapes. '
      + 'Review it carefully before approving.', { exact: true })).toBeVisible();
    const text = await args.textContent();
    expect(text).toMatch(/npm test \\u202e\\u2066; rm -rf \.\/src \\u2069\\u2066# cleanup\\u2069\\u202c(\\u00a0)+; rm -rf \.\/docs/i);
    expect(text).not.toMatch(/[\u00a0\u202a-\u202e\u2066-\u2069]/);
    const more = approval.getByText('More below. Scroll to review the whole request.');
    await expect(more).toBeVisible();
    await args.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(more).toHaveCount(0);
    await decide(approval.getByRole('button', { name: 'Deny', exact: true }));
    await expect(page.getByText('Command denied.', { exact: true })).toBeVisible();
    expect(executions()).toBe(0);
  });
});

test('shows right-to-left letters in an approval in the order that runs, and leaves a prompt readable', async ({ page }) => {
  await withBrowserHost({}, async host => {
    const snapshot = await seedChat(page, host, 'Order');
    const command = 'cat א > ב && 1 || 2\necho ا > ب # x';
    const edits = [{ oldText: 'if (א > ב) run();', newText: 'if (ב > א) run();' }];
    const routine = { name: 'Report', prompt: 'שלח דוח ל־ops@example.org', schedule: { kind: 'cron' as const, timezone: 'UTC', expression: '0 7 * * *' } };
    snapshot.status = 'running';
    snapshot.liveTools = [
      { name: 'bash', status: 'sleeping', output: '', approval: { taskId: '7', park: 1, arguments: JSON.stringify({ command }, null, 2) } },
      { name: 'edit', status: 'sleeping', output: '', approval: { taskId: '8', park: 1, arguments: JSON.stringify({ path: 'א > ב.js', edits }, null, 2) } },
      { name: 'create_routine', status: 'sleeping', output: '', approval: { taskId: '9', park: 1, arguments: '{}', external: true, routine } },
      { name: 'mcp__mail__send', status: 'sleeping', output: '', approval: { taskId: '10', park: 1, external: true, arguments: JSON.stringify({ 'א  > ב': 'one\ntwo' }) } }
    ];
    await openSnapshot(page, host, snapshot, 'static');
    // The characters of an element as a reader meets them: line by line, from left to right.
    const seen = (target: Locator) => target.evaluate(element => {
      const found: [number, number, string][] = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        for (let i = 0; i < node.data.length; i++) {
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const box = range.getBoundingClientRect();
          if (box.width) found.push([Math.round((box.top + box.bottom) / 12), box.left, node.data[i]]);
        }
      }
      return found.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , character]) => character).join('').replace(/\s/g, '');
    });
    const plain = (text: string) => text.replace(/\s/g, '');
    const cards = page.getByRole('region', { name: 'Workspace approval' });
    await expect(cards).toHaveCount(4);
    const [bash, edit, prompt, mail] = await cards.all();
    const field = mail.locator('.request h3');
    expect(await seen(field)).toBe('"א>ב"');
    expect(await field.innerText()).toBe('"א  > ב"');
    expect(await seen(bash.locator('.request pre'))).toBe(plain(command));
    await bash.getByText('Original request').click();
    expect(await seen(bash.locator('details pre'))).toBe(plain(JSON.stringify({ command }, null, 2)));
    await edit.getByText('Original request').click();
    expect(await seen(edit.locator('pre'))).toBe(plain(JSON.stringify({ path: 'א > ב.js', edits }, null, 2)));
    await expect(edit.locator('code')).toHaveCount(3);
    expect(await Promise.all((await edit.locator('code').all()).map(seen))).toEqual(['"א>ב.js"', plain(edits[0].oldText), plain(edits[0].newText)]);
    // A sentence stays readable. The card says that its order can differ.
    expect(await seen(prompt.locator('pre'))).toBe(plain('ops@example.org' + [...'שלח דוח ל־'].reverse().join('')));
    await expect(prompt.getByText(/^This prompt has right-to-left text\./)).toBeVisible();
    await expect(page.getByText(/^This prompt has right-to-left text\./)).toHaveCount(1);
  });
});

test('says on the approval card that service logs can contain secrets', async ({ page }) => {
  await page.clock.install();
  await withBrowserHost({}, async host => {
    const snapshot = await seedChat(page, host, 'Logs');
    snapshot.status = 'running';
    snapshot.liveTools = ['service_logs', 'mcp__mail__send'].map((name, index) => (
      { name, status: 'sleeping', output: '', approval: { taskId: String(index + 7), park: 1, arguments: '{}', external: true,
        ...(index && { serverUrl: 'https://mail.example/mcp' }) } }));
    await openSnapshot(page, host, snapshot, 'static');
    const cards = page.getByRole('region', { name: 'Workspace approval' });
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('Approve service_logs?');
    await expect(cards.first()).toContainText('This reads logs on the computer that runs Pilot. They can contain secrets, '
      + 'and the model provider receives what it returns. YOLO does not cover it.');
    await expect(cards.last()).toContainText('https://mail.example/mcp');
    await expect(cards.last()).toContainText('This tool works outside the project and may change data there. YOLO does not cover it.');
    // A press on one card must not hold up its own decision through the other.
    const sent: string[] = [];
    await page.route('**/workspace-approvals/*', route => {
      sent.push(route.request().url().split('/').at(-1)!);
      return route.fulfill({ json: { ok: true } });
    });
    await decide(cards.last().getByRole('button', { name: 'Approve', exact: true }));
    await expect.poll(() => sent).toEqual(['8']);
  });
});

test('explains a stale approval and accepts a fresh decision when it asks again', async ({ page }) => {
  await page.clock.install();
  const { extension, agent, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], agent, workspaceApproval }, async host => {
    const snapshot = await seedChat(page, host, 'Stale approval');
    snapshot.status = 'running';
    snapshot.liveTools = [{ name: 'bash', status: 'sleeping', output: '',
      approval: { taskId: '7', park: 1, arguments: '{\n  "command": "pwd"\n}', stale: true } }];
    await streamSnapshot(page, snapshot);
    const decisions: unknown[] = [];
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    await page.route('**/workspace-approvals/7', async route => {
      const decision = route.request().postDataJSON();
      decisions.push(decision);
      if (decision.park === 1) {
        await first.promise;
        return route.fulfill({ status: 409, json: { error: 'Old decision failed.' } });
      }
      await second.promise;
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(host.url + 'chats/' + snapshot.id);
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    await expect(approval).toContainText('The workspace has changed since this request, or is unavailable. Deny ends it. '
      + 'Approve runs nothing yet: Pilot asks again if it can, and otherwise the call fails.');
    await decide(approve);
    await expect(approve).toBeDisabled();
    // Each decision names the park of the request on the card.
    await expect.poll(() => decisions).toEqual([{ allow: true, park: 1 }]);
    // The task asks again under the current workspace, on its next park.
    snapshot.liveTools[0].approval!.park = 2;
    delete snapshot.liveTools[0].approval!.stale;
    await refreshSnapshot(page);
    await expect(approval).not.toContainText('The workspace has changed');
    await waitForApproval(approve);
    await decide(approval.getByRole('button', { name: 'Deny', exact: true }));
    await expect.poll(() => decisions).toEqual([{ allow: true, park: 1 }, { allow: false, park: 2 }]);
    const failed = page.waitForResponse(response => response.url().endsWith('/workspace-approvals/7') && response.status() === 409);
    first.resolve();
    await (await failed).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(approval.getByRole('alert')).toHaveCount(0);
    await expect(approve).toBeDisabled();
    second.resolve();
  });
});

test('shows a delegated task approval in the sidebar and parent chat without opening its transcript', async ({ page, isMobile }) => {
  await page.clock.install();
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], workspaceApproval, agent,
    mockResponse: ctx => {
      const answered = lastMessage(ctx)?.role === 'toolResult';
      if (contentText(ctx.messages.find(message => message.role === 'user')?.content ?? '').replace(/^<pilot_request_time>[\s\S]*?<\/pilot_request_time>\s*/, '') === 'Check the directory.') {
        return answered ? fauxAssistantMessage('Command finished.') : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' });
      }
      return answered ? fauxAssistantMessage('Developer checked it.')
        : fauxAssistantMessage(fauxToolCall('delegate', { task: 'Check the directory.' }), { stopReason: 'toolUse' });
    }
  }, async host => {
    const streams = new Set<string>();
    page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/events')) streams.add(new URL(request.url()).pathname); });
    await openWorkspace(page, host);
    await send(page, 'Ask Developer to check the directory.');
    const toggle = page.getByRole('button', { name: /^Check the directory. transcript/ });
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    await expect(toggle).toContainText('· waiting for approval');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect((await toggle.boundingBox())!.height).toBeLessThan(60);
    await expect(approval).toHaveCount(1);
    await expect(approval).toContainText('"command": "pwd"');
    await expect(page.getByRole('status').filter({ hasText: /^Check the directory. needs approval for bash\.$/ })).toBeAttached();
    // The request arrives with the parent chat's own stream.
    expect(streams.size).toBe(1);
    // The approval in the parent must recover even if only the child stream stays healthy.
    await silenceFirstStream(page);
    await page.goto(new URL('chats/new', host.url).href);
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    const waiting = page.getByRole('link', { name: /Ask Developer to check the directory.*Needs approval/ });
    await expect(waiting).toBeVisible();
    expect(streams.size).toBe(1);
    await waiting.click();
    await expect(approval).toBeVisible();
    await toggle.click();
    const transcript = page.getByRole('region', { name: 'Check the directory. transcript' });
    await expect(transcript).toContainText('Check the directory.');
    await expect(transcript.locator('[aria-label="Workspace approval"]')).toHaveCount(0);
    await expect(page.locator('.thread [aria-label="Workspace approval"]')).toHaveCount(1);
    if (isMobile) await page.getByRole('button', { name: 'Review approval in chat' }).click();
    else await page.getByRole('button', { name: 'Close sidebar' }).click();
    await expect(transcript).toHaveCount(0);
    await expect(approval).toHaveCount(1);
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    await waitForApproval(approve);
    // The second click of a double-click elsewhere can land on the card once the sidebar has closed.
    await approve.evaluate(async button => {
      document.querySelector('h1')!.click();
      await new Promise(requestAnimationFrame);
      (button as HTMLButtonElement).click();
    });
    await waitForApproval(approve);
    if (isMobile) {
      // Back uncovers the card without a click. The next tap can still be meant for the sheet.
      await page.getByRole('button', { name: 'Show sidebar' }).click();
      await waitForApproval(approve);
      await approve.evaluate(async button => {
        history.back();
        while (document.querySelector('#side-panel')) await new Promise(requestAnimationFrame);
        (button as HTMLButtonElement).click();
      });
      await waitForApproval(approve);
    }
    expect(executions()).toBe(0);
    await decide(approve);
    await expect(page.getByText('Developer checked it.', { exact: true })).toBeVisible();
    // The parent can answer while its child is still waiting for approval.
    await expect(page.getByText('Delegated task “Check the directory.” finished.', { exact: true })).toBeVisible();
    expect(executions()).toBe(1);
    await expect(toggle).toHaveCount(0);
    await expect(approval).toHaveCount(0);
    await send(page, '/session');
    await page.getByText('All figures', { exact: true }).click();
    const usage = page.getByRole('table', { name: 'Chat and delegated task usage' });
    await expect(usage.getByRole('rowheader')).toHaveText(['This chat', 'Delegated tasks (1)', 'Total']);
    await page.getByRole('button', { name: 'Close sidebar' }).click();
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await expect(waiting).toHaveCount(0);
  });
});

test('stopping the response leaves a delegated approval visible until the task is cancelled', async ({ page }) => {
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], workspaceApproval, agent,
    mockResponse: ctx => {
      const last = lastMessage(ctx);
      if (last?.role === 'toolResult') {
        if (last.toolName !== 'delegate') return fauxAssistantMessage('Done.');
        const id = contentText(last.content).match(/Task (\d+)/)![1];
        return fauxAssistantMessage(fauxToolCall('wait_delegate', { id }), { stopReason: 'toolUse' });
      }
      const prompt = contentText(ctx.messages.find(message => message.role === 'user')?.content ?? '');
      return fauxAssistantMessage(prompt.endsWith('Check the directory.') ? fauxToolCall('bash', { command: 'pwd' })
        : fauxToolCall('delegate', { task: 'Check the directory.' }), { stopReason: 'toolUse' });
    }
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Ask a specialist to check the directory.');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const status = page.getByRole('status').filter({ hasText: 'Response stopped' });
    await expect(approval).toBeVisible();
    await page.getByRole('button', { name: 'Stop response', exact: true }).click();
    await expect(status).toHaveText('Response stopped · 1 delegated task waiting for approval');
    await page.reload();
    await expect(status).toHaveText('Response stopped · 1 delegated task waiting for approval');
    await expect(approval).toBeVisible();
    await page.getByRole('button', { name: 'Cancel task: Check the directory.', exact: true }).click();
    await expect(status).toHaveText('Response stopped');
    await expect(approval).toHaveCount(0);
    expect(executions()).toBe(0);
  });
});

test('a delayed Cancel from one tab cannot stop the follow-up requested in another', async ({ page, context }) => {
  await page.clock.install();
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.enabled = ['local'];
  settings.defaultLocation = 'local';
  let child = '';
  await withBrowserHost({
    ...options,
    mockResponse: ctx => {
      const last = lastMessage(ctx);
      if (last?.role === 'toolResult') {
        if (last.toolName === 'delegate') child = contentText(last.content).match(/Task (\d+)/)![1];
        return fauxAssistantMessage('Done.');
      }
      const text = last?.role === 'user' ? contentText(last.content) : '';
      const call = text.endsWith('First check') || text.endsWith('Second check') ? fauxToolCall('bash', { command: 'pwd' })
        : child ? fauxToolCall('continue_delegate', { id: child, task: 'Second check' })
        : fauxToolCall('delegate', { task: 'First check' });
      return fauxAssistantMessage(call, { stopReason: 'toolUse' });
    }
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Start.');
    await expect(page.getByRole('region', { name: 'Workspace approval' })).toContainText('Pilot service user');
    const other = await context.newPage();
    await other.goto(page.url());
    const release = Promise.withResolvers<void>();
    const cancel = '**/delegations/*/cancel';
    await page.route(cancel, async route => { await release.promise; await route.continue(); }, { times: 1 });
    const first = page.getByRole('button', { name: 'Cancel task: First check' });
    const second = page.getByRole('button', { name: 'Cancel task: Second check' });
    try {
      await first.click();
      await expect(first).toBeDisabled();
      await decide(other.getByRole('button', { name: 'Deny', exact: true }));
      await expect(other.getByText('Delegated task “First check” finished.', { exact: true })).toBeVisible();
      await send(other, 'Continue.');
      await expect(second).toBeEnabled();
    } finally { release.resolve(); }
    await expect(page.getByRole('alert')).toContainText('This task has a new assignment');
    await expect(other.getByRole('region', { name: 'Workspace approval' })).toBeVisible();
    await second.click();
    await expect(other.getByRole('button', { name: /^Second check transcript/ })).toContainText('stopped');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await other.close();
  });
});

test('shows one card for a delegated task request whether or not its transcript is open', async ({ page, isMobile }) => {
  await page.clock.install();
  // The specialist's request stays visible after a restart that leaves the host without project tools.
  const { agent } = workspaceTools();
  await withBrowserHost({ agent }, async host => {
    const parent = await seedChat(page, host, 'Delegated check');
    const approval = { taskId: '27', park: 3, arguments: '{\n  "command": "pwd"\n}', stale: true as const };
    const delegation = { conversationId: '98765', assignmentId: '97', title: 'Check the directory.', status: 'running' as const };
    const child: ConversationSnapshot = { ...parent, id: delegation.conversationId, status: 'running',
      messages: [{ id: '10', role: 'user', text: 'Check the directory.' }], liveTools: [{ name: 'bash', status: 'sleeping', output: '', approval }] };
    parent.status = 'running';
    // The parent's delegate slot carries the request, which also appears in the specialist's snapshot.
    parent.liveTools = [];
    parent.delegations = [{ ...delegation, status: 'waiting', approvals: [{ name: 'bash', approval }] }];
    await streamSnapshot(page, parent);
    await streamSnapshot(page, child);
    let opened = false;
    page.on('request', request => { if (request.url().endsWith('/conversations/' + child.id + '/events?delta=1')) opened = true; });
    await page.route('**/conversations/' + child.id, route => route.fulfill({ json: child }));
    const decisions: string[] = [];
    await page.route('**/workspace-approvals/*', route => {
      decisions.push(new URL(route.request().url()).pathname.replace(/^.*\/conversations\//, '') + ' ' + route.request().postData());
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(host.url + 'chats/' + parent.id);
    const cards = page.getByRole('region', { name: 'Workspace approval' });
    const toggle = page.getByRole('button', { name: /^Check the directory. transcript/ });
    await expect(toggle).toContainText('· waiting for approval');
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('Approve bash in this workspace?');
    await expect(cards).toContainText('The workspace has changed since this request, or is unavailable.');
    await expect(page.getByRole('status').filter({ hasText: /^Check the directory. needs approval for bash\.$/ })).toBeAttached();
    expect(opened).toBe(false);
    await toggle.click();
    const viewer = page.getByRole('region', { name: 'Check the directory. transcript' });
    await expect(viewer).toContainText('Check the directory.');
    await expect(page.locator('[aria-label="Workspace approval"]')).toHaveCount(1);
    await expect(page.locator('.thread [aria-label="Workspace approval"]')).toContainText('The workspace has changed');
    if (isMobile) {
      await page.getByRole('button', { name: 'Review approval in chat' }).click();
      await expect(cards).toBeFocused();
    }
    await decide(cards.getByRole('button', { name: 'Approve', exact: true }));
    // The decision goes to the specialist's conversation and names the park on the parent's delegate slot.
    await expect.poll(() => decisions).toEqual(['98765/workspace-approvals/27 {"allow":true,"park":3}']);
    child.liveTools = [{ name: 'bash', status: 'running', output: '' }];
    parent.delegations = [delegation];
    await refreshSnapshot(page);
    await expect(cards).toHaveCount(0);
    await expect(toggle).toContainText('· running');
    await expect(page.getByRole('status').filter({ hasText: /needs approval/ })).toHaveCount(0);
  });
});

test('offers the YOLO setting when the host comes back with project access', async ({ page }) => {
  const { extension, agent, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], agent, workspaceApproval }, async host => {
    const snapshot = await seedChat(page, host, 'Restarted host');
    // Until the restart, the host reports no project access.
    let restarted = false;
    await page.route('**/api/v1/agent', route => restarted ? route.fallback()
      : route.fulfill({ json: { model: agent.model } }));
    // Each stream ends at once, so the browser keeps reconnecting, as it does while the host restarts.
    await openSnapshot(page, host, snapshot);
    await page.getByRole('button', { name: /^Runtime settings/ }).click();
    const panel = page.getByRole('dialog', { name: 'Runtime settings' });
    await expect(panel.getByLabel('Model')).toBeVisible();
    await expect(panel.getByLabel('Workspace approvals')).toHaveCount(0);
    restarted = true;
    await expect(panel.getByLabel('Workspace approvals')).toBeVisible();
  });
});

test('pins a chat to its project and starts the next one in the default project', async ({ page }) => {
  const { extension, agent, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], agent,
    workspaceApproval: { ...workspaceApproval, projects: [
      { id: 'source', directory: '/srv/source', scope: 'source' }, { id: 'second', directory: '/srv/second', scope: 'second' }
    ] }
  }, async host => {
    await openWorkspace(page, host);
    const settings = page.getByRole('button', { name: /Runtime settings/ });
    await settings.click();
    const project = page.getByRole('combobox', { name: 'Project', exact: true });
    await expect(project).toHaveValue('source');
    await expect(project.getByRole('option', { name: 'pilot-scratch', exact: true })).toHaveCount(0);
    await project.selectOption('second');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, 'Use the second project');
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await settings.click();
    await expect(project).toHaveValue('second');
    await expect(project).toBeDisabled();
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, '/new');
    await expect(project).toBeHidden();
    await expect(page).not.toHaveURL(/chats\/\d+/);
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('source');
    await expect(project).toBeEnabled();
    await expect(page.getByLabel('Workspace approvals')).toHaveValue('ask');
  });
});

function projectPicker(page: Page) {
  const { extension, agent, workspaceApproval } = workspaceTools();
  const projects = [{ id: 'source', directory: '/srv/source', scope: 'source' }];
  const options = { extensions: [extension], agent, workspaceApproval: {
    ...workspaceApproval, projects, async openProject(id: string) { projects.push({ id, directory: '/srv/' + id, scope: id }); }
  } };
  const settings = page.getByRole('button', { name: /^Runtime settings/ });
  const close = page.getByRole('button', { name: 'Close runtime settings' });
  const project = page.getByRole('combobox', { name: 'Project', exact: true });
  return { options, projects, settings, close, project };
}

test('suggests scratch and lets a user name a project before sending the first message', async ({ page }) => {
  const { options, projects, settings, close, project } = projectPicker(page);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await settings.click();
    await expect(project).toHaveValue('pilot-scratch');
    await project.fill('Discourse Dev');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await project.fill('../outside');
    await expect(project).toHaveAttribute('aria-invalid', 'true');
    await close.click();
    await message.fill('Use my project');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await settings.click();
    await project.fill('Discourse Dev');
    await project.press('Enter');
    expect(projects.map(p => p.id)).toEqual(['source']);
    await close.click();
    await expect(message).toHaveValue('Use my project');
    await expect(page).toHaveURL(host.url + 'chats/new');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await expect(project).toBeDisabled();
    await close.click();
    await send(page, '/new');
    await expect(page).toHaveURL(host.url + 'chats/new');
    await settings.click();
    await expect(project).toHaveValue('pilot-scratch');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('pilot-scratch');
    await project.fill('source');
    await expect(project).toHaveValue('source');
    expect(projects.map(p => p.id)).toEqual(['source', 'Discourse Dev']);
  });
});

test('offers scratch directly alongside a chosen project before its directory exists', async ({ page }) => {
  const { options, projects, settings, close, project } = projectPicker(page);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const suggestions = page.getByRole('dialog', { name: 'Runtime settings' }).locator('datalist option');
    await settings.click();
    await project.fill('source');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('source');
    await expect(suggestions).toHaveText(['pilot-scratch', 'source']);
    await project.fill('pilot-scratch');
    expect(projects.map(p => p.id)).toEqual(['source']);
    await close.click();
    await send(page, 'Use the scratch project');
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await send(page, '/new');
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('pilot-scratch');
    await expect(suggestions).toHaveText(['pilot-scratch', 'source']);
    expect(projects.map(p => p.id)).toEqual(['source', 'pilot-scratch']);
  });
});

function locationFixture() {
  const { agent, extension, workspaceApproval } = workspaceTools();
  let settings: WorkspaceSettings = { revision: 0, enabled: [], defaultLocation: null, locations: [
    { id: 'local', account: 'pilot', host: 'chat', directory: '/local/projects' },
    { id: 'ssh', account: 'builder', host: 'build', directory: '/remote/projects' }
  ] };
  const bindings = new Map<WorkspaceLocation, WorkspaceBinding>();
  bindings.set('docker', { scope: 'docker' });
  for (const id of ['local', 'ssh'] as const) {
    const projects: { id: string; directory: string; scope: string }[] = [];
    bindings.set(id, { scope: id, projects, async openProject(name) {
      if (!projects.some(p => p.id === name)) projects.push({ id: name, directory: '/' + id + '/' + name, scope: id + '/' + name });
    } });
  }
  const local = bindings.get('local')!;
  local.replies = { begin: async () => {}, end: async () => {}, changes: (_, ctx) => local.changes!(ctx), undo: async () => undefined };
  const locations: WorkspaceLocations = {
    settings: () => settings,
    binding: id => settings.enabled.includes(id) && !settings.locations.find(item => item.id === id)?.error ? bindings.get(id) : undefined,
    async save(input) {
      if (input.revision !== settings.revision) throw new RuntimeError(409, 'Another session changed the workspace settings.');
      settings = { ...settings, ...input, revision: settings.revision + 1,
        locations: settings.locations.map(item => input.enabled.includes(item.id) ? { ...item, error: undefined } : item) };
      return settings;
    }
  };
  return { agent, extensions: [extension], workspaceApproval: { ...workspaceApproval, locations } };
}

test('opens an existing folder from the workspace picker and removes it in Settings', async ({ page }) => {
  const options = locationFixture();
  const { locations } = options.workspaceApproval;
  const home = '/home/dev', code = home + '/Code', app = code + '/my.app';
  const settings = locations.settings();
  const opened: string[] = [];
  Object.assign(settings, { enabled: ['local'], defaultLocation: 'local', folders: [] });
  locations.folders = {
    async browse(path = home) {
      path = path.replace('~', home);
      if (path === home) return { path, home, folders: [{ name: 'Code', path: code }] };
      if (path !== code) throw new RuntimeError(400, 'Pilot can’t open ' + path + '. It doesn’t exist.');
      return { path, home, parent: home, folders: [{ name: 'my.app', path: app, git: true as const }, { name: 'notes', path: code + '/notes' }] };
    },
    async setup() {},
    async open(path) {
      opened.push(path);
      if (path.endsWith('/pilot')) throw new RuntimeError(400, 'This folder contains Pilot’s own data.');
      const folder = { name: 'my-app', directory: app };
      settings.folders = [folder];
      await locations.binding('local')!.openProject!(folder.name);
      return folder;
    },
    async remove(name) { settings.folders = settings.folders!.filter(folder => folder.name !== name); },
    async copy() { throw new Error('Unexpected copy.'); },
    async move() { throw new Error('Unexpected move.'); }
  };
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('Fix the header');
    const workspace = page.getByRole('button', { name: /^Workspace, / });
    await workspace.click();
    const picker = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await picker.getByRole('button', { name: 'Open folder…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Open folder', exact: true });
    const path = dialog.getByLabel('Folder', { exact: true });
    await expect(path).toBeFocused();
    await expect(path).toHaveValue('~');
    await dialog.getByRole('button', { name: 'Code' }).click();
    await expect(path).toHaveValue('~/Code');
    await expect(dialog.getByRole('listitem')).toHaveText([/my\.app\s*Git/, 'notes']);
    await expect(dialog.getByRole('button', { name: /my\.app/ })).toBeFocused();

    // A slow listing must not replace a path the owner has started typing.
    const homeListing = Promise.withResolvers<void>();
    await page.route('**/settings/workspace/browse', async route => { await homeListing.promise; await route.continue(); }, { times: 1 });
    try {
      await dialog.getByRole('button', { name: 'Home' }).click();
      const folders = dialog.getByRole('list');
      await expect(folders).toHaveAttribute('aria-busy', 'true');
      await path.fill('~/missing');
      await expect(folders).toHaveAttribute('aria-busy', 'false');
    } finally { homeListing.resolve(); }
    // Enter looks inside a typed path. It must neither open the folder nor send the draft.
    await path.press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('doesn’t exist');
    expect(opened).toEqual([]);
    await path.fill('~/pilot');
    await dialog.getByRole('button', { name: 'Open folder' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('This folder contains Pilot’s own data.');
    await expect(path).toHaveValue('~/pilot');
    await path.fill('~/Code/my.app');
    await dialog.getByRole('button', { name: 'Open folder' }).click();
    await expect(picker.getByLabel('Project', { exact: true })).toHaveValue('my-app');
    expect(opened).toEqual(['~/pilot', '~/Code/my.app']);
    await expect(picker.getByText(app, { exact: true })).toBeVisible();
    const use = picker.getByRole('button', { name: 'Use workspace' });
    await expect(use).toBeFocused();
    await use.click();
    await expect(workspace).toHaveAccessibleName('Workspace, This machine · my-app');
    await expect(message).toHaveValue('Fix the header');
    await expect(page).toHaveURL(host.url + 'chats/new');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page).toHaveURL(/chats\/\d+/);
    expect((await (await page.request.get(page.url().replace('/chats/', '/api/v1/conversations/'))).json()).project).toBe('my-app');

    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Workspace' });
    const yolo = panel.getByLabel('Start new chats in YOLO mode');
    await yolo.check();
    await panel.getByRole('button', { name: 'Remove my-app' }).click();
    await expect(panel.getByRole('status')).toContainText('Its files are still on your disk.');
    await expect(panel.getByRole('list', { name: 'Opened folders' })).toHaveCount(0);
    await expect(yolo).toBeChecked();
    await panel.getByRole('button', { name: 'Save changes' }).click();
    await expect(panel.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await send(page, '/new');
    await expect(workspace).toHaveAccessibleName('Workspace, This machine · pilot-scratch');
  });
});

test('keeps No workspace when /settings changes the default approval mode', async ({ page }) => {
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['local'], defaultLocation: 'local' });
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const workspace = page.getByRole('button', { name: /^Workspace, / });
    await workspace.click();
    await page.getByRole('radio', { name: 'No workspace' }).check();
    await page.getByRole('button', { name: 'Use workspace' }).click();
    await expect(workspace).toHaveAccessibleName('Workspace, No workspace');
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    await page.getByLabel('Start new chats in YOLO mode').check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Workspace settings saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await send(page, 'Chat without project tools');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const chat = await (await page.request.get(page.url().replace('/chats/', '/api/v1/conversations/'))).json();
    expect(chat.location).toBe('none');
    expect(chat.yolo).toBeUndefined();
  });
});

test('keeps older new-chat destinations through /model without enabling the default workspace', async ({ page }) => {
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['local', 'ssh'], defaultLocation: 'local' });
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    for (const destination of [{ location: 'none' }, { location: 'ssh', project: 'Reports' }, {}, undefined]) {
      await page.evaluate(({ base, destination }) => {
        sessionStorage.setItem('pilot.draft:v2:' + base + ':', JSON.stringify({
          text: '', attachments: [], settings: destination && { model: 'faux/faux-1', thinkingLevel: null, ...destination }
        }));
      }, { base: new URL(host.url).pathname, destination });
      await page.goto(host.url + 'chats/new');
      await send(page, '/model');
      await page.getByRole('button', { name: 'Close runtime settings' }).click();
      await page.reload();
      await send(page, 'Check my destination');
      await expect(page).toHaveURL(/chats\/\d+$/);
      const chat = await (await page.request.get(page.url().replace('/chats/', '/api/v1/conversations/'))).json();
      expect(chat).toMatchObject({ location: 'none', ...destination });
      expect(chat.yolo).toBeUndefined();
    }
  });
});

test('starts new chats in YOLO mode by default and remembers a draft approval override', async ({ page }) => {
  await page.clock.install();
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local'];
  prefs.defaultLocation = 'local';
  await withBrowserHost({
    ...options,
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult'
      ? fauxAssistantMessage('Command finished.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    const preference = page.getByRole('checkbox', { name: 'Start new chats in YOLO mode' });
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const allow = approval.getByRole('button', { name: 'Approve', exact: true });
    const openSettings = async () => {
      await send(page, '/settings');
      await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    };
    const saveSettings = async () => {
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByText('Workspace settings saved.', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Close settings' }).click();
    };

    await openSettings();
    await expect(preference).not.toBeChecked();
    await expect(preference).toHaveAccessibleDescription(/including chats, the saved model login, API keys and tokens/);
    await preference.check();
    await saveSettings();
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await page.reload();
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await send(page, 'Run without approval.');
    await expect(page.getByText('Command finished.', { exact: true })).toBeVisible();
    const yoloChat = page.url();

    await send(page, '/new');
    await runtime.click();
    const mode = page.getByLabel('Workspace approvals');
    await expect(mode).toHaveValue('yolo');
    await expect(mode).toHaveAccessibleDescription(/YOLO skips approval.*Pilot service user/);
    await mode.selectOption('ask');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await openSettings();
    await expect(preference).toBeChecked();
    await page.reload();
    await expect(runtime).not.toHaveAccessibleName(/YOLO/);
    await send(page, 'Ask before running.');
    await expect(approval).toContainText('"command": "pwd"');
    await expect(approval).toContainText('Local commands run as the Pilot service user');
    await expect(approval).toContainText('including chats, the saved model login, API keys and tokens');
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: viewport.height });
    await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeInViewport({ ratio: 1 });
    expect((await runtime.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await page.setViewportSize(viewport);
    await decide(allow);
    await expect(page.getByText('Command finished.', { exact: true })).toBeVisible();

    await openSettings();
    await expect(preference).toBeChecked();
    await preference.uncheck();
    await saveSettings();
    await page.goto(yoloChat);
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await send(page, '/new');
    await expect(runtime).not.toHaveAccessibleName(/YOLO/);
  });
});

test('turns web access off for one chat, and by default for new chats in its project', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local'];
  prefs.defaultLocation = 'local';
  const web = { online: true as const, name: 'test.web', tools: [defineTool({
    name: 'look_up', description: 'Look something up.', parameters: obj({}), execute: async () => ({})
  })] };
  await withBrowserHost({
    ...options, extensions: [...options.extensions, web],
    mockResponse: ctx => {
      const last = lastMessage(ctx);
      if (last?.role === 'user' && contentText(last.content).includes('Ask me first')) {
        return fauxAssistantMessage(fauxToolCall('ask_user', { questions: [{ question: 'Are you sure?', options: [] }] }), { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(getCurrentTools(ctx.messages).some(tool => tool.name === 'look_up') ? 'I can search.' : 'I cannot search.');
    }
  }, async host => {
    await openWorkspace(page, host);
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    const access = page.getByRole('combobox', { name: /^Web access/ });
    const close = page.getByRole('button', { name: 'Close runtime settings' });
    const inProject = 'for new chats in This machine · pilot-scratch';
    await runtime.click();
    await expect(access).toHaveValue('on');
    await expect(access).toHaveAccessibleDescription(/can send text from this chat to other services/);
    await access.selectOption('off');
    await expect(access).toHaveAccessibleDescription(/Shell commands can use the network once you approve them/);
    await close.click();
    await page.reload();
    await send(page, 'Can you search?');
    await expect(page.getByText('I cannot search.', { exact: true })).toBeVisible();
    await expect(runtime).toHaveAccessibleName(/web access off/);

    const chat = page.url().replace('/chats/', '/api/v1/conversations/');
    const setOffline = async (offline: boolean) =>
      expect(await page.request.patch(chat, { headers: { Origin: new URL(host.url).origin }, data: { offline } })).toBeOK();
    // The server refuses each of these if another tab has turned web access on.
    const body = async (path: RegExp) => (await page.waitForRequest(path)).postDataJSON();
    let sent = body(/\/messages$/);
    await send(page, 'Ask me first.');
    expect(await sent).toMatchObject({ offline: true });
    const answer = page.getByRole('button', { name: 'Send answer' });
    await page.getByRole('textbox', { name: 'Your answer' }).fill('Yes');
    await setOffline(false);
    await expect(runtime).not.toHaveAccessibleName(/web access off/);
    await answer.click();
    await expect(page.getByText('Web access is on in this chat again.')).toBeVisible();
    await setOffline(true);
    await expect(runtime).toHaveAccessibleName(/web access off/);
    sent = body(/\/answers$/);
    await answer.click();
    expect(await sent).toMatchObject({ offline: true });
    await expect(page.getByText('I cannot search.', { exact: true })).toHaveCount(2);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Later');
    await page.getByRole('button', { name: 'Schedule message', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Schedule message' });
    const save = dialog.getByRole('button', { name: 'Schedule message' });
    await expect(save).toBeVisible();
    await setOffline(false);
    await save.click();
    await expect(dialog.getByRole('alert')).toContainText('Web access is on in this chat again.');
    await dialog.getByRole('button', { name: 'Use web access' }).click();
    await save.click();
    await expect(page.getByRole('heading', { name: 'Later' })).toBeVisible();
    await page.getByRole('button', { name: 'New routine' }).click();
    const editor = page.getByRole('dialog', { name: 'New routine' });
    await editor.getByLabel('Name').fill('Private');
    await editor.getByLabel('Prompt', { exact: true }).fill('Read my notes');
    await setOffline(true);
    await expect(editor.getByLabel('Prompt', { exact: true })).toHaveAccessibleDescription(/Web access is off in this chat/);
    // A phone hides the mark while the message box is collapsed.
    await expect(page.getByText('Web off', { exact: true })).toBeAttached();
    sent = body(/\/routines$/);
    await editor.getByRole('button', { name: 'Create routine' }).click();
    expect(await sent).toMatchObject({ offline: true });
    await expect(page.getByRole('heading', { name: 'Private' })).toBeVisible();
    await page.getByRole('button', { name: 'Close routines' }).click();
    await expect(runtime).toHaveAccessibleName(/web access off/);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    const sendButton = page.getByRole('button', { name: 'Send', exact: true });
    await message.fill('Private');
    await expect(sendButton).toBeEnabled();
    await setOffline(false);
    await expect(sendButton).toBeDisabled();
    await page.getByRole('button', { name: 'Use web access' }).click();
    await expect(sendButton).toBeEnabled();
    await message.fill('');
    await runtime.click();
    await access.focus();
    await access.selectOption('off');
    await expect(runtime).toHaveAccessibleName(/web access off/);
    await expect(access).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(runtime).toBeFocused();

    // The choice was for this chat alone, until the owner asks for more.
    await send(page, '/new');
    await expect(runtime).not.toHaveAccessibleName(/web access off/);
    await page.goBack();
    await runtime.click();
    await page.getByRole('button', { name: 'Turn off ' + inProject }).click();
    await expect(page.getByRole('button', { name: inProject })).toHaveCount(0);
    await close.click();
    await send(page, '/new');
    await expect(runtime).toHaveAccessibleName(/web access off/);
    await runtime.click();
    await access.selectOption('on');
    await expect(page.getByRole('button', { name: 'Turn on ' + inProject })).toBeVisible();
    await close.click();
    await send(page, 'Can you search now?');
    await expect(page.getByText('I can search.', { exact: true })).toBeVisible();

    // The project default still applies when starting here from a chat with web access.
    await send(page, '/new-here');
    await expect(runtime).toHaveAccessibleName(/web access off/);
    // A draft waits after the default has changed elsewhere, also while the user goes on typing.
    await message.fill('Private');
    expect(await page.request.put(host.url + 'api/v1/settings/web-access', {
      headers: { Origin: new URL(host.url).origin }, data: { location: 'local', project: 'pilot-scratch', offline: false }
    })).toBeOK();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('button', { name: 'Use web access' })).toBeVisible();
    await message.press('End');
    await message.pressSequentially(' notes');
    await expect(sendButton).toBeDisabled();
    await page.reload();
    await expect(message).toHaveValue('Private notes');
    await expect(runtime).toHaveAccessibleName(/web access off/);
  });
});

test('uses the execution location for approval warnings in identically named projects', async ({ page }) => {
  await page.clock.install();
  const options = locationFixture();
  const [extension] = options.extensions;
  const extensions = [defineExtension({ name: extension.name, tools: [...extension.tools!, defineTool({
    name: 'read', description: 'Read a file.', parameters: obj({ path: str() }), replay: 'safe', async execute() { return {}; }
  })] })];
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local', 'ssh'];
  prefs.defaultLocation = 'local';
  await withBrowserHost({
    ...options, extensions, mockResponse: ctx => {
      const last = lastMessage(ctx);
      if (last?.role === 'toolResult') return fauxAssistantMessage('Done.');
      return fauxAssistantMessage(JSON.stringify(last).includes('Read it')
        ? fauxToolCall('read', { path: '/srv/library/notes.txt' }) : fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' });
    }
  }, async host => {
    await openWorkspace(page, host);
    const card = page.getByRole('region', { name: 'Workspace approval' });
    await send(page, 'Check here.');
    await expect(card).toContainText('This machine · pilot-scratch');
    await expect(card).toContainText('Pilot service user');
    await expect(card).not.toContainText('outside the project');
    await decide(card.getByRole('button', { name: 'Deny' }));
    await send(page, 'Read it.');
    await expect(card).toContainText('This path is outside the project.');
    await expect(card).toContainText('/srv/library/notes.txt');
    await decide(card.getByRole('button', { name: 'Deny' }));
    await page.getByRole('button', { name: /^Workspace, / }).click();
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await expect(dialog.getByRole('radio', { name: 'No workspace' })).toHaveAccessibleDescription(/host tools remain available/);
    await dialog.getByRole('radio', { name: 'SSH machine' }).check();
    await dialog.getByRole('button', { name: 'Switch workspace' }).click();
    await send(page, 'Check there.');
    await expect(card).toContainText('SSH machine · pilot-scratch');
    await expect(card).not.toContainText('Pilot service user');
  });
});

test('labels Docker and explains shell network access in Settings and Runtime', async ({ page }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.locations.push({ id: 'docker', directory: '/workspace' });
  settings.enabled = ['docker', 'local'];
  settings.defaultLocation = 'docker';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    const hint = 'Shell commands run without network access.';
    await expect(preferences.getByRole('checkbox', { name: 'Docker', exact: true })).toHaveAccessibleDescription(new RegExp(hint));
    await expect(preferences.getByText(hint, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await page.getByRole('button', { name: /^Runtime settings.*Docker/ }).click();
    const panel = page.getByRole('dialog', { name: 'Runtime settings' });
    const selector = panel.getByRole('combobox', { name: 'Location', exact: true });
    await expect(selector.getByRole('option', { name: 'Docker', exact: true })).toHaveAttribute('value', 'docker');
    await expect(panel.getByText(hint, { exact: true })).toBeVisible();
    await expect(panel.getByText(/Local commands run/)).toHaveCount(0);
    await selector.selectOption('local');
    await expect(panel.getByText(hint, { exact: true })).toBeHidden();
    await expect(panel.getByText(/Local commands run/)).toBeVisible();
  });
});

test('keeps the Workspace tab available when an older server returns 404 and recovers on retry', async ({ page }) => {
  await withBrowserHost(locationFixture(), async host => {
    await openWorkspace(page, host);
    await page.route('**/api/v1/settings/workspace', route => route.fulfill({
      status: 404, json: { error: 'Unknown endpoint.' }
    }), { times: 1 });
    await send(page, '/settings');
    await expect(page.getByRole('tab', { name: 'Account', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Project workspace', { exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Workspace' });
    await expect(panel.getByRole('alert')).toContainText('Update or restart the Pilot server');
    await panel.getByRole('button', { name: 'Retry workspace settings' }).click();
    await expect(panel.getByLabel('This machine', { exact: true })).toBeVisible();
    await expect(panel.getByLabel('SSH machine', { exact: true })).toBeVisible();
    await expect(panel.getByRole('alert')).toHaveCount(0);
  });
});

test('pins the displayed location and project and keeps stale drafts on their original machine', async ({ page, context, isMobile }) => {
  await withBrowserHost(locationFixture(), async host => {
    await openWorkspace(page, host);
    const chip = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('No workspace');
    await send(page, '/settings');
    const workspaceTab = page.getByRole('tab', { name: 'Workspace', exact: true });
    await workspaceTab.click();
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    const local = preferences.getByLabel('This machine', { exact: true });
    const ssh = preferences.getByLabel('SSH machine', { exact: true });
    const save = preferences.getByRole('button', { name: 'Save changes' });
    await expect(local).not.toBeChecked();
    await expect(preferences).toContainText('pilot@chat');
    await expect(preferences).toContainText('/remote/projects');
    await expect(preferences).toContainText('including chats, the saved model login, API keys and tokens');
    await local.check();
    await ssh.check();
    await page.getByRole('tab', { name: 'Extensions' }).click();
    await expect(preferences).toBeHidden();
    await workspaceTab.click();
    await expect(local).toBeChecked();
    await expect(ssh).toBeChecked();
    const location = preferences.getByLabel('Default for new chats');
    await expect(location).toHaveValue('local');
    if (isMobile) expect((await location.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await save.click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pilot-scratch');
    await chip.click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveValue('local');
    await page.getByRole('combobox', { name: 'Project', exact: true }).fill('Discourse');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, '/model');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await page.reload();
    await send(page, 'Use my local checkout');
    await expect(page).toHaveURL(/chats\/\d+/);
    const pinnedUrl = page.url();
    const chat = await page.request.get(pinnedUrl.replace('/chats/', '/api/v1/conversations/'));
    expect(await chat.json()).toMatchObject({ location: 'local', project: 'Discourse' });
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');

    const draft = await context.newPage();
    await draft.goto(host.url + 'chats/new');
    const text = draft.getByRole('textbox', { name: 'Message', exact: true });
    await text.fill('Use the default project');
    const destination = draft.getByRole('button', { name: /^Runtime settings/ });
    await expect(draft.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pilot-scratch');
    const untouched = await context.newPage();
    await untouched.goto(host.url + 'chats/new');
    await expect(untouched.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pilot-scratch');
    await send(page, '/settings');
    await workspaceTab.click();
    await local.uncheck();
    await expect(ssh).toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveCount(0);
    await save.click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page).toHaveURL(pinnedUrl);
    await expect(page.getByText(/Restore the project or its access in Settings, or switch workspaces beside the chat title/)).toBeVisible();
    await chip.click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Project', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Close runtime settings' }).click();

    await expect(draft.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await expect(untouched.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pilot-scratch');
    await expect(draft.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pilot-scratch');
    await expect(text).toHaveValue('Use the default project');
    await destination.click();
    await draft.getByRole('combobox', { name: 'Location', exact: true }).selectOption('ssh');
    await expect(draft.getByRole('combobox', { name: 'Project', exact: true })).toHaveValue('pilot-scratch');
    await expect(draft.getByLabel('Workspace approvals')).toHaveValue('ask');
    await draft.getByRole('button', { name: 'Close runtime settings' }).click();
    const creation = draft.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await draft.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await creation).postDataJSON()).toMatchObject({ location: 'ssh', project: 'pilot-scratch' });
    await expect(draft).toHaveURL(/chats\/\d+/);
    await draft.reload();
    await expect(draft.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pilot-scratch');
    await page.getByRole('button', { name: 'Open workspace settings' }).click();
    await expect(workspaceTab).toBeFocused();
    await local.check();
    await save.click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByText(/Restore the project or its access in Settings, or switch workspaces beside the chat title/)).toBeHidden();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');
  });
});

test('an open chat sees its pinned workspace recover after a change outside the browser', async ({ page }) => {
  const options = locationFixture();
  const locations = options.workspaceApproval.locations;
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    await page.getByRole('checkbox', { name: 'This machine', exact: true }).check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Workspace settings saved.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pilot-scratch');
    await runtime.click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, 'Use this checkout');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const warning = page.getByText(/Restore the project or its access in Settings, or switch workspaces beside the chat title/);
    const update = (enabled: WorkspaceLocation[]) => page.request.put(host.url + 'api/v1/settings/workspace', {
      headers: { Origin: new URL(host.url).origin },
      data: { revision: locations.settings().revision, enabled, defaultLocation: enabled[0] ?? null }
    });
    await expect(await update([])).toBeOK();
    await expect(warning).toBeVisible();
    await page.reload();
    await expect(warning).toBeVisible();
    await expect(await update(['local'])).toBeOK();
    await expect(warning).toBeHidden();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pilot-scratch');
  });
});

test('a competing settings save restores the winning selection and lets the owner try again', async ({ page }) => {
  await withBrowserHost(locationFixture(), async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Workspace' });
    const local = panel.getByLabel('This machine', { exact: true });
    const ssh = panel.getByLabel('SSH machine', { exact: true });
    const save = panel.getByRole('button', { name: 'Save changes' });
    await local.check();
    await expect(await page.request.put(host.url + 'api/v1/settings/workspace', {
      headers: { Origin: new URL(host.url).origin }, data: { revision: 0, enabled: ['ssh'], defaultLocation: 'ssh' }
    })).toBeOK();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(local).toBeChecked();
    await save.click();
    await expect(panel.getByRole('alert')).toContainText('Another session');
    await expect(local).not.toBeChecked();
    await expect(ssh).toBeChecked();
    await expect(save).toBeDisabled();
    await local.check();
    await save.click();
    await expect(panel.getByRole('status')).toHaveText('Workspace settings saved.');
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await expect(await page.request.put(host.url + 'api/v1/settings/workspace', {
      headers: { Origin: new URL(host.url).origin }, data: { revision: 2, enabled: ['local'], defaultLocation: 'local' }
    })).toBeOK();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(ssh).not.toBeChecked();
  });
});

test('asks before Settings or Routines closes over unsaved changes and keeps focus inside after saving', async ({ page }) => {
  await withBrowserHost(locationFixture(), async host => {
    const questions: string[] = [];
    let discard = false;
    page.on('dialog', question => { questions.push(question.message()); return discard ? question.accept() : question.dismiss(); });
    await openWorkspace(page, host);
    const dialog = page.locator('dialog.workspace-dialog[open]');
    async function closes(close: string, change: () => Promise<void>) {
      const field = dialog.locator('input').first();
      const ways = [() => page.keyboard.press('Escape'), () => page.keyboard.press('Escape'), () => page.mouse.click(8, 8),
        () => dialog.getByRole('button', { name: close }).click()];
      for (const way of ways) {
        questions.length = 0;
        await way();
        expect(questions).toEqual(['Discard changes?']);
        await expect(field).toBeVisible();
      }
      discard = true;
      await ways[0]();
      await expect(dialog).toBeHidden();
      discard = false;
      await change();
    }

    const local = dialog.getByLabel('This machine', { exact: true });
    const openSettings = async () => {
      await send(page, '/settings');
      await dialog.getByRole('tab', { name: 'Workspace', exact: true }).click();
    };
    await openSettings();
    await local.check();
    await closes('Close settings', openSettings);
    await expect(local).not.toBeChecked();
    await local.check();
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Workspace settings saved.');
    await expect(dialog.getByRole('heading', { name: 'Project workspace' })).toBeFocused();
    questions.length = 0;
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await send(page, 'Hello');
    await expect(page).toHaveURL(/chats\/\d+/);
    const openEditor = async () => {
      await send(page, '/routines');
      await dialog.getByRole('button', { name: 'New routine' }).click();
    };
    await openEditor();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(questions).toEqual([]);
    await openEditor();
    await dialog.getByLabel('Name', { exact: true }).fill('Weekly report');
    await closes('Close routines', openEditor);
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('');
  });
});

test('keeps SSH setup under Advanced and explicitly creates chats with the workspace off', async ({ page }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  const setup = 'Configure a pinned host key on the server and restart Pilot.';
  settings.locations = settings.locations.map(row => row.id === 'ssh' ? { id: 'ssh', setup } : row);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    await expect(preferences.getByRole('checkbox', { name: 'SSH machine', exact: true })).toHaveCount(0);
    await expect(preferences.getByRole('checkbox', { name: 'This machine' })).not.toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveCount(0);
    await expect(preferences.getByText(setup)).toBeHidden();
    await preferences.getByText('Advanced', { exact: true }).click();
    await expect(preferences.getByText(setup)).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await page.getByRole('button', { name: /^Runtime settings/ }).click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    const creation = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await send(page, 'Chat without a workspace');
    expect((await creation).postDataJSON()).toMatchObject({ location: 'none' });
    await expect(page).toHaveURL(/chats\/\d+/);
  });
});

test('retries an unavailable SSH workspace and retains the saved default after a failed change', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['ssh'];
  prefs.defaultLocation = 'ssh';
  prefs.locations.find(item => item.id === 'ssh')!.error = 'SSH connection timed out.';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('Keep this on the build machine');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'review workspace settings' }).click();
    await expect(page.getByRole('tab', { name: 'Workspace', exact: true })).toHaveAttribute('aria-selected', 'true');
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    await expect(preferences).toContainText('SSH connection timed out.');
    await preferences.getByRole('button', { name: 'Retry connection' }).click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    const local = preferences.getByLabel('This machine', { exact: true });
    await local.check();
    await preferences.getByLabel('Default for new chats').selectOption('local');
    await page.route('**/settings/workspace', route => route.fulfill({ status: 503, json: { error: 'The local projects folder is read-only.' } }), { times: 1 });
    await preferences.getByRole('button', { name: 'Save changes' }).click();
    await expect(preferences.getByRole('alert')).toHaveText('The local projects folder is read-only.');
    await expect(local).not.toBeChecked();
    await expect(preferences.getByLabel('SSH machine', { exact: true })).toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pilot-scratch');
    await expect(message).toHaveValue('Keep this on the build machine');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  });
});

test('recovers an SSH draft and its lost create reply after the default changes', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local', 'ssh'];
  prefs.defaultLocation = 'ssh';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pilot-scratch');
    const headers = { Origin: new URL(host.url).origin };
    const settings = { model: 'faux/faux-1', thinkingLevel: null, location: 'ssh' as const, project: 'Old checkout' };
    const attempt = { ...settings, title: 'Continue the original checkout', requestId: crypto.randomUUID() };
    const created = await page.request.post(host.url + 'api/v1/conversations', { headers, data: attempt });
    await expect(created).toBeOK();
    const original: ConversationSnapshot = await created.json();
    const chatApi = host.url + 'api/v1/conversations/' + original.id;
    await expect(await page.request.patch(chatApi, { headers, data: { yolo: true } })).toBeOK();
    const stale = await page.request.post(host.url + 'api/v1/conversations', {
      headers, data: { ...attempt, yolo: false, firstMessage: { text: attempt.title } }
    });
    expect(stale.status()).toBe(409);
    expect((await (await page.request.get(chatApi)).json()).messages).toEqual([]);
    await expect(await page.request.put(host.url + 'api/v1/settings/workspace', {
      headers, data: { revision: prefs.revision, enabled: prefs.enabled, defaultLocation: 'local' }
    })).toBeOK();
    await page.evaluate(({base, settings, attempt}) => {
      sessionStorage.setItem('pilot.draft:v2:' + base + ':', JSON.stringify({
        text: attempt.title, attachments: [], settings, creation: attempt
      }));
    }, {base: new URL(host.url).pathname, settings, attempt});
    await page.reload();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · Old checkout');
    const creation = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await creation).postDataJSON()).toMatchObject({ ...attempt, location: 'ssh' });
    await expect(page).toHaveURL(host.url + 'chats/' + original.id);
    await expect.poll(async () => (await (await page.request.get(chatApi)).json()).yolo).toBeUndefined();
    // A reload before the message itself is accepted would keep it as a draft that blocks the next one.
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await expect(message).toBeEditable();

    // A separate chat here must not switch to the new default, or inherit automatic approvals.
    const chosen = { ...settings, model: 'faux/reasoner', thinkingLevel: 'high' as const };
    await page.route('**/api/v1/models', route => route.fulfill({ json: [
      { id: chosen.model, name: 'Reasoner', provider: 'faux', reasoning: true, thinkingLevels: ['high'] }
    ] }));
    await streamSnapshot(page, { ...original, ...chosen, yolo: true, offline: true });
    await page.reload();
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(runtime).toHaveAccessibleName(/YOLO, web access off/);
    await send(page, '/new');
    await message.fill('Local draft');
    await page.goBack();
    await message.press('Control+k');
    const here = page.getByRole('option', { name: 'New chat in this project /new-here' });
    await expect(here).toBeVisible();
    page.once('dialog', dialog => dialog.dismiss());
    await here.click();
    await page.goForward();
    await expect(message).toHaveValue('Local draft');
    await page.goBack();
    page.once('dialog', dialog => dialog.accept());
    await send(page, '/new-here');
    await expect(page).toHaveURL(host.url + 'chats/new');
    await expect(message).toHaveValue('');
    await page.setViewportSize({ width: 550, height: 800 });
    await expect(page.getByRole('button', { name: /^Workspace, / })).toHaveText('SSH machine · Old checkout', { useInnerText: true });
    await expect(runtime).toHaveAccessibleName(/Reasoner, SSH machine · Old checkout, thinking High, web access off$/);
    options.workspaceApproval.locations.settings().enabled = ['local'];
    const retry = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await send(page, 'Stay on SSH');
    expect((await retry).postDataJSON()).toMatchObject({ ...chosen, yolo: false, offline: true });
    await expect(page.getByRole('alert')).toContainText('SSH machine is unavailable');
    await expect(message).toHaveValue('Stay on SSH');
  });
});

test('keeps composer and picker controls touch-sized on narrow screens and wide touchscreens', async ({ page, isMobile }) => {
  // Exercise each condition independently with a narrow desktop and a wide mobile viewport.
  await page.setViewportSize({ width: isMobile ? 1024 : 540, height: 900 });
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.enabled = ['local'];
  settings.defaultLocation = 'local';
  async function checkTarget(control: Locator) {
    const { width, height } = (await control.boundingBox())!;
    expect(Math.min(width, height), control.toString()).toBeGreaterThanOrEqual(44);
  }
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await checkTarget(page.getByRole('button', { name: 'Attach files' }));
    await checkTarget(page.getByRole('button', { name: 'Send', exact: true }));
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await checkTarget(runtime);
    await runtime.click();
    const closeRuntime = page.getByRole('button', { name: 'Close runtime settings' });
    await checkTarget(closeRuntime);
    await checkTarget(page.getByRole('combobox', { name: 'Model', exact: true }));
    await checkTarget(page.getByLabel('Project', { exact: true }));
    await closeRuntime.click();

    const workspace = page.getByRole('button', { name: /^Workspace, / });
    await checkTarget(workspace);
    await workspace.click();
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await checkTarget(dialog.getByRole('button', { name: 'Close workspace' }));
    await checkTarget(dialog.getByLabel('Project', { exact: true }));
    const use = dialog.getByRole('button', { name: 'Use workspace' });
    await checkTarget(use);

    await dialog.getByRole('radio', { name: 'No workspace' }).check();
    await use.click();
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(workspace).toHaveAccessibleName('Workspace, No workspace');
    await checkTarget(workspace);
    expect((await workspace.boundingBox())!.y).toBe((await runtime.boundingBox())!.y);
  });
});

test('switches workspaces in one conversation, keeps the draft and history and resets approvals', async ({ page, isMobile }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['docker', 'local'];
  prefs.defaultLocation = 'docker';
  prefs.defaultYolo = true;
  options.workspaceApproval.locations.binding('local')!.changes = async (_, probe) => ({ omitted: false, files: probe ? [] : [
    { path: 'src/\u202e<img>.ts"`\nignore\u200b', plus: 1, minus: 1, binary: false,
      lines: [[12, 13, ' function test() {'], [13, 0, '-\treturn before;'], [0, 14, '+\treturn after\u200b;']] }
  ] });
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const chip = page.getByRole('button', { name: /^Workspace, / });
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    const switchButton = dialog.getByRole('button', { name: 'Switch workspace' });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await expect(chip).toContainText('Docker');
    await expect(page.locator('[data-pilot-region="composer"] .workspace-chip')).toBeVisible();
    await chip.click();
    await expect(dialog.getByRole('radio', { name: 'SSH machine' })).toHaveCount(0);
    await dialog.getByRole('radio', { name: 'No workspace' }).check();
    await dialog.getByRole('button', { name: 'Use workspace' }).click();
    await expect(chip).toContainText('No workspace');
    await chip.click();
    await dialog.getByRole('radio', { name: 'Docker' }).check();
    await dialog.getByRole('button', { name: 'Use workspace' }).click();
    await send(page, 'Remember this conversation');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const url = page.url();
    await expect(chip).toBeEnabled();
    await expect(page.locator('[data-pilot-region="header"] .workspace-chip')).toBeVisible();
    await expect(page.locator('[data-pilot-region="composer"] .workspace-chip')).toHaveCount(0);
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await message.fill('My unsent draft');
    await chip.click();
    await dialog.getByRole('radio', { name: 'This machine' }).check();
    await expect(dialog).toContainText('Files and routines stay');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(chip).toContainText('Docker');
    await chip.click();
    await dialog.getByRole('radio', { name: 'This machine' }).check();
    const project = dialog.getByLabel('Project', { exact: true });
    await project.fill('../invalid');
    await expect(switchButton).toBeDisabled();
    await project.fill('My project');
    // Another tab enables YOLO after the switch clears approvals but before the PATCH reply arrives.
    const endpoint = url.replace('/chats/', '/api/v1/conversations/');
    await page.route(endpoint + '?summary=1', async route => {
      const response = await route.fetch();
      await expect(chip).toHaveAccessibleName('Workspace, This machine · My project');
      await expect(runtime).not.toHaveAccessibleName(/YOLO/);
      const headers = { Origin: new URL(host.url).origin };
      await expect(await page.request.patch(endpoint, { headers, data: { yolo: true, workspaceRevision: 1 } })).toBeOK();
      await expect(runtime).toHaveAccessibleName(/YOLO/);
      await route.fulfill({ response });
    }, { times: 1 });
    await switchButton.click();
    await expect(message).toBeEditable();
    await expect(chip).toHaveAccessibleName('Workspace, This machine · My project');
    await expect(chip).toBeInViewport({ ratio: 1 });
    expect(await chip.locator('span').first().evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true);
    await expect(page).toHaveURL(url);
    await expect(message).toHaveValue('My unsent draft');
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    const change = page.getByText('Workspace changed from Docker to This machine · My project.', { exact: true });
    await expect(change).toBeVisible();
    await page.reload();
    await expect(change).toBeVisible();
    await expect(page.getByRole('article').getByText('Remember this conversation', { exact: true })).toBeVisible();
    const show = page.getByRole('button', { name: 'Show sidebar' });
    const changes = page.getByRole('dialog', { name: 'Changes', exact: true });
    if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
    await show.click();
    await page.getByRole('tab', { name: 'Changes' }).click();
    await expect(changes.locator('summary')).toContainText('\\u202e<img>.ts');
    const lines = changes.getByRole('table', { name: 'Changed lines' });
    await expect(lines.locator('mark')).toHaveText(['before', 'after\\u200b']);
    expect(await lines.textContent()).toContain('\treturn after\\u200b;');
    expect(await changes.evaluate(el => el.matches(':modal'))).toBe(isMobile);
    if (isMobile) {
      expect((await changes.boundingBox())!.width).toBe(390);
      expect((await changes.getByRole('button', { name: 'Close sidebar' }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await page.keyboard.press('Escape');
      await expect(show).toBeFocused();
      await show.click();
      await page.goBack();
      await expect(show).toBeFocused();
      await page.goForward();
      await expect(changes).toBeVisible();
    }
    await changes.getByRole('button', { name: 'Ask for a review' }).click();
    await expect(message).toBeFocused();
    await expect(message).toHaveValue(/^My unsent draft\n\nReview the changes made since this chat first changed a file[^<]*files\.$/);
    const draft = await message.inputValue();
    await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
      name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes')
    });
    const old = lines.getByRole('button', { name: 'Comment on old line 13' });
    const added = lines.getByRole('button', { name: 'Comment on new line 14' });
    if (isMobile) await show.click();
    await changes.locator('summary').press('Tab');
    await expect(old).toBeFocused();
    await old.press('ArrowDown');
    await expect(added).toBeFocused();
    await expect(lines.locator('button[tabindex="0"]')).toHaveCount(1);
    await added.press('Enter');
    const comment = lines.getByRole('textbox');
    await expect(comment).toBeFocused();
    await expect(comment).toHaveAccessibleName('Comment on new line 14');
    await comment.fill('Keep the old name.');
    if (isMobile) {
      expect((await old.boundingBox())!.width).toBeGreaterThanOrEqual(44);
      await old.tap();
    } else await old.click();
    await expect(comment).toHaveAccessibleName('Comment on old line 13 to new line 14');
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-comment.png` });
    await lines.getByRole('button', { name: 'Add to message' }).click();
    // The owner goes on with the next comment, so Changes stays.
    await expect(old).toBeFocused();
    await expect(comment).toHaveCount(0);
    if (isMobile) await page.keyboard.press('Escape');
    await expect(message).toHaveValue(draft + '\n\nIn `src/\\u202e<img>.ts\\"\\u0060\\nignore\\u200b`, old line 13 to new line 14:\n\n'
      + '```diff\n-\treturn before;\n+\treturn after\\u200b;\n```\n\nKeep the old name.');
    await page.getByRole('button', { name: 'Remove plan.txt' }).click();
    await chip.click();
    await dialog.getByRole('radio', { name: 'No workspace' }).check();
    await switchButton.click();
    await expect(chip).toContainText('No workspace');
    await expect(changes).toHaveCount(0);
    if (isMobile) await expect(show).toBeVisible();
    else await expect(page.getByRole('tab', { selected: true })).toHaveText(/Tasks|Info/);
    await send(page, '/new');
    await expect(chip).toContainText('Docker');
    expect(prefs.defaultLocation).toBe('docker');
  });
});

// Changes limits reads to one every two seconds.
async function refreshChanges(page: Page, name = 'Refresh changes') {
  await page.getByRole('button', { name, exact: true }).click();
  await page.clock.fastForward(2000);
}

test('opens Changes on this chat, switches to the last reply and reviews what it shows', async ({ page, isMobile }) => {
  await page.clock.install();
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['local'], defaultLocation: 'local', defaultYolo: true });
  const change = (path: string): ProjectChanges => ({ omitted: false,
    files: [{ path, plus: 1, minus: 0, binary: false, lines: [[0, 1, '+export const name = 1;']] }] });
  const slow = Promise.withResolvers<void>();
  let answer: ProjectChanges = change('renamed.ts'), whole: ProjectChanges = change('started.ts');
  const local = options.workspaceApproval.locations.binding('local')!;
  local.changes = async () => change('earlier.ts');
  local.replies = { begin: async () => {}, end: async () => {}, changes: async ({ id }) => id === undefined ? whole : answer, undo: async () => undefined };
  await withBrowserHost({ ...options, mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
    : fauxAssistantMessage(fauxToolCall('bash', { command: 'rename' }), { stopReason: 'toolUse' }) }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Rename it.');
    await expect(page.getByRole('article').getByText('Done.', { exact: true })).toBeVisible();
    await send(page, '/changes');
    const view = page.getByRole('combobox', { name: 'Changes to show' });
    const files = page.locator('summary.activity-heading');
    await expect(view).toHaveValue('chat');
    await expect(files).toHaveText([/started\.ts/]);
    // A slow answer for the view that was left never replaces the new one.
    await page.route('**/changes?*', async route => {
      const response = await route.fetch();
      if (route.request().url().includes('view=reply')) return route.fulfill({ response });
      await slow.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    const reading = page.waitForRequest('**/changes?*view=chat');
    await refreshChanges(page);
    await reading;
    await view.selectOption('Last reply');
    await expect(files).toHaveText([/renamed\.ts/]);
    slow.resolve();
    await expect(files).toHaveText([/renamed\.ts/]);
    await page.getByRole('button', { name: 'Ask for a review' }).click();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(/^Review the changes from your last reply for/);
    if (isMobile) await send(page, '/changes'); // The view stays as chosen.
    answer = { files: [], omitted: false };
    await refreshChanges(page);
    await expect(page.getByText('The files match the start of the last reply.')).toBeVisible();
    answer = { files: [], omitted: false, unavailable: true };
    await refreshChanges(page);
    await expect(page.getByText('Pilot has no copy of the project from before the last reply.')).toBeVisible();
    await view.selectOption('In this chat');
    await expect(files).toHaveText([/started\.ts/]);
    await page.getByRole('textbox', { name: 'Message' }).fill('');
    await page.getByRole('button', { name: 'Ask for a review' }).click();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(/^Review the changes made since this chat first changed a file for/);
    if (isMobile) await send(page, '/changes');
    whole = { files: [], omitted: false };
    await refreshChanges(page);
    await expect(page.getByText(/The files match the copy Pilot saved/)).toBeVisible();
    whole = { files: [], omitted: false, unavailable: true };
    await refreshChanges(page);
    await expect(page.getByText(/no copy of the project from the start of this chat/)).toBeVisible();
    await page.getByRole('button', { name: 'Show since last commit' }).click();
    await expect(view).toHaveValue('commit');
    await expect(view).toBeFocused();
    await expect(files).toHaveText([/earlier\.ts/]);
    await page.getByRole('textbox', { name: 'Message' }).fill('');
    await page.getByRole('button', { name: 'Ask for a review' }).click();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(/^Review the changes since the last commit for/);
  });
});

test('undoes the last reply after asking, and says what it left alone', async ({ page, isMobile }) => {
  await page.clock.install();
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['local'], defaultLocation: 'local', defaultYolo: true });
  const row = (path: string) => ({ path, plus: 1, minus: 0, binary: false, lines: [[0, 1, '+export const name = 1;']] as [number, number, string][] });
  let answer: ProjectChanges = { files: [row('one.ts'), row('two.ts')], omitted: false, undo: 'first' };
  const asked: string[] = [], release = Promise.withResolvers<void>();
  const local = options.workspaceApproval.locations.binding('local')!;
  local.changes = async () => answer;
  local.replies = { begin: async () => {}, end: async () => {}, changes: async ({ id }) => id === undefined ? { ...answer, undo: undefined } : answer,
    undo: async (_, expected) => {
      asked.push(expected);
      if (expected === 'first') return;
      await release.promise;
      answer = { files: [row('two.ts')], omitted: false, undo: 'third' };
      return { restored: { count: 1, paths: ['one.ts'] }, kept: { count: 1, paths: ['two.ts'] }, omitted: false };
    } };
  await page.addInitScript(() => localStorage.setItem('pilot.panel:' + location.pathname, JSON.stringify({ width: 320 })));
  await withBrowserHost(options, async host => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
    await openWorkspace(page, host);
    await send(page, 'Hello');
    await expect(page.getByText('Local echo: Hello', { exact: true })).toBeVisible();
    await send(page, '/changes');
    const panel = page.getByRole('tabpanel', { name: 'Changes' });
    const view = panel.getByRole('combobox'), undo = panel.getByRole('button', { name: 'Undo the last reply’s changes' });
    const files = panel.locator('summary.activity-heading'), outcome = panel.getByRole('status').first();
    await expect(files).toHaveCount(2);
    await expect(undo).toHaveCount(0);
    await view.selectOption('Last reply');
    await expect(undo).toBeVisible();
    // Every control still fits next to the others.
    const boxes = await Promise.all([view, panel.getByRole('button', { name: 'Ask for a review' }), undo, panel.getByRole('button', { name: 'Refresh changes' })]
      .map(async item => (await item.boundingBox())!));
    for (const [i, box] of boxes.slice(1).entries()) expect(box.x).toBeGreaterThanOrEqual(boxes[i].x + boxes[i].width - 1);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    let question = '';
    page.once('dialog', dialog => { question = dialog.message(); void dialog.dismiss(); });
    await undo.click();
    expect(question).toContain('Files that changed later stay as they are');
    expect(asked).toEqual([]);
    page.on('dialog', dialog => void dialog.accept());
    // The list on screen can be older than the project.
    answer = { ...answer, undo: 'second' };
    await undo.click();
    await expect(outcome).toHaveText('These changes are out of date. Check them again before you undo them.');
    // Undo stays there while the page reads the new list, and until then it would send the old token again.
    await expect(panel.getByRole('button', { name: 'Refresh changes' })).toBeEnabled();
    await undo.click();
    await expect(outcome).toHaveText('Undoing the changes…');
    await expect(undo).toBeDisabled();
    release.resolve();
    const text = 'Undid the last reply’s changes to 1 file. Left 1 file alone, because it changed later or Pilot can’t restore it exactly: two.ts.';
    await expect(outcome).toHaveText(text);
    await page.clock.fastForward(2000);
    await expect(files).toHaveText([/two\.ts/]);
    expect(asked).toEqual(['first', 'second']);
    await expect(panel.getByRole('button', { name: 'Refresh changes' })).toBeFocused();
    await view.selectOption('In this chat');
    await expect(outcome).toHaveText('');
    if (isMobile) await page.keyboard.press('Escape');
    await expect(page.getByRole('article').getByText(text)).toBeVisible();
    await expect(page.getByText('Local echo: Hello', { exact: true })).toBeVisible();
  });
});

test('keeps the menu, message and buttons of Changes apart in a narrow sidebar', async ({ page, isMobile }) => {
  await page.clock.install();
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['local'], defaultLocation: 'local' });
  let answer: ProjectChanges = { files: [], omitted: false, unavailable: true };
  options.workspaceApproval.locations.binding('local')!.changes = async () => answer;
  await page.addInitScript(() => localStorage.setItem('pilot.panel:' + location.pathname, JSON.stringify({ width: 320 })));
  await withBrowserHost(options, async host => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
    await openWorkspace(page, host);
    await send(page, 'Hello');
    await expect(page.getByText('Local echo: Hello', { exact: true })).toBeVisible();
    await send(page, '/changes');
    const panel = page.getByRole('tabpanel', { name: 'Changes' });
    const menu = panel.getByRole('combobox'), refresh = panel.getByRole('button', { name: 'Refresh changes' });
    let width = 0;
    const apart = async (other: Locator) => {
      await expect(other).toBeVisible();
      const [box, text, button, wrap] = await Promise.all([menu, other, refresh, panel.locator('.select-wrap')].map(async item => (await item.boundingBox())!));
      expect(text.x >= box.x + box.width || text.y >= box.y + box.height).toBe(true);
      expect(text.x + text.width <= button.x || text.y >= button.y + button.height).toBe(true);
      // The arrow is placed from the wrap.
      expect(Math.abs(box.width - wrap.width)).toBeLessThan(1);
      // The menu never gives up space, so its label stays whole.
      expect(box.width).toBeCloseTo(width ||= box.width);
      expect(button.y).toBeLessThan(box.y + box.height);
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    };
    await apart(panel.getByText('No changes yet'));
    await expect(panel.getByRole('button', { name: 'Show since last commit' })).toHaveCount(0);
    answer = { files: [], omitted: false };
    await menu.selectOption('Since last commit');
    width = 0;
    await apart(panel.getByText('The files match the last commit.'));
    answer = { files: [], omitted: true };
    await refreshChanges(page);
    await apart(panel.getByText(/Some changes are missing/));
    await page.route('**/changes?*', route => route.fulfill({ status: 503, json: { error: 'Try later.' } }), { times: 1 });
    await refreshChanges(page);
    await apart(panel.getByText('Try later.'));
    const path = 'src/components/settings/preferences/appearance/index.ts';
    answer = { omitted: false, files: [
      { path, plus: 2, minus: 0, binary: false, lines: [[0, 1, '+export {};'], [0, 0, '…'], [0, 14, '+// End']] },
      { path: 'test.ts', plus: 1, minus: 1, binary: false, lines: [[1, 0, '-old'], [0, 1, '+new']] }
    ] };
    await refreshChanges(page, 'Try again');
    await apart(panel.getByRole('button', { name: 'Ask for a review' }));
    await expect(refresh).toBeFocused();
    await expect(panel.getByText('2 files changed').locator('..')).toContainText(/\+3.*−1/);
    const first = panel.locator('summary').first();
    await expect(first.locator('code')).toHaveText(path);
    await expect(first).not.toContainText('−0');
    await first.press('Tab');
    await page.keyboard.press('ArrowDown');
    await expect(panel.getByRole('button', { name: 'Comment on new line 14' })).toBeFocused();
  });
});

test('opens the published file first and checks for Git on opening without reading a diff', async ({ page }) => {
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['local'], defaultLocation: 'local' });
  let git = false, probes = 0, reads = 0;
  options.workspaceApproval.locations.binding('local')!.changes = async (_, probe) => {
    if (probe) probes++; else reads++;
    return { files: [], omitted: false, noGit: git ? undefined : true };
  };
  await withBrowserHost(options, async host => {
    const chat = await seedChat(page, host, 'New project');
    chat.messages = [{ id: '12.0', role: 'tool', text: '', artifact: { id: '12', conversationId: chat.id, title: 'Counter' } }];
    await openSnapshot(page, host, chat);
    await expect(page.getByRole('region', { name: 'Counter' })).toBeVisible();
    const open = page.getByRole('button', { name: 'Show sidebar' });
    const close = page.getByRole('button', { name: 'Close sidebar' });
    const changes = page.getByRole('tab', { name: 'Changes' });
    const files = page.getByRole('tab', { name: 'Files' });
    expect(probes).toBe(0);
    await open.click();
    await expect(files).toBeFocused();
    await expect(changes).toHaveCount(0);
    expect(probes).toBe(1);
    chat.messages.push({ id: '13.0', role: 'assistant', text: 'The counter is ready.' });
    await refreshSnapshot(page);
    await expect(page.getByText('The counter is ready.')).toBeAttached();
    await expect(changes).toHaveCount(0);
    await page.getByRole('tab', { name: 'Info' }).click();
    await files.click();
    expect([probes, reads]).toEqual([1, 0]);
    await close.click();
    await send(page, '/changes');
    await expect(page.getByText(/isn’t a Git repository/)).toBeVisible();
    await expect(changes).toBeFocused();
    expect([probes, reads]).toEqual([1, 1]);
    await close.click();
    git = true;
    await open.click();
    await expect(changes).toBeVisible();
    await expect(files).toBeFocused();
    await close.click();
    await open.click();
    // The view the owner asked for last, now that there is one.
    await expect(changes).toBeFocused();
    await expect(page.getByText('No file changes')).toBeVisible();
    expect([probes, reads]).toEqual([2, 2]);
  });
});

test('keeps a focused Changes tab until focus moves and shows it on an inconclusive check', async ({ page }) => {
  const options = locationFixture();
  Object.assign(options.workspaceApproval.locations.settings(), { enabled: ['ssh'], defaultLocation: 'ssh' });
  const release = Promise.withResolvers<void>();
  let probes = 0;
  options.workspaceApproval.locations.binding('ssh')!.changes = async (_, probe) => {
    if (!probe) throw Error('Unexpected diff');
    await release.promise;
    if (++probes === 2) throw Error('Unavailable');
    return { files: [], omitted: probes === 3, noGit: true };
  };
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, 'No activity');
    await expect(page.getByText('Local echo: No activity', { exact: true })).toBeVisible();
    const info = page.getByRole('tab', { name: 'Info' });
    const changes = page.getByRole('tab', { name: 'Changes' });
    const open = page.getByRole('button', { name: 'Show sidebar' });
    const close = page.getByRole('button', { name: 'Close sidebar' });
    const check = () => page.waitForResponse(/changes\?.*probe=1/);
    const first = check();
    await open.click();
    await expect(info).toBeFocused();
    await info.press('Home');
    await expect(changes).toBeFocused();
    release.resolve();
    await first;
    await expect(changes).toBeFocused();
    await changes.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Files' })).toBeFocused();
    await expect(changes).toHaveCount(0);
    for (const expected of [503, 200]) {
      await close.click();
      const response = check();
      await open.click();
      expect((await response).status()).toBe(expected);
      await expect(changes).toBeVisible();
    }
  });
});

test('keeps project changes beside the chat and refreshes after a command @desktop', async ({ page }) => {
  await page.clock.install();
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local'];
  prefs.defaultLocation = 'local';
  let reads = 0;
  options.workspaceApproval.locations.binding('local')!.changes = async (_, probe) => ({ omitted: false, files: probe ? [] : [
    { path: 'index.ts', plus: 1, minus: 0, binary: false, edits: [], lines: [[0, 1, '+version ' + ++reads]] }
  ] });
  await withBrowserHost({ ...options, mockResponse: () => fauxAssistantMessage([
    fauxToolCall('bash', { command: 'pwd' }), fauxToolCall('bash', { command: 'ls' })
  ], { stopReason: 'toolUse' }) }, async host => {
    await page.route('**/api/v1/extensions', route => route.fulfill({ json: ['eclipse'] }));
    await page.route('**/extensions/eclipse/notes?*', route => route.fulfill({ json: { notes: [], total: 0 } }));
    await openWorkspace(page, host);
    await send(page, 'Check the project');
    const approve = page.getByRole('button', { name: 'Approve', exact: true });
    await expect(approve).toBeVisible();
    await page.keyboard.press('Control+k');
    const switcher = page.getByRole('combobox', { name: 'Search chats, actions and commands' });
    await switcher.fill('/changes');
    await page.getByRole('option', { name: 'Show changes /changes' }).click();
    const changes = page.getByRole('dialog', { name: 'Changes', exact: true });
    await expect(changes).toContainText('version 1');
    const work = (await page.locator('.work').boundingBox())!;
    expect(work.x + work.width).toBeLessThanOrEqual((await changes.boundingBox())!.x + 1);
    await decide(approve);
    await page.clock.fastForward(2000);
    await expect(changes).toContainText('version 2');
    const notes = page.getByRole('tab', { name: 'Notes' });
    const tasks = page.getByRole('tab', { name: 'Tasks' }), ask = page.getByRole('tab', { name: 'Ask', exact: true });
    await changes.getByRole('tab', { name: 'Changes' }).press('ArrowRight');
    await expect(tasks).toBeFocused();
    await tasks.press('Control+k');
    await expect(switcher).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tasks).toBeFocused();
    await expect(changes.getByRole('tab')).toHaveText(['Changes', 'Tasks', 'Files', 'Ask', 'Info', 'Notes']);
    await tasks.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(ask).toBeFocused();
    await ask.press('End');
    await expect(notes).toBeFocused();
    await page.clock.fastForward(2000);
    await expect(changes).toContainText('version 2');
    await notes.press('Enter');
    await expect(page.getByRole('tabpanel', { name: 'Notes' })).toContainText('No notes yet.');
    await notes.press('Control+.');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await approve.focus();
    await page.keyboard.press('Control+.');
    await expect(notes).toHaveAttribute('aria-selected', 'true');
    // Close gives the focus back to Approve. The same held Enter must not press it.
    await page.getByRole('button', { name: 'Close sidebar' }).focus();
    await page.keyboard.down('Enter');
    await expect(approve).toBeFocused();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.keyboard.press('Control+.');
    await page.reload();
    await expect(page.getByRole('region', { name: 'Workspace approval' })).toContainText('"command": "ls"');
    await expect(notes).toHaveAttribute('aria-selected', 'true');
    expect(reads).toBe(2);
    await notes.press('Home');
    await expect(notes).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Space');
    await expect(changes).toContainText('version 3');
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Changes' })).toHaveCount(0);
    await expect(page.getByRole('tab', { selected: true })).toHaveText('Info');
  });
});

test('closes an outdated workspace confirmation when another session switches the chat', async ({ page }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.enabled = ['local', 'docker'];
  settings.defaultLocation = 'docker';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, 'Start in Docker');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const id = page.url().split('/').pop();
    const chip = page.getByRole('button', { name: /^Workspace, / });
    await chip.click();
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await dialog.getByRole('radio', { name: 'This machine' }).check();
    await expect(dialog.getByRole('button', { name: 'Switch workspace' })).toBeEnabled();
    const url = host.url + 'api/v1/conversations/' + id;
    const headers = { Origin: new URL(host.url).origin };
    expect(await page.request.patch(url, { headers, data: { location: 'none', workspaceRevision: 0 } })).toBeOK();
    await expect(dialog).toBeHidden();
    await expect(chip).toHaveAccessibleName('Workspace, No workspace');
    await expect(page.getByText('Workspace changed from Docker to No workspace.')).toBeVisible();
    const message = page.waitForRequest(req => req.method() === 'POST' && req.url() === url + '/messages');
    await send(page, 'Continue without a workspace');
    expect((await message).postDataJSON()).toMatchObject({ workspaceRevision: 1 });
    await expect(page.getByText('Local echo: Continue without a workspace', { exact: true })).toBeVisible();
    // Another session can remove the tab under the keyboard before it is selected.
    expect(await page.request.patch(url, { headers, data: { location: 'docker', workspaceRevision: 1 } })).toBeOK();
    await expect(chip).toContainText('Docker');
    await page.keyboard.press('Control+.');
    const info = page.getByRole('tab', { name: 'Info' });
    await info.press('Enter');
    await info.press('Home');
    await expect(page.getByRole('tab', { name: 'Changes' })).toBeFocused();
    expect(await page.request.patch(url, { headers, data: { location: 'none', workspaceRevision: 2 } })).toBeOK();
    await expect(info).toBeFocused();
    await expect(info).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('Control+.');
    await chip.click();
    await dialog.getByRole('button', { name: 'Manage workspaces' }).click();
    await expect(page.getByRole('tab', { name: 'Workspace', exact: true })).toHaveAttribute('aria-selected', 'true');
  });
});
