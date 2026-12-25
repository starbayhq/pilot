import { expect, test } from '@playwright/test';
import { openDist, origin } from '../scripts/lib/browser.mjs';

const guide = `${origin}/handbook/style-guide/`;
const samples = [
  {
    id: 'startup-flow', mobile: 'The host locates the built web files',
    text: ['const base = baseFile.trim()', 'The server begins listening', 'Startup stops before the runtime opens']
  },
  { id: 'startup-files', mobile: 'Generated web assets', text: ['pilot-base-path.txt', 'host.ts'] },
  {
    id: 'places', mobile: 'Node.js',
    text: ['The host runs the server', 'Core applies admission rules', 'An exclusive transaction', 'public credentials and the relying-party hostname']
  },
  {
    id: 'storage', mobile: 'Default storage directory',
    text: [
      'Pi Durable stores chat entries', 'The file stays on disk', 'Uploaded bytes', 'Written after the original',
      'Present during recovery enrollment', 'whether new workspace chats start in YOLO mode', 'Project folders for This machine'
    ]
  },
  {
    id: 'project-access', mobile: 'A host directory at',
    text: [
      'A project folder under the Pilot data directory or in the SSH account', 'Read and search only',
      'Bash and file calls run offline', 'uses a networked stage', 'The Pilot host can call Exa or Jina Reader when granted'
    ]
  },
  { id: 'project-pair', mobile: 'Host reader', text: ['A named Docker volume'] },
  {
    id: 'docker-args', mobile: 'Remove the container on exit',
    text: ['--network=none', 'The named workspace volume persists', 'The optional Git clone fetch stage gets a bridge network', 'Keep the process from gaining privileges']
  },
  { id: 'docker-mounts', mobile: 'Writable temporary filesystem', text: ['Mount the project volume at the workspace path'] },
  {
    id: 'reconnect', mobile: 'Where does Pilot store a conversation?',
    text: ['Connection interrupted', 'Reconnecting…', 'Pi Durable stores the conversation in durable.sqlite.']
  },
  { id: 'resync', mobile: 'What time is it in UTC?', text: ['current_time', 'resync'] },
  {
    id: 'message-quiz', mobile: 'You close the tab halfway through a reply.',
    text: ['The host keeps running it', 'Pi Durable continues the run on the host.', 'Matching input returns the original submission ID.', 'without replaying earlier deltas']
  },
  { id: 'startup-quiz', mobile: 'You start the host before building', text: ['The queue keeps a promise with a rejection handler'] }
];

const screen = (page, id) => page.locator(`#${id} [data-pagefind-ignore]`);
const heading = (root, name) => root.getByRole('heading', { name, exact: true });

// The guide is a full chapter. Each figure hydrates only when it comes into view.
async function ready(figure) {
  await figure.evaluate(element => element.scrollIntoView({ block: 'start' }));
  await expect(figure.locator('xpath=ancestor::astro-island')).not.toHaveAttribute('ssr');
}

test.beforeEach(async ({ context, page }) => {
  await openDist(context);
  await page.goto(guide);
});

test.describe('Without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('every figure has a readable version, including quiz explanations', async ({ page }) => {
    for (const { id, mobile, text } of samples) {
      const reading = page.locator(`#${id} .reading`);
      await expect(reading).toBeVisible();
      await expect(screen(page, id)).toBeHidden();
      for (const excerpt of [mobile, ...text]) await expect(reading).toContainText(excerpt);
    }
    const details = page.locator('#message-quiz details').first();
    await expect(details).not.toHaveAttribute('open');
    await details.locator('summary').click();
    await expect(details.getByText(/Closing the tab ends its watch/)).toBeVisible();
  });
});

test('print shows the full reading version and quiz answers instead of controls', async ({ page }) => {
  await page.emulateMedia({ media: 'print' });
  for (const { id } of samples) {
    await expect(page.locator(`#${id} .reading`)).toBeVisible();
    await expect(screen(page, id)).toBeHidden();
  }
  await expect(page.locator('#message-quiz details').first().getByText(/Closing the tab ends its watch/)).toBeVisible();
});

test('figures fit a 360 px phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 844 });
  for (const { id, mobile } of samples) {
    const figure = screen(page, id);
    await ready(figure);
    await expect(figure.getByText(mobile).first()).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  }
});

test('Walkthrough keeps the active hop and explanation visible on desktop and phone', async ({ page }) => {
  const figure = screen(page, 'startup-flow');
  await ready(figure);
  const next = figure.getByRole('button', { name: 'Next', exact: true });
  await next.click();
  await expect(heading(figure, 'The host reads the base path')).toBeInViewport({ ratio: 1 });
  await expect(figure.getByRole('link', { name: 'packages/server/src/host.ts', exact: true })).toHaveAttribute('href', /\/packages\/server\/src\/host\.ts$/);
  await page.keyboard.press('ArrowRight');
  await expect(heading(figure, 'The host opens the core runtime')).toBeVisible();
  await page.keyboard.press('End');
  await expect(figure.locator('[aria-current=step]')).toBeInViewport({ ratio: 1 });
  await expect(heading(figure, 'The server begins listening')).toBeInViewport({ ratio: 1 });
  await expect(next).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(heading(figure, 'The host builds the Hono app')).toBeVisible();
  await figure.getByRole('button', { name: /Step 5:/ }).click();
  await expect(heading(figure, 'The host loads instructions and extensions')).toBeVisible();
  await page.keyboard.press('Home');
  await expect(heading(figure, 'The host locates the built web files')).toBeVisible();
  await page.getByRole('banner').getByRole('link', { name: 'Handbook', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(heading(figure, 'The host locates the built web files')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await ready(figure);
  await next.focus();
  await page.keyboard.press('End');
  await expect(figure.locator('[aria-current=step]')).toBeInViewport({ ratio: 1 });
  await expect(heading(figure, 'The server begins listening')).toBeInViewport({ ratio: 1 });
  await figure.getByRole('button', { name: /Step 3:/ }).click();
  await expect(heading(figure, 'The host opens the core runtime')).toBeInViewport({ ratio: 1 });
  await expect(figure.locator('[aria-current=step]')).toBeInViewport({ ratio: 1 });
  await expect(figure.locator('.figure-detail')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  const built = figure.getByRole('tab', { name: 'Client built' });
  await built.press('ArrowRight');
  await expect(figure.getByRole('tab', { name: 'Missing build' })).toBeFocused();
  await expect(heading(figure, 'The host cannot find the web build')).toBeVisible();
  await next.click();
  await expect(heading(figure, 'Startup stops before the runtime opens')).toBeVisible();
  await built.click();
  await expect(heading(figure, 'The host locates the built web files')).toBeVisible();
});

test('Explorer follows a relation with the keyboard and marks its peer', async ({ page }) => {
  const figure = screen(page, 'places');
  await ready(figure);
  await figure.getByRole('button', { name: 'Core Related', exact: true }).click();
  await expect(heading(figure, 'Core')).toBeVisible();
  await expect(figure.getByText('Pilot host / Node.js')).toBeVisible();
  await figure.getByRole('button', { name: 'Pi Durable Commits admissions' }).press('Enter');
  await expect(heading(figure, 'Pi Durable')).toBeVisible();
  await expect(figure.getByRole('button', { name: 'durable.sqlite Related', exact: true })).toBeVisible();
});

test('FileTree opens a folder and reveals a line body in place', async ({ page }) => {
  const figure = screen(page, 'storage');
  await ready(figure);
  const folder = figure.getByRole('button', { name: 'Contents of uploads/' });
  await expect(folder).toHaveAttribute('aria-expanded', 'false');
  await folder.click();
  await expect(figure.getByText('metadata.json', { exact: true })).toBeVisible();
  const file = figure.getByRole('button', { name: 'durable.sqlite', exact: true });
  await file.press('Space');
  await expect(file).toHaveAttribute('aria-expanded', 'true');
  await expect(figure.getByText(/Pi Durable stores chat entries/)).toBeVisible();
  await folder.press('Enter');
  await expect(figure.getByText('metadata.json', { exact: true })).toBeHidden();
});

test('Anatomy selects hotspots with pointer and keyboard and leaves outside arrow keys alone', async ({ page }) => {
  const figure = screen(page, 'docker-args');
  await ready(figure);
  await figure.getByRole('button', { name: /Networking depends/ }).click();
  await expect(figure.getByRole('heading', { name: /Networking depends/ })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(figure.getByRole('heading', { name: /Read-only root/ })).toBeVisible();
  await page.getByRole('banner').getByRole('link', { name: 'Handbook', exact: true }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(figure.getByRole('heading', { name: /Read-only root/ })).toBeVisible();
  await figure.getByRole('button', { name: 'Next', exact: true }).press('Enter');
  await expect(figure.getByRole('heading', { name: /Keep the process/ })).toBeVisible();
});

test('Compare picks mobile columns and filters rows', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const figure = screen(page, 'project-access');
  await ready(figure);
  await expect(figure.getByRole('columnheader')).toHaveCount(2);
  const header = figure.getByRole('columnheader', { name: /Host reader/ });
  expect((await header.boundingBox()).width).toBeGreaterThan(180);
  await figure.getByRole('button', { name: 'Docker', exact: true }).click();
  await expect(figure.getByRole('columnheader')).toHaveCount(3);
  await figure.getByRole('button', { name: 'Development workspace', exact: true }).press('Space');
  await expect(figure.getByRole('columnheader', { name: /Host reader/ })).toBeHidden();
  await expect(figure.getByRole('columnheader', { name: /Development workspace/ })).toBeVisible();
  await figure.getByRole('button', { name: 'Execution', exact: true }).click();
  await expect(figure.getByRole('rowheader', { name: 'Network access' })).toBeVisible();
  await expect(figure.getByRole('rowheader', { name: 'Where files live' })).toBeHidden();
  await figure.getByRole('button', { name: 'All rows' }).press('Enter');
  await expect(figure.getByRole('rowheader', { name: 'Where files live' })).toBeVisible();
});

test('Quiz marks a choice, reveals the answer and resets focus', async ({ page }) => {
  const figure = screen(page, 'message-quiz');
  await ready(figure);
  const wrong = figure.getByRole('button', { name: /^The host cancels it/ });
  const correct = figure.getByRole('button', { name: /^The host keeps running it/ });
  await wrong.click();
  await expect(wrong).toHaveAttribute('data-result', 'wrong');
  await expect(correct).toHaveAttribute('data-result', 'correct');
  await expect(figure.getByText(/Closing the tab ends its watch/)).toBeVisible();
  await figure.getByRole('button', { name: 'Try again' }).press('Enter');
  await expect(wrong).toBeFocused();
  await expect(figure.getByText(/Closing the tab ends its watch/)).toBeHidden();
  await correct.press('Space');
  await expect(figure.getByText('Correct.', { exact: true })).toBeVisible();
});

test('StreamPlayer steps through a drop, plays from a fresh snapshot and restarts', async ({ page }) => {
  const figure = screen(page, 'reconnect');
  await ready(figure);
  await page.clock.install();
  const step = figure.getByRole('button', { name: 'Step', exact: true });
  await step.click();
  await expect(figure.getByText('Assistant · partial')).toBeVisible();
  await step.press('Enter');
  await expect(figure.getByText('Reconnecting…')).toBeVisible();
  await step.click();
  await expect(figure.locator('[aria-current=step]')).toContainText('reconnect');
  await expect(figure.getByText('Pi Durable stores the conversation in', { exact: true })).toBeVisible();
  await figure.getByLabel('Speed').selectOption('2');
  await figure.getByRole('button', { name: 'Play', exact: true }).press('Space');
  await figure.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.clock.runFor(450);
  await expect(figure.getByText('4 of 5')).toBeVisible();
  await figure.getByRole('button', { name: 'Play', exact: true }).click();
  await page.clock.runFor(450);
  await expect(figure.getByText('Pi Durable stores the conversation in durable.sqlite.', { exact: true })).toBeVisible();
  await figure.getByRole('button', { name: 'Restart' }).press('Enter');
  await expect(figure.getByText('1 of 5')).toBeVisible();
});

test('Walkthrough shows complete hops and keeps seven lane labels on single lines', async ({ page }) => {
  const diagram = screen(page, 'startup-flow').getByRole('list', { name: 'Sequence diagram' });
  const last = diagram.getByRole('button', { name: /Step 9:.*server\.listen/ });
  await expect(last).toBeVisible();
  const spacing = await diagram.evaluate(list => {
    const first = list.querySelector('li:first-child');
    const last = list.querySelector('li:last-child');
    const bounds = list.getBoundingClientRect();
    return {
      top: first.getBoundingClientRect().top - bounds.top,
      bottom: bounds.bottom - last.getBoundingClientRect().bottom,
      overflows: list.scrollHeight > list.clientHeight,
    };
  });
  expect(spacing.top).toBeGreaterThan(0);
  expect(spacing.bottom).toBe(spacing.top);
  expect(spacing.overflows).toBe(false);

  for (const width of [1440, 660, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    const figure = screen(page, 'startup-flow');
    const lanes = figure.locator('.lane');
    await expect(lanes).toHaveCount(7);
    await expect(lanes.last()).toHaveAttribute('title', 'HTTP · node:http');
    const singleLines = await lanes.locator('strong, small').evaluateAll(labels =>
      labels.every(label => label.scrollHeight <= label.clientHeight && getComputedStyle(label).whiteSpace === 'nowrap'));
    expect(singleLines).toBe(true);
    const first = figure.getByRole('button', { name: /Step 1:/ });
    const second = figure.getByRole('button', { name: /Step 2:/ });
    const firstBounds = await first.boundingBox();
    expect((await second.boundingBox()).y).toBe(firstBounds.y + firstBounds.height);
    const label = await first.locator('.hop-label').boundingBox();
    const shaft = await first.locator('.shaft').boundingBox();
    expect(Math.abs(label.x + label.width / 2 - shaft.x - shaft.width / 2)).toBeLessThan(1);
  }
});

test('FileTree aligns names and layer dots at the same depth', async ({ page }) => {
  const figure = screen(page, 'storage');
  const names = ['durable.sqlite', 'uploads/', 'access-token', 'passkeys/'];
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 900 });
    const positions = await Promise.all(names.map(async name => {
      const code = figure.getByText(name, { exact: true });
      const dot = code.locator('xpath=preceding-sibling::span');
      return [(await code.boundingBox()).x, (await dot.boundingBox()).x];
    }));
    for (const position of positions) expect(position).toEqual(positions[0]);
  }
});

test('Compare shows two columns at text width and hides the picker for a pair', async ({ page }) => {
  const several = screen(page, 'project-access');
  const pair = screen(page, 'project-pair');
  await expect(several.getByRole('columnheader')).toHaveCount(4);
  await expect(several.getByRole('group', { name: 'Columns' })).toBeHidden();
  await page.setViewportSize({ width: 660, height: 900 });
  await expect(several.getByRole('columnheader')).toHaveCount(3);
  await expect(several.getByRole('group', { name: 'Columns' })).toBeVisible();
  await expect(pair.getByRole('columnheader')).toHaveCount(3);
  await expect(pair.getByRole('group', { name: 'Columns' })).toBeHidden();

  await page.setViewportSize({ width: 540, height: 900 });
  await expect(pair.getByRole('columnheader')).toHaveCount(3);
  await expect(pair.getByRole('group', { name: 'Columns' })).toBeHidden();

  await page.setViewportSize({ width: 360, height: 844 });
  await expect(several.getByRole('columnheader')).toHaveCount(2);
  await expect(pair.getByRole('columnheader')).toHaveCount(2);
  await expect(pair.getByRole('group', { name: 'Columns' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('Quiz keeps feedback at its natural single-line size beside long answers', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [360, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(guide);
      for (const [id, name] of [['message-quiz', /You reconnect while/], ['startup-quiz', /You start the host/]]) {
        const figure = screen(page, id);
        const question = figure.getByRole('group', { name });
        await ready(figure);
        const buttons = question.getByRole('button');
        await buttons.nth(0).click();
        await expect(buttons.nth(0)).toHaveAttribute('data-result', 'correct');
        await figure.getByRole('button', { name: 'Try again' }).click();
        await buttons.nth(1).click();
        await expect(buttons.nth(1)).toHaveAttribute('data-result', 'wrong');
        const badges = question.locator('small');
        await expect(badges).toHaveCount(2);
        expect(await badges.evaluateAll(items => items.every(badge => {
          const box = badge.getBoundingClientRect();
          const option = badge.parentElement.getBoundingClientRect();
          const style = getComputedStyle(badge);
          return style.whiteSpace === 'nowrap' && style.flexShrink === '0' &&
            badge.scrollWidth <= badge.clientWidth && box.right < option.right;
        }))).toBe(true);
      }
    }
  }
});

test('Explorer reveals the selected heading on a phone without moving focus', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 480 });
  for (const reducedMotion of ['reduce', 'no-preference']) {
    await page.emulateMedia({ reducedMotion });
    await page.goto(guide);
    const figure = screen(page, 'places');
    await ready(figure);
    const core = figure.getByRole('button', { name: 'Core Related', exact: true });
    await expect(heading(figure, 'Hono')).not.toBeInViewport();
    await core.click();
    await expect(heading(figure, 'Core')).toBeInViewport({ ratio: 1 });
    await expect(figure.getByRole('button', { name: 'Core Selected', exact: true })).toBeFocused();
  }
});

test('FileTree uses the same short connector across nesting levels and entries', async ({ page }) => {
  const figure = screen(page, 'storage');
  await ready(figure);
  await figure.getByRole('button', { name: 'Contents of uploads/' }).click();
  const connectors = await figure.locator('.branch > li').evaluateAll(rows => rows
    .filter(row => row.getClientRects().length)
    .map(row => Number.parseFloat(getComputedStyle(row, '::after').inlineSize)));
  expect(connectors.length).toBeGreaterThan(7);
  expect(new Set(connectors).size).toBe(1);
  expect(connectors[0]).toBeGreaterThan(0);
  expect(connectors[0]).toBeLessThan(24);
});
