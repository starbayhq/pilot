import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { loadWorkspaceLocations } from '../../packages/server/src/workspace-locations.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { lastMessage } from '../faux.ts';
import { authenticate } from './actions.ts';

test('commits chosen files with a drafted message, pushes them and links to the pull request', async ({ page }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.(), 'Local workspaces require an unprivileged Linux or macOS account.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-commit-')));
  const site = join(root, 'site'), dataDir = join(root, 'data'), remote = join(root, 'remote.git');
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: site })).stdout.trim();
  try {
    for (const path of [site, dataDir]) await mkdir(path);
    await git('init', '--quiet', '--initial-branch=main');
    for (const [name, value] of [['user.name', 'Owner'], ['user.email', 'owner@example.org'], ['commit.gpgSign', 'false'], ['core.hooksPath', '.git/hooks']]) await git('config', name, value);
    await writeFile(join(site, 'greet.txt'), 'Helo\n');
    await writeFile(join(site, 'AGENTS.md'), 'Start every commit with an emoji.\n');
    await git('add', '.');
    await git('commit', '--quiet', '--message=Start');
    await git('init', '--quiet', '--bare', '--initial-branch=main', remote);
    await git('remote', 'add', 'origin', remote);
    await git('push', '--quiet', 'origin', 'main');
    await git('switch', '--quiet', '--create', 'fix-greeting');
    const workspace = await loadWorkspaceLocations({ dataDir, enabledExtensions: ['pilot.coding', 'pilot.bash'] });
    const { locations } = workspace.workspaceApproval;
    await locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
    await locations.folders!.open(site);

    let request = '';
    await withBrowserHost({ ...workspace, mockResponse: ctx => {
      const text = JSON.stringify(ctx.messages);
      if (text.includes('<recent_subjects>')) { request = text; return fauxAssistantMessage('👋 Fix the greeting\n\nIt lacked a letter.'); }
      return lastMessage(ctx)?.role === 'user'
        ? fauxAssistantMessage(fauxToolCall('bash', { command: 'echo Hello > greet.txt; echo private > scratch.txt; echo KEY=1 > .env; echo KEY= > .env.example' }), { stopReason: 'toolUse' })
        : fauxAssistantMessage('Fixed the greeting.');
    } }, async host => {
      const api = await authenticate(page.request, host);
      await page.request.post(api + '/conversations', { headers: { Origin: new URL(api).origin }, data: { title: 'Greeting', project: 'site', yolo: true } });
      await page.goto(host.url);
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      await message.fill('Fix the greeting');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByText('Fixed the greeting.')).toBeVisible();

      await message.fill('/changes');
      await message.press('Enter');
      const panel = page.getByRole('tabpanel', { name: 'Changes' });
      await panel.getByRole('button', { name: 'Commit…' }).click();
      await expect(panel.getByText('On the branch fix-greeting')).toBeVisible();
      const text = panel.getByRole('textbox', { name: 'Commit message' });
      await expect(text).toBeFocused();
      await expect(panel.getByRole('button', { name: 'Commit 3 files' })).toBeDisabled();
      // A new file with secrets goes along only if the owner says so.
      await expect(panel.getByRole('checkbox', { name: '.env may hold a secret' })).not.toBeChecked();
      for (const name of [/^scratch\.txt/, /^\.env\.example/]) await panel.getByRole('checkbox', { name }).uncheck();
      await expect(panel.getByRole('checkbox', { name: '4 files' })).toHaveJSProperty('indeterminate', true);
      await panel.getByRole('button', { name: 'Draft message' }).click();
      await expect(text).toHaveValue('👋 Fix the greeting\n\nIt lacked a letter.');
      expect(request).toContain('+Hello');
      expect(request).toContain('Start every commit with an emoji.');
      expect(request).not.toMatch(/scratch\.txt +\||\+KEY=/);
      await expect(panel.getByRole('button', { name: 'Commit 1 file' })).toBeEnabled();
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-form.png` });

      // A hook that refuses says why, and the message stays.
      await writeFile(join(site, '.git/hooks/pre-commit'), '#!/bin/sh\necho "Run the formatter first" >&2\nexit 1\n', { mode: 0o755 });
      await panel.getByRole('button', { name: 'Commit 1 file' }).click();
      await expect(panel.getByRole('status').filter({ hasText: 'Nothing was committed. Run the formatter first' })).toBeVisible();
      await rm(join(site, '.git/hooks/pre-commit'));
      await panel.getByRole('button', { name: 'Commit 1 file' }).click();
      await expect(panel.getByRole('status').filter({ hasText: /^Committed 1 file as [0-9a-f]+\.$/ })).toBeVisible();
      expect(await git('log', '-1', '--format=%B', '--name-only')).toBe('👋 Fix the greeting\n\nIt lacked a letter.\n\n\ngreet.txt');
      await expect(panel.getByRole('button', { name: 'Commit…' })).toBeFocused();
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-push.png` });

      await panel.getByRole('button', { name: 'Push 1 commit to origin/fix-greeting' }).click();
      await expect(panel.getByRole('status').filter({ hasText: 'Pushed to origin/fix-greeting.' })).toBeVisible();
      await expect(panel.getByRole('button', { name: /^Push/ })).toHaveCount(0);
      expect(await git('ls-remote', '--heads', 'origin', 'fix-greeting')).toContain(await git('rev-parse', 'HEAD'));
      await git('remote', 'set-url', '--push', 'origin', 'git@github.com:acme/site.git');
      await panel.getByRole('button', { name: 'Refresh changes' }).click();
      const link = panel.getByRole('link', { name: 'Open a pull request' });
      await expect(link).toHaveAttribute('href', 'https://github.com/acme/site/compare/main...fix-greeting?expand=1');
      await expect(link).toHaveAttribute('target', '_blank');
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-pr.png` });
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
