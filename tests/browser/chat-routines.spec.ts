import { expect, type Locator, type Page, type Route } from '@playwright/test';
import { messageLimit } from '@starbayhq/pilot-core/contracts';
import { conversationPosts, holdSnapshot, loseReplies, openChatOptions, openSnapshot, refreshSnapshot, seedChat, seedChats, send as sendMessage } from './actions.ts';
import { test } from './harness.ts';

test.use({ inProcess: true });

test('configures a recurring local service check in a chat', { tag: '@launcher' }, async ({ page, harness, isMobile }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform), 'Local service checks require systemd or launchd');
  const chat = await seedChat(page, harness, 'Service watch');
  await page.goto(harness.url + '/chats/' + chat.id);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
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

async function trackRoutineReads(page: Page, due: number, skew: number, checks: number[]) {
  const schedule = { kind: 'once', localTime: new Date(due).toISOString().slice(0, -1), timezone: 'UTC' };
  return page.evaluateHandle(({ due, schedule, skew, checks }) => {
    const times: number[] = [];
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (!String(args[0]).endsWith('/routines')) return original(...args);
      const now = Date.now() + skew;
      times.push(now - due);
      return Response.json([
        { id: '1', name: 'Pending report', state: 'active', schedule, nextRunAt: due, lastRun: null },
        ...checks.map(checkedAt => ({
          id: String(checkedAt), name: 'Watch ' + checkedAt, state: 'active', condition: { kind: 'service', name: 'web' },
          schedule: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' }, lastRun: null,
          nextRunAt: now < checkedAt ? due : due + 60_000, lastCheck: now < checkedAt ? undefined : { checkedAt, status: 'active' }
        }))
      ], { headers: { 'X-Pilot-Now': String(now) } });
    };
    return times;
  }, { due, schedule, skew, checks });
}

test('shows a routine coming due in Info and refreshes queued service checks without a chat event', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const due = Date.now() + 60_000;
  await page.clock.install({ time: due - 120_000 });
  await page.clock.pauseAt(due - 61_000);
  await page.goto(harness.url + '/chats/' + chat.id);
  const reads = await trackRoutineReads(page, due, 60_000, [due + 4000, due + 9000]);
  await message.fill('/session');
  await message.press('Enter');
  const info = page.getByRole('tabpanel', { name: 'Info' });
  await expect(info).toContainText('Next run ·');
  const manage = info.getByRole('button', { name: 'Manage' }).last();
  await manage.focus();
  await page.clock.fastForward(1000);
  await expect(info).toContainText(/Due · .*waiting to start/);
  await expect(info).toContainText('Check due ·');
  await expect(manage).toBeFocused();
  const checks = info.getByText(/Next check ·/);
  await page.clock.fastForward(6000);
  await expect(checks).toHaveCount(1);
  await page.clock.fastForward(4000);
  await expect(checks).toHaveCount(2);
  await expect(manage).toBeFocused();
  await page.clock.fastForward(10_000);
  expect(await reads.jsonValue()).toEqual([-1000, 0, 6000, 10_000]);
});

for (const opening of [false, true]) {
  test(`refreshes a late service check when ${opening ? 'Info opens' : 'a report finishes'} during the probe`, async ({ page, harness, message }) => {
    const chat = await seedChat(page, harness, 'Reports');
    const due = Date.now();
    await page.clock.install({ time: due });
    await page.clock.pauseAt(due + 60_000);
    await openSnapshot(page, harness, chat);
    const reads = await trackRoutineReads(page, due, -60_000, [due + 13_200]);
    if (opening) await page.clock.runFor(9500);
    await message.fill('/session');
    await message.press('Enter');
    const info = page.getByRole('tabpanel', { name: 'Info' });
    await expect(info).toContainText('Check due ·');
    if (!opening) {
      await page.clock.runFor(9500);
      chat.messages = [{ id: '1.0', role: 'user', routineName: 'Report', text: 'Report' }, { id: '2.0', role: 'assistant', text: 'Done' }];
      await refreshSnapshot(page);
      await expect.poll(() => reads.jsonValue()).toEqual([0, 6000, 9500]);
    }
    await page.clock.runFor(6000);
    await expect(info).toContainText('Next check ·');
    // The next check stalls. Timer reads must not keep extending its retry.
    await page.clock.runFor(80_000);
    expect(await reads.jsonValue()).toEqual([...(opening ? [] : [0, 6000]), 9500, 15_500, 66_000, 72_000]);
  });
}

// This browser has a wrong rule for Bogota and has never heard of Coyhaique. Neither changes its clocks.
for (const [timezone, label] of [['America/Bogota', 'GMT-5'], ['America/Coyhaique', 'GMT-3']]) {
  test.describe('a browser with outdated timezone data', () => {
    test.use({ timezoneId: 'America/New_York', locale: 'en-US' });
    test(`shows the host's local time for ${timezone}`, async ({ page, harness, message, isMobile }) => {
      const chat = await seedChat(page, harness, 'Reports');
      await page.addInitScript(() => {
        Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, {
          construct(target, [locale, options]) {
            if (options?.timeZone === 'America/Coyhaique') throw new RangeError('Unknown timezone');
            return new target(locale, options?.timeZone === 'America/Bogota' ? { ...options, timeZone: 'Etc/GMT+4' } : options);
          }
        });
      });
      await page.goto(harness.url + '/chats/' + chat.id);
      await message.fill('/routines');
      await message.press('Enter');
      const form = page.getByRole('dialog');
      await form.getByRole('button', { name: 'New routine' }).click();
      await form.getByLabel('Name', { exact: true }).fill('Morning report');
      await form.getByLabel('Prompt', { exact: true }).fill('Report');
      await form.getByRole('combobox', { name: 'Schedule' }).selectOption('daily');
      await form.getByLabel('Local time').fill('09:00');
      await form.getByLabel('Timezone').fill(timezone);
      const time = form.locator('time').first();
      await expect(time).toContainText(`9:00 AM ${label}`);
      await expect(time).toContainText(/Your time · .* E[SD]T/);
      await form.getByRole('button', { name: 'Create routine' }).click();
      await expect(form).toContainText('Daily at 09:00 · ' + timezone);
      await expect(form).toContainText(new RegExp('Next run · .*, 9:00\\sAM ' + label));
      await form.getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(time).toContainText(`9:00 AM ${label}`);
      await form.getByRole('button', { name: 'Cancel' }).click();
      await page.keyboard.press('Escape');
      if (isMobile) return;
      await message.fill('/session');
      await message.press('Enter');
      await expect(page.getByRole('tabpanel', { name: 'Info' })).toContainText(new RegExp('Next run · .*, 9:00\\sAM ' + label));
    });
  });
}

test('refreshes an open weekly edit on the host clock only after dispatch', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const schedule = { kind: 'cron', expression: '0 9 * * 1', timezone: 'UTC' };
  const { id, revision, nextRunAt: due } = await (await page.request.post(harness.url + '/api/v1/conversations/' + chat.id + '/routines', {
    headers: { Origin: harness.origin }, data: { name: 'Weekly', prompt: 'Report', schedule }
  })).json();
  await page.clock.install({ time: due });
  await page.clock.pauseAt(due + 60_000);
  const next = due + 7 * 86_400_000;
  await page.goto(harness.url + '/chats/' + chat.id);
  const reads = await page.evaluateHandle(({ due, next }) => {
    const requests: unknown[] = [];
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (!String(args[0]).endsWith('/api/v1/routines/preview')) return original(...args);
      // The second read finds a due prompt still waiting for a host slot.
      const count = requests.push(JSON.parse(String(args[1]?.body)).routine);
      return Response.json({ serverNow: count === 1 ? due - 1000 : due + 1, nextRunAt: count < 3 ? due : next });
    };
    return requests;
  }, { due, next });
  await message.fill('/routines');
  await message.press('Enter');
  const form = page.getByRole('dialog');
  await expect(form).toContainText('Next run ·');
  await form.getByRole('button', { name: 'Edit' }).click();
  const prompt = form.getByLabel('Prompt', { exact: true });
  await prompt.fill('Keep this edit');
  await page.clock.runFor(1000);
  const time = form.locator('time');
  await expect(time).toHaveAttribute('datetime', new Date(due).toISOString());
  expect(await reads.jsonValue()).toEqual([{ conversationId: chat.id, id, revision }]);
  await page.clock.runFor(1000);
  expect(await reads.jsonValue()).toHaveLength(2);
  await expect(time).toHaveAttribute('datetime', new Date(due).toISOString());
  await page.clock.runFor(10_000);
  await expect(time).toHaveAttribute('datetime', new Date(next).toISOString());
  await expect(prompt).toHaveValue('Keep this edit');
  expect(await reads.jsonValue()).toHaveLength(3);
});

test('adds days to a weekly routine without changing its local time or timezone', async ({ page, harness, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
  const chat = await seedChat(page, harness, 'Team reports');
  await page.goto(harness.url + '/chats/' + chat.id);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await openChatOptions(page.getByRole('button', { name: 'Options for Team reports' }));
  await page.getByRole('button', { name: 'Routines', exact: true }).click();
  const form = page.getByRole('dialog');
  const button = (name: string) => form.getByRole('button', { name, exact: true });
  const frequency = form.getByRole('combobox', { name: 'Schedule', exact: true });
  const time = form.getByLabel('Local time');
  const zone = form.getByLabel('Timezone');
  await button('New routine').click();
  await form.getByLabel('Name', { exact: true }).fill('Roundup');
  await form.getByLabel('Prompt', { exact: true }).fill('List outstanding questions.');
  await time.fill('16:35');
  await zone.fill('Asia/Kolkata');
  await frequency.selectOption('weekly');
  await expect(button('Monday')).toHaveAttribute('aria-pressed', 'true');
  await button('Monday').press('ArrowRight');
  await expect(button('Tuesday')).toBeFocused();
  await page.keyboard.press('Space');
  await button('Monday').press('Enter');
  await button('Thursday').press('Space');
  await expect(button('Thursday')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(zone).toBeFocused();
  await frequency.selectOption('cron');
  await expect(form.getByLabel('Cron expression')).toHaveValue('35 16 * * 2,4');
  await frequency.selectOption('weekly');
  await button('Tuesday').click();
  await button('Thursday').click();
  await expect(form.getByRole('alert')).toHaveText('Choose at least one day.');
  await expect(form.getByRole('alert')).toBeInViewport();
  await expect(button('Create routine')).toBeDisabled();
  await page.route('**/api/v1/routines/preview', route => route.abort(), { times: 1 });
  await button('Saturday').click();
  await expect(button('Retry preview')).toBeVisible();
  await expect(button('Create routine')).toBeDisabled();
  await button('Retry preview').press('Enter');
  await expect(form.getByRole('status')).toContainText('Next run');
  await button('Sunday').click();
  await expect(form.getByRole('status')).toContainText('Next run');
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await frequency.selectOption('cron');
  const cron = form.getByLabel('Cron expression');
  await expect(cron).toHaveValue('35 16 * * 0,6');
  // A saved custom expression can use a different order and spacing.
  const expression = '35  16 * * 6,7';
  for (const typed of ['05  08 * * 7', '15 8 * * 1-5']) {
    await cron.fill(typed);
    await frequency.selectOption('daily');
    await frequency.selectOption('cron');
    await expect(cron).toHaveValue(typed);
  }
  await cron.fill(expression);
  await frequency.selectOption('weekly');
  await expect(button('More runs')).toBeVisible();
  // A stale preview must not let a save silently choose a different date.
  await page.route('**/api/v1/routines/preview', async route => {
    const response = await route.fetch();
    const { nextRunAt } = await response.json();
    await route.fulfill({ response, json: { nextRunAt: nextRunAt - 7 * 86_400_000 } });
  }, { times: 1 });
  await frequency.selectOption('cron');
  await expect(cron).toHaveValue(expression);
  await button('Create routine').click();
  await expect(form.getByRole('alert')).toContainText('The next time changed');
  await expect(form.getByRole('alert')).toBeFocused();
  await expect(cron).toHaveValue(expression);
  await expect(button('More runs')).toBeVisible();
  await expect(form.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await button('Create routine').click();
  await expect(form.getByText('Sat, Sun at 16:35 · Asia/Kolkata')).toBeVisible();
  await button('Edit').click();
  await expect(button('Saturday')).toHaveAttribute('aria-pressed', 'true');
  await expect(button('Sunday')).toHaveAttribute('aria-pressed', 'true');
  await expect(time).toHaveValue('16:35');
  await expect(zone).toHaveValue('Asia/Kolkata');
  await frequency.selectOption('once');
  const once = form.getByLabel('Local date and time');
  await once.fill('2035-01-21T' + (await once.inputValue()).slice(11));
  await frequency.selectOption('weekly');
  await expect(time).toHaveValue('16:35');
  await button('Sunday').press('Space');
  await button('Sunday').press('Space');
  await form.getByLabel('Name', { exact: true }).fill('Updated roundup');
  await button('Save changes').click();
  await expect(form.getByText('Updated roundup')).toBeVisible();
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  const [routine] = await (await page.request.get(url)).json();
  expect(routine.schedule.expression).toBe(expression);

  // While the preview is unavailable another editor pauses the routine.
  await page.route('**/api/v1/routines/preview', route => route.abort(), { times: 1 });
  await button('Edit').click();
  const name = form.getByLabel('Name', { exact: true });
  await name.fill('Unsaved changes');
  await expect(button('Retry preview')).toBeVisible();
  await expect(await page.request.patch(url + '/' + routine.id, {
    headers: { Origin: harness.origin }, data: { paused: true, revision: routine.revision }
  })).toBeOK();
  await button('Retry preview').press('Enter');
  await expect(form.getByRole('alert')).toBeFocused();
  await expect(button('Reload routine')).toBeVisible();
  await expect(button('Save changes')).toBeDisabled();
  await expect(name).toHaveValue('Unsaved changes');
});

test('creates and manages routines in a chat and delivers a one-off while the workspace is closed', async ({ page, harness, isMobile }) => {
  const [chat, other] = await seedChats(page.request, harness, ['Routine test', 'Other chat']);
  const chatUrl = harness.url + '/chats/' + chat.id;
  const api = harness.url + '/api/v1/conversations/' + chat.id;
  await page.goto(harness.url + '/chats/' + other.id);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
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
  await dialog.getByRole('button', { name: 'Close routines' }).click();

  const composer = page.getByLabel('Message', { exact: true });
  await composer.fill('/schedule');
  await expect(page.getByRole('option', { name: /\/schedule/ })).toBeVisible();
  await composer.press('Enter');
  await expect(form).toHaveAccessibleName('Schedule message');
  await name.fill('One-off report');
  await form.getByLabel('Prompt', { exact: true }).fill('Run while closed.');
  await form.getByLabel('Timezone').fill('UTC');
  const then = new Date(Date.now() + 6000).toISOString().slice(0, -1);
  await form.getByLabel('Local date and time').fill(then);
  await expect(form.locator('time')).toHaveCount(1);
  await form.getByRole('button', { name: 'Schedule message' }).click();
  await expect(dialog.getByRole('heading', { name: 'One-off report' })).toBeVisible();
  const lastRun = async () => (await (await page.request.get(api + '/routines')).json())[0]?.lastRun;
  expect(await lastRun()).toBeNull();
  await page.goto('about:blank');
  await expect.poll(async () => (await lastRun())?.status, { timeout: 12_000 }).toBe('completed');
  await page.goto(chatUrl);
  await expect(page.getByText('Routine · One-off report', { exact: true })).toBeVisible();
  await expect(page.getByText('Local echo: Run while closed.', { exact: true })).toBeVisible();
  await composer.fill('/routines');
  await composer.press('Enter');
  // The chat shows the result of a completed one-off, so the list leaves it out and the next routine replaces it.
  await expect(dialog.getByText('No routines in this chat.')).toBeVisible();
  const saved = await page.request.post(api + '/routines', { headers: { Origin: harness.origin }, data: {
    name: 'Yearly report', prompt: 'Run every year.', schedule: { kind: 'cron', expression: '0 9 1 1 *', timezone: 'UTC' }
  } });
  await expect(await page.request.post(api + '/routines/' + (await saved.json()).id + '/run', { headers: { Origin: harness.origin }, data: {} })).toBeOK();
  await expect.poll(async () => (await lastRun())?.status).toBe('completed');
  await page.reload();
  await composer.fill('/routines');
  await composer.press('Enter');
  await expect(dialog.getByText(/Last run.*completed/)).toBeVisible();
  const reply = page.locator('article').filter({ hasText: 'Local echo: Run every year.' });
  await dialog.getByRole('button', { name: 'View in chat' }).click();
  await expect(reply).toBeFocused();

  // Later messages push the reply out of the newest page, so View in chat loads older history.
  for (let i = 1; i <= 13; i++) {
    await expect(await page.request.post(api + '/messages', {
      headers: { Origin: harness.origin }, data: { text: 'Follow-up ' + i, requestId: 'follow-up-' + i }
    })).toBeOK();
    await expect.poll(async () => (await (await page.request.get(api)).json()).status).toBe('idle');
  }
  await page.goto(harness.url + '/chats/' + other.id);
  await composer.fill('Unsent in the other chat');
  // View in chat opens the owning chat directly and waits for its first snapshot.
  const opening = Promise.withResolvers<Route>();
  await page.route('**/conversations/' + chat.id + '/events?delta=1', route => opening.resolve(route), { times: 1 });
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'All routines', exact: true }).click();
  const view = page.getByRole('dialog', { name: 'All routines' }).getByRole('button', { name: 'View in chat' });
  await expect(view).toHaveAccessibleDescription('Yearly report');
  await view.click();
  const stream = await opening.promise;
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(composer).not.toBeFocused();
  await stream.fallback();
  await expect(reply).toBeInViewport();
  await expect(reply).toBeFocused();
  await expect(page).toHaveURL(chatUrl + '#message-' + (await lastRun()).messageId);
  await expect(composer).toHaveValue('');
  const firstReply = page.url();
  await composer.fill('/routines');
  await composer.press('Enter');
  await dialog.getByRole('button', { name: 'Run now' }).click();
  await dialog.getByText('Previous runs').click();
  await dialog.locator('details').getByRole('button', { name: 'View in chat' }).click();
  await expect(page).toHaveURL(firstReply);
  await expect(reply.first()).toBeFocused();
  await page.goBack();
  await expect(composer).toHaveValue('Unsent in the other chat');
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

test('retries a lost Run now receipt after reload and starts a new run only on request', async ({ page, harness, message, isMobile }) => {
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
  if (isMobile) await retry.dispatchEvent('pointerdown', { pointerType: 'touch' });
  else await page.keyboard.down('Space');
  await release();
  await expect(run).toBeEnabled();
  // A touch browser can send the click to the new button under the finger.
  if (isMobile) await run.dispatchEvent('click', { detail: 1, pointerType: 'touch' });
  else await page.keyboard.up('Space');
  await expect(run).toBeEnabled();
  expect(posts).toHaveLength(1);
  await expect(dialog.getByRole('button', { name: 'Edit' })).toBeFocused();
  if (isMobile) await run.tap(); else await run.click();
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

test('keeps a different schedule started while the previous confirmation was in flight', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('Daily news');
  const create = await dailyDraft(page, message);
  const release = await closeBeforeConfirmation(page, url, create);
  await dailyDraft(page, message, '11:00');
  release();
  await expect(message).toHaveValue('');
  const lost = await loseReplies(page, url, 201);
  await create.click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Could not reach Pilot.');
  lost.found();
  page.once('dialog', confirmation => confirmation.accept());
  await page.reload();
  await expect(message).toHaveValue('Daily news');
  await dailyDraft(page, message, '11:00');
  await create.click();
  await expect(message).toHaveValue('');
  expect(lost.bodies[1]).toEqual(lost.bodies[0]);
  expect(await (await page.request.get(url)).json()).toHaveLength(2);
});

test('offers a separate copy only after checking a conflicting save', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  const lost = await loseReplies(page, url, 201);
  const dialog = page.getByRole('dialog');
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('Daily news');
  const create = await dailyDraft(page, message);
  await create.click();
  await expect(dialog.getByRole('alert')).toHaveText('Could not reach Pilot.');
  const [saved] = await (await page.request.get(url)).json();
  await expect(await page.request.put(url + '/' + saved.id, { headers: { Origin: harness.origin },
    data: { name: 'Updated', prompt: saved.prompt, schedule: { ...saved.schedule, expression: '0 11 * * *' } }
  })).toBeOK();
  await page.unroute(url);
  page.once('dialog', confirmation => confirmation.accept());
  await page.reload();
  await dailyDraft(page, message);
  await create.click();
  await expect(dialog.getByRole('alert')).toContainText('Updated · Daily at 11:00 · UTC');
  await dialog.getByRole('button', { name: 'Prepare a separate copy' }).click();
  await expect(message).toHaveValue('Daily news');
  expect(await (await page.request.get(url)).json()).toEqual([expect.objectContaining({ id: saved.id, name: 'Updated' })]);
  await create.click();
  await expect(message).toHaveValue('');
  expect(await (await page.request.get(url)).json()).toMatchObject([{ id: saved.id, name: 'Updated' }, { name: 'Daily news' }]);
  expect(lost.bodies).toHaveLength(1);
});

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

test('retries a blank schedule without consuming a cleared message that Undo can restore', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id;
  const lost = await loseReplies(page, url + '/routines', 201);
  await page.goto(harness.url + '/chats/' + chat.id);
  const dialog = page.getByRole('dialog');
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
  const schedule = async () => {
    await openScheduleFromSwitcher(page, message);
    await dialog.getByLabel('Name', { exact: true }).fill('Reminder');
    await dialog.getByLabel('Prompt', { exact: true }).fill('Prepare report');
    await dialog.getByLabel('Local date and time').fill(tomorrow);
    await dialog.getByRole('button', { name: 'Schedule message' }).click();
  };
  await message.fill(' ');
  await schedule();
  await expect(dialog.getByRole('alert')).toHaveText('Could not reach Pilot.');
  lost.found();
  page.once('dialog', confirmation => confirmation.accept());
  await page.reload();
  await page.route(url + '/messages', async route => route.fulfill({ response: await route.fetch(), json: {} }), { times: 1 });
  await sendMessage(page, 'Read once');
  const notice = page.getByText(/Delivery is unconfirmed/);
  await expect(notice).toBeVisible();
  await message.press('Control+a');
  await message.press('Backspace');
  await expect(message).toHaveValue('');
  await schedule();
  await expect(dialog.getByRole('heading', { name: 'Reminder' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close routines' }).click();
  expect(lost.bodies[1]).toEqual(lost.bodies[0]);
  await message.press('Control+z');
  await expect(message).toHaveValue('Read once');
  await expect(notice).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(message).toHaveValue('');
  await expect(page.locator('article.user')).toHaveCount(1);
});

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

test('keeps routine errors and keyboard focus beside the affected action on refresh', async ({ page, harness, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const routines = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), name: 'Report ' + i, revision: 1, state: 'paused', nextRunAt: null, lastRun: null,
    prompt: 'Report', schedule: { kind: 'once', localTime: '2020-06-07T09:00', timezone: 'UTC' }
  }));
  await page.route('**/conversations/' + chat.id + '/routines', route => route.fulfill({ json: routines }));
  await page.route('**/conversations/' + chat.id + '/routines/9', route => route.fulfill({
    status: 409, json: { error: 'This one-off time has passed. Edit its time to schedule it again.' }
  }));
  // Managing the chat's schedules uses its summary and is independent of the live transcript.
  await page.route('**/conversations/' + chat.id + '/events?delta=1', route => route.abort());
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/routines');
  await message.press('ControlOrMeta+Enter');
  const dialog = page.getByRole('dialog');
  const row = dialog.getByRole('listitem').last();
  await row.getByRole('button', { name: 'Resume' }).click();
  await expect(row.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await row.getByRole('button', { name: 'Delete' }).press('Enter');
  await expect(row.getByRole('button', { name: 'Cancel' })).toBeFocused();
  routines[9].revision++;
  routines[9].name = 'Retitled';
  for (const state of ['hidden', 'visible']) await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await expect(row).toContainText('Retitled');
  await expect(row.getByRole('button', { name: 'Confirm delete' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Edit' })).toBeFocused();
});

test('keeps focus on the selected routine report as new runs arrive', async ({ page, harness, isMobile, message }) => {
  const chat = await seedChat(page, harness, 'Reports');
  const url = harness.url + '/api/v1/conversations/' + chat.id + '/routines';
  const headers = { Origin: harness.origin };
  const { id } = await (await page.request.post(url, { headers, data: {
    name: 'Weekly news', prompt: 'Report', schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'UTC' }
  }})).json();
  const latest = async () => (await (await page.request.get(url)).json())[0].lastRun;
  const run = async () => {
    const response = await page.request.post(url + '/' + id + '/run', { headers, data: {} });
    await expect(response).toBeOK();
    await expect.poll(async () => (await latest()).status).toBe('completed');
    return response;
  };
  for (let i = 0; i < 4; i++) await run();
  const selected = (await latest()).messageId;
  await run();
  await page.clock.install();
  await page.goto(harness.url + '/chats/' + chat.id);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'All routines', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const previous = dialog.getByText('Previous runs');
  const links = dialog.getByRole('button', { name: 'View in chat' });
  await previous.click();
  await links.nth(1).focus();
  await links.nth(1).dispatchEvent('pointerdown');
  await run();
  await page.clock.fastForward(30_000);
  await expect(links.nth(2)).toBeFocused();
  // A tap sends mousedown before click. Neither should select the replacement.
  expect(await links.nth(1).evaluate(link =>
    link.dispatchEvent(new MouseEvent('mousedown', { detail: 1, bubbles: true, cancelable: true })))).toBe(false);
  await links.nth(1).dispatchEvent('click', { detail: 1 });
  await expect(links.nth(2)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator(`article[data-message-id="${selected}"]`)).toBeFocused();

  // Info only shows the latest report. Manage stays with its routine.
  await message.fill('/session');
  await message.press('Enter');
  const info = page.getByRole('tabpanel', { name: 'Info' });
  await info.getByRole('button', { name: 'View in chat' }).focus();
  await run();
  await expect(info.getByRole('button', { name: 'Manage' })).toBeFocused();
  await page.getByRole('button', { name: 'Close sidebar' }).click();

  await message.fill('/routines');
  await message.press('ControlOrMeta+Enter');
  await links.first().focus();
  await run();
  await page.clock.fastForward(5000);
  await expect(links.nth(1)).toBeFocused();
  await expect(links.nth(1)).toBeInViewport();
  // An in-flight poll still has the old list. Run now must update it even if the refetch fails.
  let fail = false;
  await page.route(url, route => fail ? route.abort() : route.continue());
  const poll = Promise.withResolvers<Route>();
  await page.route(url, route => poll.resolve(route), { times: 1 });
  await page.clock.fastForward(5000);
  const route = await poll.promise;
  const old = await route.fetch();
  await run(); // Another client finishes a run the list hasn't shown yet.
  const release = await holdRunReceipt(page, url);
  await expect.poll(async () => (await latest()).status).toBe('completed');
  await route.fulfill({ response: old });
  // The owner can move back to a report before Run now answers.
  await links.first().focus();
  fail = true;
  await release();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(links.nth(2)).toBeFocused();
  fail = false;
  await page.clock.fastForward(2500);
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeEnabled();
  // A poll caught another client's prompt before its answer. The receipt has both runs.
  const earlier = await (await run()).json();
  const accepted = await holdRunReceipt(page, url);
  await expect.poll(async () => (await latest()).status).toBe('completed');
  await page.route(url, route => route.fulfill({ json: [earlier] }), { times: 1 });
  await page.clock.fastForward(5000);
  await expect(dialog.getByText(/Last run.*running/)).toBeVisible();
  await links.first().focus();
  fail = true;
  await accepted();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(links.nth(1)).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled();
  fail = false;
  await page.clock.fastForward(2500);
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeEnabled();
  // A poll that already shows a newer report must keep it when the receipt arrives.
  const late = await holdRunReceipt(page, url);
  await expect.poll(async () => (await latest()).status).toBe('completed');
  await links.first().focus();
  await run();
  await page.clock.fastForward(5000);
  await expect(links.nth(2)).toBeFocused();
  fail = true;
  await late();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(links.nth(2)).toBeFocused();
  fail = false;
  // The oldest of the five reports drops out on the next refresh.
  await links.last().focus();
  await run();
  await page.clock.fastForward(5000);
  await expect(previous).toBeFocused();
  await links.first().focus();
  await expect(await page.request.delete(url + '/' + id, { headers })).toBeOK();
  await page.clock.fastForward(5000);
  await expect(dialog.getByRole('button', { name: 'New routine' })).toBeFocused();
});

test('sidebar routines shows schedules across recent and archived chats and opens the owning chat', async ({ page, harness, isMobile }) => {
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
  await page.goto(harness.url + '/chats/new');
  if (isMobile) await page.getByRole('button', { name:'Open navigation' }).click();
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
  refused.resolve();
  await expect(scoped.getByRole('button', {name:'Resume'})).toBeDisabled();
  await expect(scoped.getByRole('alert')).toBeHidden();
  await expect(scoped.getByRole('heading', {name:'Operations report'})).toHaveCount(0);
});

test('a newer message link or a draft supersedes a routine approval while its chat is loading', async ({page,harness,isMobile}) => {
  const chat = await seedChat(page, harness, 'Operations');
  const routine = {
    id:'1', revision:1, name:'Verify', state:'active', nextRunAt:null, lastRun:{status:'waiting', scheduledAt:1},
    schedule:{kind:'cron', expression:'0 9 * * 1-5', timezone:'UTC'}
  };
  await page.route('**/api/v1/routines?listed=1', route => route.fulfill({json:[
    {conversationId:chat.id, title:chat.title, archived:false, routines:[routine]}
  ]}));
  chat.status = 'running';
  chat.messages = [{id:'1.0', role:'user', text:'Earlier request'}];
  chat.liveTools = [{name:'bash', status:'sleeping', output:'', approval:{taskId:'22', park:1, arguments:'{}'}}];
  await holdSnapshot(page, chat);
  for (const newer of ['link', 'draft']) {
    const release = Promise.withResolvers<void>();
    await page.route('**/conversations/' + chat.id + '/events?delta=1', async route => {
      await release.promise;
      await route.fallback();
    }, {times:1});
    await page.goto(harness.url + '/chats/new');
    if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
    await page.getByRole('button', {name:'All routines', exact:true}).click();
    await page.getByRole('button', {name:'Open chat', exact:true}).click();
    const message = page.getByRole('textbox', {name:'Message', exact:true});
    if (newer === 'draft') await message.fill('Then');
    else await page.evaluate(() => new Promise<void>(resolve => {
      window.addEventListener('popstate', () => resolve(), {once:true});
      location.hash = '#message-1.0';
    }));
    await expect(page.getByRole('button', {name:'Latest message'})).toHaveCount(0);
    release.resolve();
    await expect(page.getByRole('region', {name:'Workspace approval'})).toBeVisible();
    await expect(newer === 'draft' ? message : page.locator('[id="message-1.0"]')).toBeFocused();
  }
});
