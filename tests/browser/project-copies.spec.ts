import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { loadWorkspaceLocations } from '../../packages/server/src/workspace-locations.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { lastMessage } from '../faux.ts';
import { openWorkspace } from './actions.ts';

const run = (command: string) => fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' });

test('does a job in a separate copy, moves the changes over and deletes the copy', async ({ page, isMobile }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.(), 'Local workspaces require an unprivileged Linux or macOS account.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-project-copies-')));
  const site = join(root, 'site'), dataDir = join(root, 'data'), plain = join(root, 'plain');
  const git = async (...args: string[]) => (await promisify(execFile)('git', ['-c', 'user.name=Pilot', '-c', 'user.email=test@example.org', ...args], { cwd: site })).stdout.trim();
  const read = (name: string) => readFile(join(site, name), 'utf8').catch(() => undefined);
  try {
    for (const path of [site, dataDir, plain]) await mkdir(path);
    await writeFile(join(site, 'greet.txt'), 'Helo\n');
    await writeFile(join(site, 'notes.txt'), 'Notes\n');
    await git('init', '--quiet', '--initial-branch=main');
    await writeFile(join(site, '.env'), 'KEY=1\n');
    await writeFile(join(site, '.gitignore'), '.env\n');
    await git('add', '.');
    await git('commit', '--quiet', '--message=Start');
    await writeFile(join(site, 'notes.txt'), 'My unfinished notes\n');
    const workspace = await loadWorkspaceLocations({ dataDir, enabledExtensions: ['pilot.coding', 'pilot.bash'] });
    const { locations } = workspace.workspaceApproval;
    await locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
    for (const path of [plain, site]) await locations.folders!.open(path);

    const check = 'grep -Fx Hello greet.txt';
    const replies = [run('echo Hello > greet.txt; echo Bye > bye.txt'), run(check), fauxAssistantMessage('Fixed the greeting.')];
    let system = '';
    await withBrowserHost({ ...workspace, mockResponse: ctx => {
      if (lastMessage(ctx)?.role === 'user') system = JSON.stringify(ctx.messages);
      return replies.shift() ?? fauxAssistantMessage('Done.');
    } }, async host => {
      await openWorkspace(page, host);
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      const chip = page.getByRole('button', { name: /^Workspace, / }), picker = page.getByRole('dialog', { name: 'Workspace', exact: true });
      const project = picker.getByRole('combobox', { name: 'Project' }), separate = picker.getByRole('checkbox', { name: 'Work in a separate copy' });
      const setup = page.getByRole('group', { name: 'Hand over a job' }), copy = setup.getByRole('checkbox', { name: /separate copy/ });
      const settings = page.getByRole('dialog', { name: 'Settings' });
      await message.fill('/settings');
      await message.press('Enter');
      await settings.getByRole('tab', { name: 'Workspace' }).click();
      await settings.getByText('Set up new copies…').nth(1).click();
      await settings.getByRole('textbox', { name: 'Command for new separate copies of site' }).fill('cp "$PILOT_ORIGINAL/.env" .');
      await settings.getByRole('button', { name: 'Save command' }).click();
      await expect(settings.getByText('Each new copy of site runs this command.')).toBeVisible();
      await expect(settings.getByRole('list', { name: 'Opened folders' })).toContainText('New copies run cp "$PILOT_ORIGINAL/.env" .');
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-setup.png` });
      await page.keyboard.press('Escape');

      await message.fill('Fix the greeting');
      await expect(chip).toBeVisible();
      await page.getByRole('button', { name: 'Hand over as a job' }).click();
      await expect(copy).toHaveCount(0);

      // A folder without Git can't be copied. The message stays.
      await chip.click();
      await project.fill('plain');
      await separate.check();
      await picker.getByRole('button', { name: 'Use workspace' }).click();
      await expect(chip).toHaveAccessibleName(/plain · separate copy$/);
      await setup.getByRole('textbox').fill(check);
      await setup.getByRole('checkbox', { name: /without asking/ }).check();
      await page.getByRole('button', { name: 'Start job' }).click();
      await expect(page.getByRole('alert')).toContainText('“plain” needs its own Git repository with at least one commit');

      await chip.click();
      await expect(separate).toBeChecked();
      await separate.uncheck();
      await project.fill('site');
      await picker.getByRole('button', { name: 'Use workspace' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(copy).not.toBeChecked();
      await chip.click();
      await expect(picker).not.toContainText('Pilot runs');
      await separate.check();
      await expect(picker).toContainText('Pilot runs cp "$PILOT_ORIGINAL/.env" . in it.');
      await page.keyboard.press('Escape');
      await copy.check();
      await expect(chip).toHaveAccessibleName(/site · separate copy$/);
      await page.getByRole('button', { name: 'Start job' }).click();
      const line = page.locator('.job-line');
      await expect(line).toContainText('Job done · check passed', { timeout: 15_000 });
      await expect(chip).toHaveAccessibleName(/site-fix-the-greeting$/);
      expect(system).toContain('It is a separate Git worktree of “site” on the branch pilot/fix-the-greeting');
      expect(system).toMatch(/The owner’s command that adds them started as background job \d{13}-[0-9a-f]{16}\./);
      await expect.poll(() => readFile(join(root, 'site.worktrees/fix-the-greeting/.env'), 'utf8').catch(() => '')).toBe('KEY=1\n');
      expect(await read('greet.txt')).toBe('Helo\n');

      await line.getByRole('button', { name: 'Review changes' }).click();
      const panel = page.getByRole('tabpanel', { name: 'Changes' });
      await expect(panel).toContainText('Separate copy of site on the branch pilot/fix-the-greeting');
      await expect(panel.locator('summary.activity-heading')).toHaveText([/bye\.txt/, /greet\.txt/]);
      await panel.getByRole('button', { name: 'Move changes to site' }).click();
      await expect(panel.getByText('Moved 2 files to site. Nothing is committed there yet.')).toBeVisible();
      expect([await read('greet.txt'), await read('bye.txt'), await read('notes.txt')]).toEqual(['Hello\n', 'Bye\n', 'My unfinished notes\n']);
      await panel.getByRole('button', { name: 'Move changes to site' }).click();
      await expect(panel.getByText('site already has all changes.')).toBeVisible();

      page.once('dialog', dialog => { expect(dialog.message()).toContain('This chat goes on in “site”.'); void dialog.accept(); });
      await panel.getByRole('button', { name: 'Delete copy' }).click();
      await expect(panel.getByRole('button', { name: 'Delete copy' })).toHaveCount(0);
      await expect(chip).toHaveAccessibleName(/ site$/);
      await expect.poll(() => git('worktree', 'list', '--porcelain')).not.toContain('site.worktrees');
      expect(await git('branch', '--format=%(refname:short)')).toBe('main');
      await expect(panel.locator('summary.activity-heading')).toHaveText([/greet\.txt/, /notes\.txt/, /bye\.txt/]);
      if (isMobile) await page.keyboard.press('Escape');
      await message.fill('Thanks.');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByText('Done.', { exact: true })).toBeVisible();

      // The next job in this project starts out the same way.
      await message.fill('/new');
      await message.press('Enter');
      await expect(chip).toHaveAccessibleName(/pilot-scratch$/);
      await message.fill('/job');
      await message.press('Enter');
      await expect(copy).toHaveCount(0);
      await chip.click();
      await project.fill('site');
      await picker.getByRole('button', { name: 'Use workspace' }).click();
      await expect(copy).not.toBeChecked();
      await setup.getByRole('button', { name: 'Send as an ordinary message' }).click();
      await message.fill('/job');
      await message.press('Enter');
      await expect(copy).toBeChecked();
      await expect(setup.getByRole('textbox')).toHaveValue(check);

      // An ordinary chat can have a copy too. Settings deletes it, and the chat says what is missing.
      await setup.getByRole('button', { name: 'Send as an ordinary message' }).click();
      await message.fill('Look around');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(chip).toHaveAccessibleName(/site-look-around$/);
      await message.fill('/settings');
      await message.press('Enter');
      await settings.getByRole('tab', { name: 'Workspace' }).click();
      await expect(settings.getByRole('list', { name: 'Opened folders' })).toContainText('Separate copy of site');
      page.once('dialog', dialog => void dialog.accept());
      await settings.getByRole('button', { name: 'Delete site-look-around' }).click();
      await expect(settings.getByText('Deleted site-look-around.')).toBeVisible();
      await expect(settings.getByRole('button', { name: 'Remove site', exact: true })).toBeVisible();
      expect(await git('worktree', 'list', '--porcelain')).not.toContain('site.worktrees');
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
