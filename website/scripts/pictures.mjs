#!/usr/bin/env node
// Photograph the built client with invented API responses. No Pilot server or account is needed.
//
//   (cd .. && pnpm install --frozen-lockfile && pnpm --filter @starbayhq/pilot-web build)
//   pnpm pictures                    all 26 pictures
//   pnpm pictures nord notes         only files with either word in the name
//
// Set PILOT_REPO to use another checkout's build. For the dots on the welcome screen,
// Chromium needs a font with Braille characters, such as DejaVu Sans.
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { palettes } from '../src/data/palettes.ts';

const sharp = createRequire(createRequire(import.meta.url).resolve('astro/package.json'))('sharp');
const out = resolve('src/assets/screenshots');
const client = resolve(process.env.PILOT_REPO || '..', 'packages/web/build');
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
const chat = {
  ...rows[0], contextWindow: { used: 18_400, limit: 272_000, source: 'reported' }, status: 'running', runId: '7', partial: '',
  messages: [
    { id: '1.0', role: 'user', text: 'Our tests got slow. Find out why and fix it.', timestamp: minutes(3.2) },
    ...steps.flatMap(([name, args, text], i) => [
      { id: `${2 * i + 2}.0`, role: 'assistant', text: '', calls: [{ id: String(i), name, arguments: JSON.stringify(args) }] },
      { id: `${2 * i + 3}.0`, role: 'tool', callId: String(i), name, text }
    ]),
    { id: '10.0', role: 'assistant', text: answer, timestamp: minutes(0.3), calls: [{ id: 'e', name: 'bash', arguments: '{"command":"pnpm test"}' }] }
  ],
  liveTools: [{ callId: 'e', name: 'bash', status: 'sleeping', output: '', approval: {
    taskId: '9', park: 1, location: 'local', workspaceName: 'This machine · pantry', arguments: '{\n  "command": "pnpm test"\n}'
  } }]
};
const projects = ['pantry', 'website'];
const agent = {
  model: model.id, thinkingLevel: 'medium', workspace: true, defaultLocation: 'local', projects, canCreateProjects: true,
  locations: [{ id: 'local', projects, canCreateProjects: true }], routineServiceChecks: true
};
const common = {
  access: { mode: 'token' }, 'providers/openai/status': { enabled: false, connected: false },
  extensions: ['eclipse', 'pilot.clock', 'pilot.delegate', 'pilot.routines', 'pilot.questions', 'pilot.system-diagnostics',
    'pilot.web-artifacts', 'pilot.web-search', 'pilot.public-web', 'pilot.coding']
};
const answers = {
  ...common,
  models: [model], agent, conversations: rows, [`conversations/${chat.id}`]: chat,
  'conversations/activity': { waiting: [rows[0]], running: [], asking: [], unread: [] },
  [`conversations/${chat.id}/changes?workspaceRevision=0`]: {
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
  [`extensions/eclipse/notes/${note.id}`]: note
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
  { file: 'welcome.png', palette: dawn, options: gallery },
  { file: 'notes.png', palette: day, options: gallery, view: 'eclipse' }
].filter(({ file }) => process.argv.length < 3 || process.argv.slice(2).some(word => file.includes(word)));

async function take(browser, { file, palette, options, view, start }) {
  const page = await browser.newPage({ locale: 'en-US', colorScheme: palette.scheme, reducedMotion: 'reduce', serviceWorkers: 'block', ...options });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => { throw error; });
  await page.clock.setFixedTime(now);
  const responses = options === gallery ? home : answers;
  await page.route('**/*', route => {
    const request = route.request();
    if (!request.url().startsWith(url) || request.method() !== 'GET') return route.abort();
    const path = request.url().slice(url.length);
    if (path.startsWith('api/v1/')) {
      const json = responses[path.slice('api/v1/'.length)];
      if (!json) throw new Error(`Missing fixture for ${path}`);
      return route.fulfill({ json });
    }
    return route.fulfill({ path: join(client, request.isNavigationRequest() ? 'index.html' : path) });
  });
  await page.addInitScript(({ base, palette, view, last, snapshot }) => {
    const { scheme, id } = palette;
    localStorage.setItem('pilot.appearance', JSON.stringify({ mode: scheme, [scheme + 'Theme']: 'eclipse-' + id }));
    localStorage.setItem('pilot.panel:' + base, JSON.stringify({ open: !!view, view, width: 360 }));
    if (view === 'eclipse') {
      localStorage.setItem(`pilot.eclipse.${base}.notes.last`, last);
      localStorage.setItem(`pilot.eclipse.${base}.notes.preview`, '1');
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
  }, { base, palette, view, last: note.id, snapshot: chat });

  await page.goto(url + 'chats/' + (options === gallery ? 'new' : chat.id));
  await expect(page.locator('html')).toHaveAttribute('data-palette', `eclipse-${palette.id}`);
  if (options === gallery) {
    await expect(page.getByRole('button', { name: 'Enabled features' })).toContainText('10 server');
    if (view) await expect(page.getByRole('heading', { name: 'Release checklist' })).toBeVisible();
  } else {
    await expect(page.locator('.activity-line')).toHaveText([
      '4 steps · Command: pnpm test --reporter=verbose', '1 waiting for approval · Command: pnpm test'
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
  if (file.endsWith('.png')) await page.screenshot({ ...screenshot, path });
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
