import { authenticate, send } from './actions.ts';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { lastMessage } from '../faux.ts';
import { loadWorkspaceLocations } from '../../packages/server/src/workspace-locations.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { pdf } from '../../packages/server/test/pdf-fixture.ts';

const exec = promisify(execFile);

test('downloads a usable patch and resumes verification in the same checkout after the turn budget runs low', async ({ page }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.(), 'Local workspaces require an unprivileged Linux or macOS account.');
  const root = await mkdtemp(join(tmpdir(), 'pilot-patch-delivery-'));
  const checkout = join(root, 'projects', 'pilot-scratch');
  const clean = join(root, 'clean');
  try {
    await mkdir(checkout, { recursive: true });
    await mkdir(clean);
    await writeFile(join(checkout, 'greet.txt'), 'Helo\n');
    const report = pdf('BT /F1 10 Tf 5 50 Td (Hello) Tj ET');
    await writeFile(join(checkout, 'Résumé.pdf'), report);
    await exec('git', ['init', '--quiet'], { cwd: checkout });
    await exec('git', ['add', '--', 'greet.txt'], { cwd: checkout });
    await exec('git', ['checkout-index', '--all', '--prefix=' + clean + '/'], { cwd: checkout });

    const extensions = ['pilot.coding', 'pilot.bash'];
    const workspace = await loadWorkspaceLocations({ dataDir: root, enabledExtensions: extensions });
    await workspace.workspaceApproval.locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
    const calls = [
      fauxToolCall('edit', { path: 'greet.txt', edits: [{ oldText: 'Helo', newText: 'Hello' }] }),
      fauxToolCall('bash', { command: 'git diff -- greet.txt > greeting.patch' }),
      fauxToolCall('publish_file', { path: 'greeting.patch' }),
      fauxToolCall('publish_file', { path: 'Résumé.pdf' }),
      fauxToolCall('bash', { command: 'test -x ./missing-linter' })
    ];
    await withBrowserHost({ ...workspace, maxTurns: 6, mockResponse: ctx => {
      const results = ctx.messages.filter(m => m.role === 'toolResult');
      if (ctx.messages.filter(m => m.role === 'user').length === 2) {
        const last = lastMessage(ctx);
        if (last?.role === 'toolResult') {
          expect(last.isError).toBeFalsy();
          return fauxAssistantMessage('Verified the edited greeting in the same checkout.');
        }
        return fauxAssistantMessage(fauxToolCall('bash', { command: 'grep -Fx Hello greet.txt' }), { stopReason: 'toolUse' });
      }
      const call = calls[results.length];
      if (call) return fauxAssistantMessage(call, { stopReason: 'toolUse' });
      expect(results.map(result => Boolean(result.isError))).toEqual([false, false, false, false, true]);
      return fauxAssistantMessage('The patch is attached. The lint check could not run because the linter is missing.');
    } }, async host => {
      await authenticate(page.request, host);
      const created = await page.request.post(host.url + 'api/v1/conversations', {
        headers: { Origin: new URL(host.url).origin }, data: { location: 'local', project: 'pilot-scratch', yolo: true }
      });
      await expect(created).toBeOK();
      const { id } = await created.json();
      await page.goto(host.url + 'chats/' + id);
      await send(page, 'Fix the typo and give me the Git patch.');
      await expect(page.getByText('The patch is attached. The lint check could not run because the linter is missing.')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/WebRTC/)).toHaveCount(0);
      await page.reload();
      const downloaded = page.waitForEvent('download');
      await page.getByRole('region', { name: 'greeting.patch' }).getByRole('link').click();
      const download = await downloaded;
      expect(download.suggestedFilename()).toBe('greeting.patch');
      const patch = join(root, download.suggestedFilename());
      await download.saveAs(patch);
      await exec('git', ['apply', '--check', patch], { cwd: clean });
      await exec('git', ['apply', patch], { cwd: clean });
      expect(await readFile(join(clean, 'greet.txt'), 'utf8')).toBe('Hello\n');

      const link = page.getByRole('region', { name: 'Résumé.pdf' }).getByRole('link', { name: 'Download file' });
      const href = (await link.getAttribute('href'))!;
      const [saved] = await Promise.all([page.waitForEvent('download'), link.click()]);
      expect(saved.suggestedFilename()).toBe('Résumé.pdf');
      expect(await readFile(await saved.path())).toEqual(report);
      await page.getByRole('button', { name: 'Show sidebar' }).click();
      await page.getByRole('tab', { name: 'Files' }).click();
      const open = page.getByRole('tabpanel', { name: 'Files' }).getByRole('link', { name: /Résumé.pdf/ });
      await expect(open).toHaveAttribute('href', href);
      await expect(open).toHaveAttribute('target', '_blank');
      await expect(open).not.toHaveAttribute('download');
      expect((await page.request.head(new URL(href, host.url).href)).headers()['content-disposition']).toMatch(/^inline;/);
      await page.getByRole('button', { name: 'Close sidebar' }).click();

      await page.getByRole('button', { name: 'Resume response' }).click();
      await expect(page.getByText('Verified the edited greeting in the same checkout.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Resume response' })).toHaveCount(0);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
