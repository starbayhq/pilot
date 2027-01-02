import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { loadWorkspaceLocations } from '../../packages/server/src/workspace-locations.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace } from './actions.ts';

test('mentions a project file with @', async ({ page }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.(), 'Local workspaces require an unprivileged Linux or macOS account.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-mentions-')));
  const site = join(root, 'site'), dataDir = join(root, 'data');
  try {
    for (const path of [dataDir, join(site, 'src/parts'), join(site, 'build')]) await mkdir(path, { recursive: true });
    for (const name of ['src/header.ts', 'src/parts/header copy.ts', 'build/header.js', '.header', 'readme.md', '.gitignore']) {
      await writeFile(join(site, name), name === '.gitignore' ? 'build\n' : 'x\n');
    }
    const workspace = await loadWorkspaceLocations({ dataDir, enabledExtensions: ['pilot.coding', 'pilot.bash'] });
    const { locations } = workspace.workspaceApproval;
    await locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
    await locations.folders!.open(site);
    await withBrowserHost({ ...workspace, mockResponse: () => fauxAssistantMessage('Done.') }, async host => {
      await openWorkspace(page, host);
      const message = page.getByRole('textbox', { name: 'Message', exact: true }), files = page.getByRole('listbox', { name: 'Project files' });
      await page.getByRole('button', { name: /^Workspace, / }).click();
      const picker = page.getByRole('dialog', { name: 'Workspace', exact: true });
      await picker.getByRole('combobox', { name: 'Project' }).fill('site');
      await picker.getByRole('button', { name: 'Use workspace' }).click();

      // Hidden and ignored files stay out, in a chat that doesn't exist yet.
      await message.pressSequentially('Compare @head');
      await expect(files.getByRole('option')).toHaveText(['header.ts src/', 'header copy.ts src/parts/']);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-mention.png` });
      await message.press('Enter');
      await expect(message).toHaveValue('Compare @src/header.ts ');
      await message.pressSequentially('with @copy');
      await files.getByRole('option').click();
      await expect(message).toHaveValue('Compare @src/header.ts with @"src/parts/header copy.ts" ');
      await expect(files).toHaveCount(0);
      // An address is not a mention, and neither is a name that no file has.
      await message.pressSequentially('for me@head.example and @nobody');
      await expect(files).toHaveCount(0);
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByText('Done.', { exact: true })).toBeVisible();
      await message.pressSequentially('@read');
      await expect(files.getByRole('option')).toHaveText(['readme.md ']);
      await message.press('Escape');
      await expect(files).toHaveCount(0);
      await expect(message).toHaveValue('@read');
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
