#!/usr/bin/env node
// Take the homepage's pictures of Pilot: one invented chat in the real app, in all 11 palettes.
//
//   git clone https://github.com/starbayhq/pilot.git ../../pilot-pictures
//   (cd ../../pilot-pictures && pnpm install --frozen-lockfile && pnpm build)
//   PILOT_REPO=../../pilot-pictures pnpm pictures
//   PILOT_REPO=../../pilot-pictures pnpm pictures nord     only the files with this in their name
//
// Use a clone of its own, never the folder you run Pilot from. The script starts that copy with an
// empty data folder, answers the browser's requests with the chat below and deletes the folder again.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { palettes } from '../src/data/palettes.ts';

const sharp = createRequire(createRequire(import.meta.url).resolve('astro/package.json'))('sharp');
const out = resolve('src/assets/screenshots');
const repo = process.env.PILOT_REPO && resolve(process.env.PILOT_REPO);
if (!repo || !existsSync(join(repo, 'packages/server/dist/server.mjs'))) {
  throw new Error('Set PILOT_REPO to a fresh clone of Pilot in which you ran `pnpm install` and `pnpm build`.');
}
if (existsSync(join(repo, 'data'))) throw new Error(`Pilot has run in ${repo}. Use a fresh clone instead.`);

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
const answer = `The suite takes **94 seconds**, and 71 of them go to one file.

| Tests | Monday | Today |
| --- | ---: | ---: |
| \`importer.test.ts\` | 3 s | **71 s** |
| Everything else | 22 s | 23 s |

Since Tuesday, \`beforeEach\` downloads the price list again for each of the 48 tests in it. I moved the download to \`beforeAll\`, so it happens once. May I run the tests again?`;
const steps = [
  { id: 'a', name: 'bash', arguments: '{"command":"pnpm test --reporter=verbose"}' },
  { id: 'b', name: 'grep', arguments: '{"pattern":"beforeEach","path":"test"}' },
  { id: 'c', name: 'read', arguments: '{"path":"test/importer.test.ts"}' },
  { id: 'd', name: 'edit', arguments: '{"path":"test/importer.test.ts"}' }
];
const chat = {
  ...rows[0], contextWindow: { used: 18_400, limit: 272_000, source: 'reported' }, status: 'running', runId: '7', partial: '',
  messages: [
    { id: '1', role: 'user', text: 'The test suite got slow this week. Find out why and fix it.', timestamp: minutes(3.2) },
    { id: '2', role: 'assistant', text: '', timestamp: minutes(3), calls: steps },
    ...steps.map(({ id, name }, index) => ({ id: `3.${index}`, role: 'tool', callId: id, name, text: 'Done.' })),
    { id: '5', role: 'assistant', text: answer, timestamp: minutes(0.3), calls: [{ id: 'e', name: 'bash', arguments: '{"command":"pnpm test"}' }] }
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
const answers = {
  models: [model], agent, conversations: rows, 'conversations/awaiting-approval': [chat.id], [`conversations/${chat.id}`]: chat
};

/* Which part of it goes into which file. */
const desktop = { viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2 };
const phone = height => ({ viewport: { width: 412, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const pictures = [
  ...palettes.map(palette => ({ file: `chat/${palette.id}`, palette, options: desktop })),
  ...palettes.map(palette => ({ file: `chat-phone/${palette.id}`, palette, options: phone(780), start: true })),
  ...['Starship Day', 'Starship Dawn'].map(name => palettes.find(palette => palette.name === name))
    .map(palette => ({ file: `approval-${palette.scheme}`, palette, options: phone(915) }))
].filter(({ file }) => process.argv.length < 3 || process.argv.slice(2).some(word => file.includes(word)));

async function freePort() {
  await using probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  return probe.address().port;
}

async function take(browser, url, token, { file, palette, options, start }) {
  const page = await browser.newPage({ locale: 'en-US', colorScheme: palette.scheme, reducedMotion: 'reduce', serviceWorkers: 'block', ...options });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => { throw error; });
  await page.clock.setFixedTime(now);
  for (const [path, json] of Object.entries(answers)) {
    await page.route(`**/api/v1/${path}`, route => route.request().method() === 'GET' ? route.fulfill({ json }) : route.continue());
  }
  await page.route(`**/conversations/${chat.id}/events?delta=1`, route => route.fulfill({
    contentType: 'text/event-stream', body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify({ version: 1, snapshot: chat })}\n\n`
  }));

  await page.goto(`${url}/chats/${chat.id}`);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await expect(page.getByRole('region', { name: 'Workspace approval' })).toBeVisible();

  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  const appearance = page.getByRole('dialog', { name: 'Appearance', exact: true });
  await appearance.getByRole('radio', { name: palette.scheme === 'light' ? 'Light' : 'Dark', exact: true }).check();
  await appearance.getByRole('radio', { name: palette.name, exact: true }).check();
  await page.keyboard.press('Escape');
  await expect(appearance).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-palette', `eclipse-${palette.id}`);

  if (start) await page.getByText('Find out why and fix it.').evaluate(element => element.scrollIntoView({ block: 'center' }));
  await page.mouse.move(3, 3);
  await page.evaluate(() => { document.activeElement?.blur(); return document.fonts.ready; });
  await page.waitForTimeout(250);
  await expect(page.getByText('Reconnecting…')).toHaveCount(0);

  const path = join(out, `${file}.webp`);
  await mkdir(dirname(path), { recursive: true });
  await sharp(await page.screenshot({ animations: 'disabled', caret: 'hide' })).webp({ lossless: true, effort: 6 }).toFile(path);
  await page.close();
  console.log(path);
}

const folder = await mkdtemp(join(tmpdir(), 'pilot-pictures-'));
const base = (await readFile(join(repo, 'packages/web/build/pilot-base-path.txt'), 'utf8')).trim().slice(0, -1);
const port = await freePort();
const url = `http://127.0.0.1:${port}${base}`;
const config = join(folder, 'config.toml');
await writeFile(config, `[server]\nhost = "127.0.0.1"\nport = ${port}\n[storage]\ndata_dir = "./data"\n[agent]\ninstructions = ${JSON.stringify(join(repo, 'agents/chat.md'))}\n`);
const server = spawn(process.execPath, ['packages/server/dist/server.mjs'], {
  cwd: repo, stdio: 'ignore', env: { HOME: folder, PATH: process.env.PATH, NODE_ENV: 'production', PILOT_CONFIG: config }
});
const closed = once(server, 'close');
let browser;
try {
  await expect.poll(() => fetch(`${url}/healthz`).then(response => response.status).catch(() => 0), { timeout: 10_000 }).toBe(200);
  const token = (await readFile(join(folder, 'data/access-token'), 'utf8')).trim();
  browser = await chromium.launch();
  for (const picture of pictures) await take(browser, url, token, picture);
} finally {
  await browser?.close();
  if (server.exitCode === null) server.kill('SIGTERM');
  await closed;
  await rm(folder, { recursive: true, force: true });
}
