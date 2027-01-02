import { expect, type Locator, type Page, type Route } from '@playwright/test';
import { messageLimit } from '@starbayhq/pilot-core/contracts';
import { conversationPosts, loseReplies, openChatOptions, seedChat, seedChats } from './actions.ts';
import { test } from './harness.ts';

test.use({ inProcess: true });

test('configures a recurring local service check in a chat', { tag: '@launcher' }, async ({ page, harness }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform), 'Local service checks require systemd or launchd');
  const chat = await seedChat(page, harness, 'Service watch');
  await page.goto(harness.url + '/chats/' + chat.id);
  await openChatOptions(page.getByRole('button', { name: 'Options for Service watch' }));
  await page.getByRole('button', { name: 'Routines', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'New routine' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Watch the web server');
  await dialog.getByLabel('Prompt', { exact: true }).fill('Report the state change.');
  await dialog.getByLabel('Run prompt').selectOption('service');
  const create = dialog.getByRole('button', { name: 'Create routine' });
  await expect(create).toBeDisabled();
  await dialog.getByLabel('Service name').fill('caddy');
  await dialog.getByLabel('Service scope').selectOption('user');
  await expect(dialog.getByRole('status')).toContainText('Next check');
  await expect(dialog.locator('time:visible')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'More checks' }).press('Enter');
  await expect(dialog.locator('time:visible')).toHaveCount(3);
  await expect(dialog.getByText(/Your time/)).toHaveCount(0);
  const otherZone = await page.evaluate(() => new Date().getTimezoneOffset() === -330 ? 'UTC' : 'Asia/Kolkata');
  await dialog.getByLabel('Timezone').fill(otherZone);
  await expect(dialog.getByText(/^Your time ·/)).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Show less' }).click();
  await expect(dialog.locator('time')).toHaveCount(1);
  await create.click();
  await expect(dialog.getByText('Watching caddy · User service')).toBeVisible();
  await dialog.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(dialog.getByLabel('Run prompt')).toHaveValue('service');
  await expect(dialog.getByLabel('Service name')).toHaveValue('caddy');
  await expect(dialog.getByLabel('Service scope')).toHaveValue('user');
  // The unchanged schedule keeps its stored next check.
  await expect(dialog.locator('time')).toHaveCount(1);
  await expect(dialog.getByRole('button', { name: 'More checks' })).toHaveCount(0);
  await dialog.getByLabel('Run prompt').selectOption('schedule');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog.getByText('Next run', { exact: false })).toBeVisible();
  const [routine] = await (await page.request.get(harness.url + '/api/v1/conversations/' + chat.id + '/routines')).json();
  expect(routine.condition).toBeUndefined();
});

test('creates, edits, pauses and deletes a routine without losing an unsaved edit', async ({ page, harness }) => {
  const [chat, other] = await seedChats(page.request, harness, ['Routine test', 'Other chat']);
  const api = harness.url + '/api/v1/conversations/' + chat.id;
  await page.goto(harness.url + '/chats/' + other.id);
  await openChatOptions(page.getByRole('button', { name: 'Options for Routine test' }));
  await page.getByRole('button', { name: 'Routines', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Routines', exact: true });
  const newRoutine = dialog.getByRole('button', { name: 'New routine' });
  await newRoutine.click();
  const form = page.getByRole('dialog');
  const name = form.getByLabel('Name', { exact: true });
  // Keyboard focus follows each step and never drops to the page.
  await expect(name).toBeFocused();
  await name.fill('Morning report');
  // Dismissing a browser navigation warning or Escape keeps typed text. Cancel discards it.
  const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await canLeave()).toBe(false);
  await page.evaluate(() => window.navigation?.back().finished?.catch(() => {}));
  await expect(name).toHaveValue('Morning report');
  await name.press('Escape');
  await expect(name).toHaveValue('Morning report');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(newRoutine).toBeFocused();
  expect(await canLeave()).toBe(true);
  await newRoutine.click();
  await name.fill('Morning report');
  await form.getByLabel('Prompt', { exact: true }).fill('Check memory');
  await form.getByLabel('Local time').fill('');
  await expect(form.getByRole('alert')).toHaveText('Choose a time.');
  await form.getByLabel('Local time').fill('09:00');
  await form.getByLabel('Timezone').fill('Asia/Kolkata ');
  await expect(form.getByRole('status')).toContainText('Next run');
  await form.getByRole('button', { name: 'More runs' }).click();
  await expect(form.locator('time:visible')).toHaveCount(3);
  await form.getByRole('button', { name: 'Create routine' }).click();
  await expect(dialog.getByText('Weekdays at 09:00 · Asia/Kolkata')).toBeVisible();
  const edit = dialog.getByRole('button', { name: 'Edit', exact: true });
  await expect(edit).toBeFocused();
  await expect(edit).toHaveAccessibleDescription('Morning report');
  await dialog.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(dialog.getByText('Paused', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Resume' })).toBeFocused();
  await edit.click();
  await expect(form.getByRole('status')).toContainText('If resumed now');
  await name.fill('My unsaved edit');
  const reload = form.getByRole('button', { name: 'Reload routine' });
  const save = form.getByRole('button', { name: 'Save changes' });
  await page.route('**/routines/*', route => route.fulfill({ json: route.request().postDataJSON() }), { times: 1 });
  await save.click();
  await expect(form.getByText('Could not reach Pilot.')).toBeVisible();
  await expect(name).toHaveValue('My unsaved edit');
  await page.route('**/routines/*', route => route.fulfill({ status: 409, json: { error: 'Editing is unavailable.' } }), { times: 1 });
  await save.click();
  await expect(form.getByText('Editing is unavailable.')).toBeVisible();
  await expect(reload).toHaveCount(0);

  const [routine] = await (await page.request.get(api + '/routines')).json();
  await expect(await page.request.put(api + '/routines/' + routine.id, {
    headers: { Origin: harness.origin }, data: {
      name: 'Saved by another editor', prompt: routine.prompt, schedule: routine.schedule, revision: routine.revision
    }
  })).toBeOK();
  // The server's conflict code controls the action even when the displayed wording changes.
  await page.route('**/routines/' + routine.id, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), error: 'Another editor saved changes.' } });
  }, { times: 1 });
  await save.click();
  await expect(form.getByText('Another editor saved changes.')).toBeVisible();
  await expect(name).toHaveValue('My unsaved edit');
  await reload.click();
  await expect(name).toHaveValue('Saved by another editor');
  await name.fill('Weekly report');
  const schedule = form.getByRole('combobox', { name: 'Schedule', exact: true });
  const day = (name: string) => form.getByRole('button', { name, exact: true });
  const time = form.getByLabel('Local time', { exact: true });
  const cron = form.getByLabel('Cron expression');
  await schedule.selectOption('weekly');
  await day('Wednesday').click();
  await day('Monday').click();
  await time.fill('16:35');
  await schedule.selectOption('cron');
  await expect(cron).toHaveValue('35 16 * * 3');
  await cron.fill('30 8 * * 1,3,5');
  await schedule.selectOption('daily');
  await schedule.selectOption('cron');
  await expect(cron).toHaveValue('30 8 * * 1,3,5');
  await cron.fill('0 9 * * 5');
  await schedule.selectOption('weekly');
  await expect(day('Friday')).toHaveAttribute('aria-pressed', 'true');
  await expect(form.getByRole('toolbar', { name: 'Days of the week' }).getByRole('button', { pressed: true })).toHaveCount(1);
  await expect(time).toHaveValue('09:00');
  // Saving keeps the pause, so the preview shows what resuming now would schedule.
  await expect(form.getByRole('status')).toContainText('If resumed now');
  await expect(form.getByRole('button', { name: 'More runs' })).toBeVisible();
  await save.click();
  await expect(dialog.getByRole('heading', { name: 'Weekly report' })).toBeVisible();
  await expect(dialog.getByText('Friday at 09:00 · Asia/Kolkata')).toBeVisible();
  await expect(edit).toBeFocused();
  await dialog.getByRole('button', { name: 'Resume' }).click();
  await expect(dialog.getByText('Paused', { exact: true })).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Pause', exact: true })).toBeFocused();
  await expect(dialog.getByText(/^Next run · /)).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  const keep = dialog.getByRole('button', { name: 'Cancel' });
  await expect(keep).toBeFocused();
  await expect(keep).toHaveAccessibleDescription('Delete this routine?');
  // Another tab can change the definition after this confirmation opens.
  await page.route('**/routines/' + routine.id + '?revision=*', async route => {
    await expect(await page.request.put(api + '/routines/' + routine.id, {
      headers: { Origin: harness.origin }, data: { name: 'Updated report', prompt: routine.prompt, schedule: routine.schedule }
    })).toBeOK();
    await route.continue();
  }, { times: 1 });
  await dialog.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(dialog.getByRole('alert')).toContainText('This routine changed');
  await expect(dialog.getByRole('heading', { name: 'Updated report' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Confirm delete' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(dialog.getByText('No routines in this chat.')).toBeVisible();
  await expect(newRoutine).toBeFocused();
});

test('delivers a one-off while the workspace is closed', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Routine test');
  const routines = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/schedule');
  await expect(page.getByRole('option', { name: /\/schedule/ })).toBeVisible();
  await message.press('Enter');
  const form = page.getByRole('dialog', { name: 'Schedule message', exact: true });
  await form.getByLabel('Name', { exact: true }).fill('One-off report');
  await form.getByLabel('Prompt', { exact: true }).fill('Run while closed.');
  await form.getByLabel('Timezone').fill('UTC');
  const at = (time: number) => new Date(time).toISOString().slice(0, -1);
  await form.getByLabel('Local date and time').fill(at(Date.now() + 3_600_000));
  await expect(form.locator('time')).toHaveCount(1);
  await form.getByRole('button', { name: 'Schedule message' }).click();
  const dialog = page.getByRole('dialog', { name: 'Routines', exact: true });
  await expect(dialog.getByRole('heading', { name: 'One-off report' })).toBeVisible();
  const saved = async () => (await (await page.request.get(routines)).json())[0];
  const { id, name, prompt, schedule, lastRun } = await saved();
  expect(lastRun).toBeNull();
  await page.goto('about:blank');
  // Bring the run forward. A busy computer can miss the time, which the server refuses, so try the next one.
  await expect.poll(async () => (await page.request.put(routines + '/' + id, { headers: { Origin: harness.origin }, data: {
    name, prompt, schedule: { ...schedule, localTime: at(Date.now() + 700) } } })).status()).toBe(200);
  await expect.poll(async () => (await saved()).lastRun?.status).toBe('completed');
  await page.goto(harness.url + '/chats/' + chat.id);
  await expect(page.getByText('Routine · One-off report', { exact: true })).toBeVisible();
  await expect(page.getByText('Local echo: Run while closed.', { exact: true })).toBeVisible();
  // The chat shows the result of a completed one-off, so the list leaves it out.
  await message.fill('/routines');
  await message.press('Enter');
  await expect(dialog.getByText('No routines in this chat.')).toBeVisible();
});

// Let the run start while its confirmation is still in transit.
async function holdRunReceipt(page: Page, url: string) {
  const held = Promise.withResolvers<Route>();
  await page.route(url + '/*/run', route => held.resolve(route), { times: 1 });
  await page.getByRole('dialog').getByRole('button', { name: 'Run now', disabled: false }).press('Enter');
  const route = await held.promise;
  const response = await route.fetch();
  expect(response.status()).toBe(202);
  return () => route.fulfill({ response });
}

test('retries a lost Run now receipt after reload and starts a new run only on request', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  await expect(await page.request.post(url, { headers: { Origin: harness.origin }, data: {
    name: 'Weekly', prompt: 'Report', schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'UTC' }
  } })).toBeOK();
  const receipts = await loseReplies(page, url + '/*/run', 202);
  const dialog = page.getByRole('dialog', { name: 'Routines', exact: true });
  const run = dialog.getByRole('button', { name: 'Run now' });
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/routines');
  await message.press('Enter');
  await run.click();
  await expect(dialog.getByRole('alert')).toContainText('Run now wasn’t confirmed');
  receipts.found();
  await page.reload();
  await message.fill('/routines');
  await message.press('Enter');
  const retry = dialog.getByRole('button', { name: 'Retry run' });
  await page.route(url + '/*/run', route => route.fulfill({
    status: 504, json: { error: 'Gateway timeout.', code: 'GATEWAY_TIMEOUT' }
  }), { times: 1 });
  await retry.click();
  await expect(dialog.getByRole('alert')).toContainText('Gateway timeout.');
  await retry.click();
  await expect(run).toBeEnabled();
  expect(receipts.bodies[1]).toEqual(receipts.bodies[0]);
  await run.click();
  await expect(run).toBeEnabled();
  expect(receipts.bodies[2].requestId).not.toBe(receipts.bodies[0].requestId);
  await expect(page.getByText('Local echo: Report', { exact: true })).toHaveCount(2);

  // A confirmation from the closed dialog can arrive while Retry run is pressed.
  const posts = conversationPosts(page);
  const release = await holdRunReceipt(page, url);
  await dialog.getByRole('button', { name: 'Close routines' }).click();
  await expect(page.getByText('Local echo: Report', { exact: true })).toHaveCount(3);
  await message.fill('/routines');
  await message.press('Enter');
  await expect(retry).toBeEnabled();
  await retry.focus();
  await page.keyboard.down('Space');
  await release();
  await expect(run).toBeEnabled();
  await page.keyboard.up('Space');
  await expect(run).toBeEnabled();
  expect(posts).toHaveLength(1);
  await expect(dialog.getByRole('button', { name: 'Edit' })).toBeFocused();
  await run.click();
  await expect(page.getByText('Local echo: Report', { exact: true })).toHaveCount(4);
  expect(posts).toHaveLength(2);
});

test('follows a focused running routine to its answer in Previous runs', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  const headers = { Origin: harness.origin };
  const { id } = await (await page.request.post(url, { headers, data: {
    name: 'Weekly news', prompt: 'Report', schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'UTC' }
  }})).json();
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/routines');
  await message.press('Enter');
  const dialog = page.getByRole('dialog');
  const run = dialog.getByRole('button', { name: 'Run now' });
  await expect(run).toBeEnabled();
  const refresh = Promise.withResolvers<Route>();
  await page.route(url, route => refresh.resolve(route), { times: 1 });
  await run.press('Enter');
  await expect(dialog.getByText(/Last run.*running/)).toBeVisible();
  await dialog.getByRole('button', { name: 'View in chat' }).focus();
  await expect.poll(async () => (await (await page.request.get(url)).json())[0].lastRun.status).toBe('completed');
  const next = await (await page.request.post(url + '/' + id + '/run', { headers, data: {} })).json();
  const [selected] = next.previousRuns;
  // A manual run can coincide with a scheduled one, down to the millisecond.
  next.lastRun.scheduledAt = selected.scheduledAt;
  const held = await refresh.promise;
  await page.route(url, route => route.fulfill({ json: [next] }));
  await held.fulfill({ json: [next] });
  await expect(dialog.locator('details').getByRole('button', { name: 'View in chat' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator(`article[data-message-id="${selected.messageId}"]`)).toBeFocused();
});

test('schedules draft text directly without losing attached files or sending the draft', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Operations');
  await page.goto(harness.url + '/chats/' + chat.id);
  const schedule = page.getByRole('button', { name: 'Schedule message', exact: true });
  await expect(message).toBeVisible();
  await expect(schedule).toHaveCount(0);
  const draft = 'Review deployment status\nFocus on the latest rollout.';
  await message.fill(draft);
  await schedule.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Review deployment status');
  await expect(dialog.getByLabel('Local date and time')).toBeFocused();
  const prompt = dialog.getByLabel('Prompt', { exact: true });
  const save = dialog.getByRole('button', { name:'Schedule message' });
  await expect(prompt).toHaveValue(draft);
  await expect(save).toBeEnabled();
  await page.context().grantPermissions(['clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('x'.repeat(200_000)));
  await prompt.press('ControlOrMeta+v');
  await page.getByRole('button', { name:'Back to editing' }).click();
  await expect(prompt).toHaveValue(draft);
  await expect(prompt).toBeFocused();
  await prompt.fill('x'.repeat(messageLimit));
  await prompt.press('ControlOrMeta+End');
  await prompt.press('y');
  expect((await prompt.inputValue()).endsWith('y')).toBe(true);
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('1 character over');
  await prompt.fill(draft);
  await expect(save).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(message).toHaveValue(draft);
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('Private notes')
  });
  await expect(page.getByRole('button', { name: 'Remove unsent.txt' })).toBeVisible();
  await schedule.click();
  await expect(dialog.getByText(/Only the text will be scheduled/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Schedule message' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review deployment status' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close routines' }).click();
  await expect(message).toHaveValue(draft);
  await expect(page.getByRole('button', { name: 'Remove unsent.txt' })).toBeVisible();
  const list = await page.request.get(harness.url + '/api/v1/conversations/' + chat.id + '/routines');
  expect(await list.json()).toMatchObject([{ prompt: draft }]);
});

async function dailyDraft(page: Page, message: Locator, time = '09:00') {
  await message.click();
  await page.getByRole('button', { name: 'Schedule message', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Schedule' }).selectOption('daily');
  await dialog.getByLabel('Local time').fill(time);
  await dialog.getByLabel('Timezone').fill('UTC');
  return dialog.getByRole('button', { name: 'Create routine' });
}

async function closeBeforeConfirmation(page: Page, url: string, save: Locator) {
  const saved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url, async route => {
    const response = await route.fetch();
    await expect(response).toBeOK();
    saved.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await save.click();
  await saved.promise;
  page.once('dialog', confirmation => confirmation.accept());
  await page.getByRole('button', { name: 'Close routines' }).click();
  return release.resolve;
}

test('recovers a scheduled draft after a lost reply and a new preview, then allows another copy', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  const lost = await loseReplies(page, url, 201);
  const dialog = page.getByRole('dialog');
  const prompt = 'Summarize the news';
  const schedule = async () => (await dailyDraft(page, message)).click();
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill(prompt);
  await schedule();
  await expect(dialog.getByRole('alert')).toHaveText('Could not reach Pilot.');
  lost.found();
  page.once('dialog', confirmation => confirmation.accept());
  await page.reload();
  await expect(message).toHaveValue(prompt);
  expect(lost.bodies).toHaveLength(1);
  await message.press('Control+a');
  await message.press('Backspace');
  await expect(message).toHaveValue('');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(prompt);
  await message.press('Control+z');
  await expect(message).toHaveValue(prompt);
  // A stale preview would reject a fresh create, but the original routine already exists.
  await page.route('**/api/v1/routines/preview', route => route.fulfill({ json: { nextRunAt: 1 } }));
  // Echoing the request, even with the right ID, doesn't confirm a save.
  await page.route(url, route => route.fulfill({ status: 201, json: route.request().postDataJSON() }), { times: 1 });
  await schedule();
  await expect(dialog.getByRole('alert')).toHaveText('Could not reach Pilot.');
  await expect(message).toHaveValue(prompt);
  await dialog.getByRole('button', { name: 'Create routine' }).click();
  await expect(message).toHaveValue('');
  expect(lost.bodies[1]).toEqual({ ...lost.bodies[0], expectedNextRunAt: 1 });
  expect(await (await page.request.get(url)).json()).toHaveLength(1);
  await page.unroute('**/api/v1/routines/preview');
  await dialog.getByRole('button', { name: 'Close routines' }).click();
  await message.fill(prompt);
  await schedule();
  await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(2);
  expect(await (await page.request.get(url)).json()).toHaveLength(2);
});

async function openScheduleFromSwitcher(page: Page, message: Locator) {
  await message.press('Control+k');
  const switcher = page.getByRole('dialog', { name: 'Quick switcher' });
  await switcher.getByRole('combobox').fill('schedule');
  await switcher.getByRole('option', { name: 'Schedule message /schedule', exact: true }).click();
}

test('schedules the composer draft from the quick switcher and clears it from the composer', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Key rotation');
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/schedule');
  await expect(page.getByRole('option', { name: /\/schedule/ })).toBeVisible();
  await message.press('Enter');
  await expect(page.getByRole('dialog').getByLabel('Name', { exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog.routines')).not.toBeAttached();
  await expect(message).toBeFocused();
  await page.keyboard.type('Remind me to rotate the keys.');
  await openScheduleFromSwitcher(page, message);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Prompt', { exact: true })).toHaveValue('Remind me to rotate the keys.');
  const date = dialog.getByLabel('Local date and time');
  await date.fill('2030-01-01T09:00');
  await dialog.getByLabel('Name', { exact: true }).press('Escape');
  await expect(date).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('Rotate keys');
  await dialog.getByLabel('Prompt', { exact: true }).fill('Rotate the expired keys only.');
  await dialog.getByLabel('Timezone').fill('UTC');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  const save = dialog.getByRole('button', { name: 'Schedule message' });
  const release = await closeBeforeConfirmation(page, url, save);
  // The first reply arrives after the user has reopened the same draft.
  await message.click();
  await page.getByRole('button', { name: 'Schedule message', exact: true }).click();
  await date.fill('2030-01-01T09:00');
  await dialog.getByLabel('Name', { exact: true }).fill('Rotate keys');
  await dialog.getByLabel('Prompt', { exact: true }).fill('Rotate the expired keys only.');
  await dialog.getByLabel('Timezone').fill('UTC');
  release();
  await expect(message).toHaveValue('');
  await save.click();
  await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
  expect(await (await page.request.get(url)).json()).toHaveLength(1);
});

test('sidebar routines shows schedules across recent and archived chats and opens the owning chat', async ({ page, harness }) => {
  const [first, second] = await seedChats(page.request, harness, ['Operations', 'Planning']);
  const base = harness.url + '/api/v1/conversations/';
  const headers = { Origin: harness.origin };
  for (const chat of [first, second]) {
    await expect(await page.request.post(base + chat.id + '/routines', { headers, data: {
      name: chat.title + ' report', prompt: 'Report', schedule: { kind:'cron', expression:'0 9 * * 1-5', timezone:'UTC' }
    }})).toBeOK();
  }
  await expect(await page.request.patch(base + second.id, { headers, data: { archived:true } })).toBeOK();
  await page.route('**/api/v1/routines?listed=1', async route => {
    const response = await route.fetch();
    const groups = await response.json();
    for (const group of groups) {
      if (group.conversationId === first.id) Object.assign(group.routines[0], { state:'finished', nextRunAt:null });
      group.routines[0].lastRun = group.conversationId === first.id
        ? { status:'waiting', scheduledAt:Date.now(), messageId:'1.0' }
        : { status:'failed', scheduledAt:Date.now(), reason:'Prompt unavailable' };
    }
    // Older hosts ignore listed=1 and still send completed one-offs.
    groups[0].routines.push({ id:'old', revision:2, name:'Delivered', prompt:'Report', state:'finished', nextRunAt:null,
      schedule:{kind:'once', localTime:'2026-01-01T09:00', timezone:'UTC'},
      lastRun:{status:'completed', scheduledAt:1, messageId:'2.0'} });
    await route.fulfill({response, json:groups});
  }, {times:1});
  await page.clock.install();
  await page.goto(harness.url + '/chats/new');
  await page.getByRole('button', { name:'All routines', exact:true }).click();
  const all = page.getByRole('dialog', { name:'All routines' });
  await expect(all.getByRole('heading', {name:'Operations report'})).toBeVisible();
  await expect(all.getByRole('heading', {name:'Planning report'})).toBeVisible();
  await expect(all.getByRole('heading', {name:'Delivered'})).toHaveCount(0);
  await expect(all.getByText('Paused', {exact:true})).toBeVisible();
  await expect(all.getByText('Finished', {exact:true})).toHaveCount(0);
  await expect(all.getByText('Waiting for approval', {exact:true})).toHaveCSS('display', 'inline');
  await expect(all.getByText(/failed · Prompt unavailable/)).toBeVisible();
  await expect(all.getByRole('button', { name:'View in chat' })).toHaveCount(0);
  // A failed refresh shows its error and tries again without a click.
  let refusals = 0;
  const refused = Promise.withResolvers<void>();
  await page.route('**/conversations/' + second.id + '/routines', async route => {
    if (!refusals++) return route.fulfill({ status: 503, json: { error: 'Pilot is shutting down.' } });
    await refused.promise;
    await route.fallback();
  });
  await all.getByRole('button', { name:'Manage routines in Planning (archived)', exact:true }).click();
  await expect(page).toHaveURL(new RegExp('/chats/' + second.id));
  const scoped = page.getByRole('dialog', { name:'Routines', exact:true });
  await expect(scoped.getByRole('alert')).toContainText('Pilot is shutting down.');
  await page.clock.fastForward(2500);
  refused.resolve();
  await expect(scoped.getByRole('button', {name:'Resume'})).toBeDisabled();
  await expect(scoped.getByRole('alert')).toBeHidden();
  await expect(scoped.getByRole('heading', {name:'Operations report'})).toHaveCount(0);
});
