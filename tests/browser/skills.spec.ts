import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { openWorkspace, signIn } from './actions.ts';
import { test } from './harness.ts';

test('saves, changes and deletes a skill, and keeps its text when the session ends', async ({ page, harness }) => {
  const chunks: string[] = [];
  page.on('request', request => { if (request.resourceType() === 'script' && request.url().includes('/assets/Skills-')) chunks.push(request.url()); });
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const instructions = settings.getByLabel('Instructions');
  const save = settings.getByRole('button', { name: 'Save skill' });
  async function openSkills(first = false) {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(settings).toBeVisible();
    if (first) expect(chunks).toHaveLength(0);
    await settings.getByRole('tab', { name: 'Skills' }).click();
  }

  await openSkills(true);
  await settings.getByRole('button', { name: 'New skill' }).click();
  expect(chunks).toHaveLength(1);
  await settings.getByLabel('Name').fill('Weekly review');
  await instructions.fill('Use this for my weekly review.\n\nList what I finished.');
  // Only the save finds the session gone. Without the cookie, a poll could lock the page before the click.
  await page.route('**/extensions/pilot.skills/', route => route.fulfill({ status: 401, json: { error: 'Sign in to Pilot.' } }), { times: 1 });
  await save.click();
  await signIn(page, harness.token);
  await openSkills();
  await expect(instructions).toHaveValue('Use this for my weekly review.\n\nList what I finished.');
  await save.click();
  await expect(settings.getByRole('status')).toContainText('Skill saved.');
  await expect(settings.getByRole('listitem')).toContainText('Use this for my weekly review.');

  await settings.getByRole('button', { name: 'Edit Weekly review' }).click();
  await expect(settings.getByLabel('Name')).toBeDisabled();
  await instructions.fill('Use this on Fridays.');
  await page.reload();
  await openSkills();
  await save.click();
  await expect(settings.getByRole('listitem')).toContainText('Use this on Fridays.');

  await settings.getByRole('button', { name: 'Edit Weekly review' }).click();
  page.once('dialog', dialog => dialog.accept());
  await settings.getByRole('button', { name: 'Delete' }).click();
  await expect(settings.getByRole('status')).toHaveText('Skill deleted.');
  await expect(settings.getByRole('listitem')).toHaveCount(0);
});

test('copies the skills that the owner chooses and fills in the MCP servers of term-llm', async ({ page, harness }) => {
  const termLlm = join(harness.home!, '.config', 'term-llm');
  for (const name of ['deploy', 'meeting-notes']) {
    await mkdir(join(termLlm, 'skills', name), { recursive: true });
    await writeFile(join(termLlm, 'skills', name, 'SKILL.md'), `---\ndescription: Use this for ${name}.\n---\nAsk first.`);
  }
  await writeFile(join(termLlm, 'mcp.json'), JSON.stringify({ servers: {
    tickets: { command: 'npx', args: ['-y', 'tickets-mcp'], env: { TICKETS_KEY: 'op://Work/Tickets/key' } }
  } }));
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await settings.getByRole('tab', { name: 'Skills' }).click();
  await settings.getByRole('button', { name: 'Copy from other agents' }).click();
  await expect(settings.getByRole('listitem').filter({ hasText: 'deploy' })).toContainText('~/.config/term-llm/skills/deploy');
  await settings.getByRole('checkbox', { name: 'meeting-notes' }).uncheck();
  await settings.getByRole('button', { name: 'Copy skills' }).click();
  await expect(settings.getByRole('status')).toContainText('Skills copied.');
  await expect(settings.getByRole('listitem')).toHaveText(/^deploy\s*Use this for deploy\./);

  await settings.getByRole('tab', { name: 'MCP', exact: true }).click();
  await settings.getByRole('button', { name: 'Add a server' }).click();
  await settings.getByRole('button', { name: 'Use the servers from term-llm' }).click();
  await expect(settings.getByLabel('Name')).toHaveValue('tickets');
  const add = settings.getByRole('button', { name: 'Add server' });
  await expect(add).toBeDisabled();
  await settings.getByLabel('TICKETS_KEY').fill('a key');
  await expect(add).toBeEnabled();
});
