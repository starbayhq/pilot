#!/usr/bin/env node
// Photograph the built client with invented API responses. No Pilot server or account is needed.
//
//   (cd .. && pnpm install --frozen-lockfile && pnpm --filter @starbayhq/pilot-web build)
//   pnpm pictures                    all pictures
//   pnpm pictures nord notes         only files with either word in the name
//
// Set PILOT_REPO to use another checkout's build. For the dots on the welcome screen,
// Chromium needs a font with Braille characters, such as DejaVu Sans.
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { palettes } from '../src/data/palettes.ts';

const sharp = createRequire(createRequire(import.meta.url).resolve('astro/package.json'))('sharp');
const out = resolve('src/assets/screenshots');
const repo = resolve(process.env.PILOT_REPO || '..'), client = join(repo, 'packages/web/build');
const base = (await readFile(join(client, 'pilot-base-path.txt'), 'utf8')).trim();
const url = 'https://pilot.test' + base;

/* The chat. Every name and number in it is made up. */
const now = new Date(2026, 11, 22, 9, 41);
const minutes = count => now.getTime() - count * 60_000;
const model = { id: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', provider: 'openai', reasoning: true, supportsImages: true, thinkingLevels: ['low', 'medium', 'high'] };
const rows = [
  'Find the slow test', 'Morning news', 'Compare backup options', 'Plan the spring garden', 'Watch Caddy', 'Draft release notes',
  'Tip calculator', 'Recover a saved session', 'Review the color palette', 'Test the Linux installer', 'Choose a monospace font'
].map((title, index) => ({
  id: String(40 - index), title, model: model.id, thinkingLevel: 'medium', archived: false,
  createdAt: minutes(index < 3 ? 10 + index * 57 : (index - 2) * 1440),
  ...(index === 0 && { location: 'local', project: 'pantry' })
}));
const answer = `One file accounts for **71 of 94 seconds**.

| Tests | Monday | Today |
| --- | ---: | ---: |
| \`importer.test.ts\` | 3 s | **71 s** |

I moved the price list download from \`beforeEach\` to \`beforeAll\`. May I run the tests again?`;
const file = 'test/importer.test.ts';
const steps = [
  ['bash', { command: 'pnpm test --reporter=verbose' }, 'test/importer.test.ts (48 tests) 71s\nDuration 94s'],
  ['grep', { pattern: 'beforeEach', path: 'test' }, 'importer.test.ts:11: beforeEach(async () => {'],
  ['read', { path: file }, 'let prices: PriceList;\n\nbeforeEach(async () => {\n  prices = await fetchPrices();\n});'],
  ['edit', { path: file, edits: [{ oldText: 'beforeEach(async () => {', newText: 'beforeAll(async () => {' }] },
    'Successfully replaced 1 block(s) in test/importer.test.ts.']
];
function toolMessages(steps, first) {
  return steps.flatMap(([name, args, text], i) => [
    { id: `${2 * i + first}.0`, role: 'assistant', text: '', calls: [{ id: String(i), name, arguments: JSON.stringify(args) }] },
    { id: `${2 * i + first + 1}.0`, role: 'tool', callId: String(i), name, text }
  ]);
}
const chat = {
  ...rows[0], contextWindow: { used: 18_400, limit: 272_000, source: 'reported' }, status: 'running', runId: '7', partial: '',
  messages: [
    { id: '1.0', role: 'user', text: 'Our tests got slow. Find out why and fix it.', timestamp: minutes(3.2) },
    ...toolMessages(steps, 2),
    { id: '10.0', role: 'assistant', text: answer, timestamp: minutes(0.3), calls: [{ id: 'e', name: 'bash', arguments: '{"command":"pnpm test"}' }] }
  ],
  liveTools: [{ callId: 'e', name: 'bash', status: 'sleeping', output: '', approval: {
    taskId: '9', park: 1, location: 'local', workspaceName: 'This machine · pantry', arguments: '{\n  "command": "pnpm test"\n}'
  } }]
};
const projects = ['pantry', 'website'];
const agent = {
  model: model.id, thinkingLevel: 'medium', workspace: true, defaultLocation: 'local', projects, canCreateProjects: true,
  locations: [{ id: 'local', projects, canCreateProjects: true, folders: [{ name: 'pantry', directory: '/home/you/code/pantry' }] }],
  routineServiceChecks: true
};
// The add-ons that come with this Pilot, as its server lists them. They bring nine palettes, the welcome screen and Notes.
const addonFiles = join(repo, 'addons'), themeFiles = join(addonFiles, 'palettes/themes');
const themes = await Promise.all((await readdir(themeFiles)).map(async file => (
  { id: 'palettes.' + file.replace('.json', ''), ...JSON.parse(await readFile(join(themeFiles, file), 'utf8')) })));
const addons = await Promise.all((await readdir(addonFiles)).sort().map(async id => {
  const { name, description, on = false } = JSON.parse(await readFile(join(addonFiles, id, 'addon.json'), 'utf8'));
  const files = await readdir(join(addonFiles, id));
  return { id, name, description, source: 'Pilot', on, version: '1', ...on && files.includes('web.js') && { web: true },
    // The page has Eclipse built in. Any other folder without files of its own switches a feature of the server.
    ...files.length === 1 && id !== 'eclipse' && { feature: true }, ...id === 'palettes' && { themes } };
}));
const common = {
  addons, access: { mode: 'token' }, 'providers/openai/status': { connected: false },
  extensions: ['pilot.delegate', 'pilot.routines', 'pilot.questions', 'pilot.plan', 'pilot.system-diagnostics', 'pilot.web-artifacts', 'pilot.clock',
    'pilot.web-search', 'pilot.public-web', 'pilot.attachments', 'pilot.skills', 'pilot.add-ons', 'pilot.other-chats', 'pilot.mcp', 'pilot.coding', 'pilot.bash']
};
const answers = {
  ...common,
  models: [model], agent, conversations: rows, [`conversations/${chat.id}`]: chat,
  'conversations/activity': { waiting: [rows[0]], running: [], asking: [], unread: [] },
  [`conversations/${chat.id}/changes?workspaceRevision=0&view=chat`]: {
    omitted: false,
    files: [{
      path: file, binary: false, plus: 1, minus: 1,
      lines: [
        [9, 9, ' let prices: PriceList;'], [10, 10, ' '],
        [11, 0, '-beforeEach(async () => {'], [0, 11, '+beforeAll(async () => {'],
        [12, 12, '   prices = await fetchPrices();'], [13, 13, ' });'], [14, 14, ' ']
      ]
    }]
  }
};

/* A new workspace, with the same saved note in the light picture. */
const echo = { id: 'faux/faux-1', name: 'Local echo', provider: 'faux', reasoning: false, thinkingLevels: [] };
const note = {
  id: 'checklist', version: 1, pinned: false,
  body: `# Release checklist

Before publishing the next version of **Pilot**, run the checks locally.

## Verification

- [x] Review the changelog
- [x] Check keyboard navigation
- [ ] Test a clean install
- [ ] Smoke-test on mobile

## Clean build

\`\`\`sh
pnpm install --frozen-lockfile && pnpm check && pnpm test && pnpm build
\`\`\`

Keep the previous build handy until the new one is live.`
};
const home = {
  ...common, models: [echo], agent: { model: echo.id, locations: [] }, conversations: [],
  'conversations/activity': { waiting: [], running: [], asking: [], unread: [] },
  [`extensions/addon.notes/notes/${note.id}`]: note
};

/* Which part of it goes into which file. */
const desktop = { viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2 };
const phone = height => ({ viewport: { width: 412, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const gallery = { viewport: { width: 1280, height: 768 } };
const day = palettes.find(p => p.id === 'starship-day'), dawn = palettes.find(p => p.id === 'starship-dawn');
const pictures = [
  ...palettes.map(palette => ({ file: `chat/${palette.id}.webp`, palette, options: desktop, view: '/changes' })),
  ...palettes.map(palette => ({ file: `chat-phone/${palette.id}.webp`, palette, options: phone(780), start: true })),
  ...[day, dawn].map(palette => ({ file: `approval-${palette.scheme}.webp`, palette, options: phone(915) })),
  ...[day, dawn].flatMap(palette => [
    { file: `job/desktop-${palette.scheme}.webp`, palette, options: { ...desktop, viewport: { width: 680, height: 720 } }, job: true },
    { file: `job/phone-${palette.scheme}.webp`, palette, options: phone(780), job: true }
  ]),
  { file: 'welcome.png', palette: dawn, options: gallery },
  { file: 'notes.png', palette: day, options: gallery, view: 'addon.notes' }
].filter(({ file }) => process.argv.length < 3 || process.argv.slice(2).some(word => file.includes(word)));

async function take(browser, { file, palette, options, view, start, job }) {
  const page = await browser.newPage({ locale: 'en-US', colorScheme: palette.scheme, reducedMotion: 'reduce', serviceWorkers: 'block', ...options });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => { throw error; });
  await page.clock.setFixedTime(now);
  const responses = options === gallery ? home : answers;
  await page.route('**/*', route => {
    const request = route.request();
    if (!request.url().startsWith(url) || request.method() !== 'GET') return route.abort();
    const path = request.url().slice(url.length);
    const [, addon, name] = path.match(/^api\/v1\/addons\/([a-z-]+)\/1\/([\w.-]+)$/) ?? [];
    if (addon) return route.fulfill({ path: join(addonFiles, addon, name) });
    if (path.startsWith('api/v1/')) {
      const json = responses[path.slice('api/v1/'.length)];
      if (!json) throw new Error(`Missing fixture for ${path}`);
      return route.fulfill({ json });
    }
    return route.fulfill({ path: join(client, request.isNavigationRequest() ? 'index.html' : path) });
  });
  // Starship Day and Starship Dawn are Pilot's own colors, so they have no ID.
  const theme = palette.id.startsWith('starship-') ? '' : 'palettes.' + palette.id;
  await page.addInitScript(({ base, palette, theme, view, last, snapshot }) => {
    const { scheme } = palette;
    localStorage.setItem('pilot.appearance', JSON.stringify({ mode: scheme, [scheme + 'Theme']: theme }));
    localStorage.setItem('pilot.panel:' + base, JSON.stringify({ open: !!view, view, width: 360 }));
    if (view === 'addon.notes') {
      localStorage.setItem(`pilot.notes:${base}:last`, last);
      localStorage.setItem(`pilot.notes:${base}:preview`, '1');
    }
    // Leave the stream open after its first snapshot so the app doesn't start reconnecting.
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        const data = JSON.stringify({ version: 2, snapshot });
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('snapshot', { data })));
      }
      close() {}
    };
  }, { base, palette, theme, view, last: note.id, snapshot: chat });

  await page.goto(url + 'chats/' + (options === gallery || job ? 'new' : chat.id));
  await expect(page.locator('html')).toHaveAttribute('data-scheme', palette.scheme);
  if (theme) await expect(page.locator('html')).toHaveAttribute('data-palette', theme);
  else await expect(page.locator('html')).not.toHaveAttribute('data-palette');
  if (job) {
    await page.getByRole('button', { name: /^Workspace/ }).click();
    const picker = page.getByRole('dialog', { name: 'Workspace' });
    await picker.getByRole('combobox', { name: 'Project' }).fill('pantry');
    await picker.getByRole('checkbox', { name: 'Work in a separate copy' }).check();
    await picker.getByRole('button', { name: 'Use workspace' }).click();
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Move the importer to the new price API and remove the old client.');
    await page.getByRole('button', { name: 'Hand over as a job' }).click();
    const setup = page.getByRole('group', { name: 'Hand over a job' });
    await setup.getByLabel('Done when this command succeeds').fill('pnpm test');
    await setup.getByLabel('Cost limit').selectOption('$5');
    await setup.getByRole('checkbox', { name: /without asking/ }).check();
    await expect(setup.getByRole('checkbox', { name: /separate copy of pantry/ })).toBeChecked();
  } else if (options === gallery) {
    await expect(page.getByRole('button', { name: 'Enabled features' })).toContainText(/3 interface.*16 server/);
    if (view) await expect(page.getByRole('heading', { name: 'Release checklist' })).toBeVisible();
  } else {
    await expect(page.locator('.activity-line')).toHaveText([
      '4 steps · 1 command, 1 search, 1 file read, 1 edit · Edited test/importer.test.ts', '1 waiting for approval · Command: pnpm test'
    ]);
    if (view) await expect(page.getByRole('table', { name: 'Changed lines' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
    await expect(page.getByText('Reconnecting…')).toHaveCount(0);
  }
  await page.mouse.move(3, 3);
  await page.evaluate(() => { document.activeElement?.blur(); return document.fonts.ready; });
  if (start) await page.getByText('Find out why and fix it.').evaluate(element => element.scrollIntoView({ block: 'center' }));

  const path = join(out, file);
  await mkdir(dirname(path), { recursive: true });
  const screenshot = { animations: 'disabled', caret: 'hide' };
  if (job) await sharp(await page.locator('form.message-form').screenshot(screenshot)).webp({ lossless: true, effort: 6 }).toFile(path);
  else if (file.endsWith('.png')) await page.screenshot({ ...screenshot, path });
  else await sharp(await page.screenshot(screenshot)).webp({ lossless: true, effort: 6 }).toFile(path);
  await page.close();
  console.log(path);
}

const browser = await chromium.launch();
try {
  for (const picture of pictures) await take(browser, picture);
} finally {
  await browser.close();
}
