import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { origin } from '../scripts/lib/browser.mjs';
import { chapters, pilot } from '../src/data/handbook.ts';

const read = path => readFileSync('dist' + path, 'utf8');
const markdown = slug => read(`/handbook/${slug}.md`);

test('the agent directory links to the pinned handbook and its complete text', () => {
  const index = read('/llms.txt');
  const full = read('/llms-full.txt');
  expect(index).toContain(pilot.version);
  expect(index).toContain(pilot.commit);
  const links = [...index.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map(match => match[1]);
  expect(links).toContain(origin + '/llms-full.txt');
  for (const { origin: host, pathname } of links.map(link => new URL(link))) {
    if (host === origin) expect(existsSync('dist' + pathname), pathname).toBe(true);
  }
  for (const { slug, title } of [...chapters, { slug: 'cli' }, { slug: 'glossary' }]) {
    expect(links).toContain(`${origin}/handbook/${slug}.md`);
    const doc = markdown(slug);
    if (title) expect(doc.split('\n', 1)[0], slug).toContain(title);
    expect(doc, slug).toContain(pilot.commit);
    expect(full.includes(doc), slug).toBe(true);
  }
  for (const [slug, excerpt] of [['cli', 'pnpm pkg get version'], ['glossary', 'The computer running the Pilot server process']]) {
    expect(markdown(slug)).toContain(excerpt);
    expect(full).toContain(excerpt);
  }
});

test('the CLI reference matches the pinned Pilot manifest', () => {
  const manifest = '.source/pilot/package.json';
  test.skip(!existsSync(manifest), 'Run pnpm source:sync for the Pilot snapshot');
  const { engines, packageManager, scripts, bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  const cli = markdown('cli');
  expect(bin).toBeUndefined();
  expect(cli).toContain(engines.node);
  expect(cli).toContain(packageManager.split('@')[1]);
  for (const name of ['dev', 'build', 'start', 'check', 'test', 'test:e2e', 'spike', 'brand', 'addon', 'service', 'sign-in']) {
    expect(scripts[name], name).toBeTruthy();
    expect(cli).toContain('pnpm ' + name);
  }
});

test('every fenced example keeps its language, line breaks and indentation', () => {
  for (const { slug } of chapters) {
    const source = readFileSync(`src/content/chapters/${slug}.mdx`, 'utf8');
    const doc = markdown(slug);
    for (const [, language, code] of source.matchAll(/^```(\w+)[^\n]*\n([\s\S]*?)\n^```/gm)) {
      expect(doc.includes('```' + language + '\n' + code + '\n```'), slug).toBe(true);
    }
  }
});

test('Markdown keeps usable examples, diagrams, deep dives, sources and API tables', () => {
  const intro = markdown('meet-pilot');
  expect(intro).toContain('The receipt includes a snapshot of the conversation');
  expect(intro).toMatch(/Deep dive\b.*What the install line does/);
  expect(intro).toContain('It refuses a folder that it didn’t make');
  expect(intro).toContain(`${pilot.repo}/blob/${pilot.commit}/packages/server/src/host.ts`);
  expect(intro).toContain(origin + '/handbook/agent-and-models');
  const shots = [...markdown('mcp-tools').matchAll(/!\[.+?\]\(([^)]+)\)/g)];
  const pictures = readFileSync('src/content/chapters/mcp-tools.mdx', 'utf8').match(/<McpScreenshot\b/g) ?? [];
  expect(shots).toHaveLength(pictures.length);
  for (const [, src] of shots) {
    expect(new URL(src).origin).toBe(origin);
    expect(existsSync('dist' + new URL(src).pathname)).toBe(true);
  }
  const api = markdown('http-api');
  expect(api).toMatch(/^\|.*POST \/conversations\/:id\/messages.*requestId.*202.*\|/m);
  expect(api).toMatch(/\| Route and contract \|\n\| --- \|\n\| `GET \/access`/);
  const cli = markdown('cli');
  expect(cli).toMatch(/pnpm build[\s\S]*pnpm start/);
  expect(cli).not.toMatch(/^\s*(?:\$ )?pilot\s+\S/m);

  const prose = read('/llms-full.txt').replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  const leaked = prose.match(/<\/?(?:Lede|Term|Source|DeepDive|Figure|Walkthrough|astro-island)\b|^export const |\]\(\/handbook\//m);
  expect(leaked?.[0]).toBeUndefined();
});

test('the website advertises the agent directory and the matching Markdown editions', () => {
  for (const path of ['/index.html', '/handbook/index.html']) {
    expect(read(path), path).toMatch(/href="[^"]*\/llms\.txt"/);
  }
  for (const slug of [...chapters.map(chapter => chapter.slug), 'glossary']) {
    const html = read(`/handbook/${slug}/index.html`);
    const links = html.match(/<link\b[^>]*>/g) ?? [];
    const path = `/handbook/${slug}.md`;
    expect(links.some(tag => tag.includes('rel="alternate"') && tag.includes('type="text/markdown"')
      && (tag.includes(`href="${path}"`) || tag.includes(`href="${origin}${path}"`))), slug).toBe(true);
  }
});
