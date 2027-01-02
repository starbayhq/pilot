import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { loadWorkspaceLocations } from '../../packages/server/src/workspace-locations.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { authenticate } from './actions.ts';

test('opens a file of the project, and nothing outside it', async ({ page }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.(), 'Local workspaces require an unprivileged Linux or macOS account.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-project-files-')));
  const site = join(root, 'site'), dataDir = join(root, 'data');
  try {
    for (const path of [dataDir, join(site, 'src')]) await mkdir(path, { recursive: true });
    await writeFile(join(site, 'src/page.html'), '<script>document.title = "pwned"</script>\n');
    await writeFile(join(root, 'secret.txt'), 'secret\n');
    const workspace = await loadWorkspaceLocations({ dataDir, enabledExtensions: ['pilot.coding', 'pilot.bash'] });
    const { locations } = workspace.workspaceApproval;
    await locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
    await locations.folders!.open(site);
    await withBrowserHost({ ...workspace, mockResponse: () => fauxAssistantMessage('Done.') }, async host => {
      const api = await authenticate(page.request, host);
      const file = (path: string) => page.request.get(api + '/settings/workspace/file?' + new URLSearchParams({ location: 'local', project: 'site', path }));
      for (const path of ['../secret.txt', join(root, 'secret.txt'), 'missing.txt', '.git/config', '']) expect((await file(path)).status(), path).toBe(409);
      // Opening the address itself downloads the page. It never runs with access to Pilot.
      const { 'content-type': type, 'content-disposition': disposition } = (await file('src/page.html')).headers();
      expect([type, disposition]).toEqual(['application/octet-stream', expect.stringMatching(/^attachment/)]);

      await page.request.post(api + '/conversations', { headers: { Origin: new URL(api).origin }, data: { title: 'Site', project: 'site' } });
      await page.goto(host.url);
      const panel = page.getByRole('tabpanel', { name: 'Files' });
      await page.getByRole('button', { name: 'Show sidebar' }).click();
      await page.getByRole('tab', { name: 'Files' }).click();
      const search = panel.getByRole('searchbox', { name: 'Open a project file' });
      await search.fill('page');
      await expect(panel.getByRole('button', { name: 'page.html src/' })).toBeVisible();
      await search.press('Enter');
      await expect(panel.locator('pre')).toHaveText('<script>document.title = "pwned"</script>');
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-file.png` });
      await panel.getByRole('button', { name: '‹ Files' }).click();
      await expect(search).toBeFocused();
      await search.fill('zzz');
      await expect(panel.getByText('No file has this name.')).toBeVisible();
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
