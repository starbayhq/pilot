// Generate text from the same pages the reader sees. Each interactive figure already
// has a static reading view with every step, tab, table column and example.
import { readFile, writeFile } from 'node:fs/promises';
import type { AstroIntegration } from 'astro';
import { createDocument } from '@mixmark-io/domino';
import TurndownService from 'turndown';
import { chapters, handbook, pagePath, parts, pilot, type Chapter } from '../src/data/handbook.ts';
import { chapterSource } from '../src/lib/reading.ts';
import { cliMarkdown } from '../src/lib/cli.ts';

const revision = `Pilot ${pilot.version} · [Commit \`${pilot.commit}\`](${pilot.repo}/commit/${pilot.commit})`;
const markdown = (slug: string) => `/handbook/${slug}.md`;

function directory(base: URL) {
  const entry = (slug: string, name: string, summary: string) => `- [${name}](${new URL(markdown(slug), base)}): ${summary}`;
  return [
    '# Starbay Pilot',
    '> Pilot is an open-source AI agent you run on your computer or server. The handbook covers the web workspace, server, HTTP API and extensions.',
    revision,
    'Run project commands with pnpm from the Pilot checkout. Pilot has no general-purpose `pilot` executable. For automation, see the HTTP API in Reference.',
    '## Command line and documentation',
    [
      entry('cli', 'CLI and project commands', 'Install the pinned revision, start and check the server, run tests and manage UI extensions.'),
      entry('glossary', 'Glossary', 'Definitions and links to the chapters that introduce them.'),
      `- [Full handbook](${new URL('/llms-full.txt', base)}): All chapters, commands and definitions in one large file.`
    ].join('\n'),
    ...parts.flatMap(part => [
      '## ' + part.title,
      chapters.filter(c => c.part === part.id).map(c => entry(c.slug, c.title, c.summary)).join('\n')
    ])
  ].join('\n\n') + '\n';
}

function chapterText(doc: Document, chapter: Chapter, base: URL) {
  const prose = doc.querySelector<HTMLElement>('article .prose');
  if (!prose) throw new Error(`Missing article text for ${chapter.slug}`);
  const page = new URL(pagePath(chapter.slug), base);
  const md = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
  for (const node of prose.querySelectorAll('script, style, link, picture.for-dark, .interactive, .definition, .mark, .copy, .sr-only, [aria-hidden="true"]')) node.remove();
  for (const label of prose.querySelectorAll('summary .label')) label.textContent += ' · ';
  for (const node of prose.querySelectorAll('[data-tone]')) node.replaceWith(node.getAttribute('aria-label') + ' · ');
  for (const img of prose.querySelectorAll('img[src]')) img.setAttribute('src', new URL(img.getAttribute('src')!, page).href);
  for (const a of prose.querySelectorAll('a[href]')) {
    const url = new URL(a.getAttribute('href')!, page);
    // Keep section links on the HTML page where the anchor ID is defined.
    if (url.origin === base.origin && !url.hash) url.pathname = url.pathname.replace(/^\/handbook\/([\w-]+)\/$/, '/handbook/$1.md');
    a.setAttribute('href', url.href);
  }

  // Expressive Code draws one div per line, including blank lines.
  for (const pre of Array.from(prose.querySelectorAll('pre'))) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const lines = [...code.querySelectorAll('.ec-line .code')];
    if (lines.length) code.textContent = lines.map(line => line.textContent === '\n' ? '' : line.textContent).join('\n');
    code.className = 'language-' + (pre.getAttribute('data-language') || code.getAttribute('data-language') || 'text');
  }

  // Share repeated citations within a chapter. Prefix labels so they also work
  // when the whole book is read as a single Markdown document.
  const refs = new Map<string, string>();
  md.addRule('source', {
    filter: node => node.matches('a.source'),
    replacement(label, node) {
      const href = node.getAttribute('href')!;
      if (!refs.has(href)) refs.set(href, `${chapter.slug}-${refs.size + 1}`);
      return `[${label}][${refs.get(href)}]`;
    }
  });
  md.addRule('lesson', {
    filter: node => node.matches('.lesson > .label'),
    replacement: text => `\n\n## ${text}\n\n`
  });
  md.addRule('title', {
    filter: node => node.matches('header, summary, .callout .label, .callout .heading'),
    replacement: text => `\n\n**${text}**\n\n`
  });
  md.addRule('caption', { filter: 'figcaption', replacement: text => `\n\n${text}\n\n` });
  md.addRule('kbd', { filter: 'kbd', replacement: text => '`' + text + '`' });
  md.addRule('inlinePre', {
    filter: node => node.matches('table pre'),
    replacement: (_, node) => ' `' + node.textContent.trim().replaceAll('\n', '\\n') + '`'
  });
  // Keep the header and every row together, including grouped comparisons.
  md.addRule('sections', { filter: ['thead', 'tbody'], replacement: text => text });
  md.addRule('cell', {
    filter: ['th', 'td'],
    replacement: text => ' ' + text.trim().replace(/\s*\n\s*/g, ' · ').replaceAll('|', '\\|') + ' |'
  });
  md.addRule('row', {
    filter: 'tr',
    replacement(text, row) {
      const columns = row.closest('table')!.querySelector('thead tr')!.children.length;
      const line = '|' + text.trimEnd() + ' |'.repeat(columns - row.children.length);
      return line + (row.parentElement?.tagName === 'THEAD' ? '\n|' + ' --- |'.repeat(columns) : '') + '\n';
    }
  });
  const body = md.turndown(prose).replace(/^ +$/gm, '');
  const sources = chapter.sources.map(path => `- [${path}](${chapterSource(path)})`);
  const definitions = [...refs].map(([href, id]) => `[${id}]: ${href}`);
  return [
    '# ' + chapter.title, chapter.summary, `${revision} · [HTML chapter](${page}) · [All chapters](${new URL('/llms.txt', base)})`,
    body, '## In the source', sources.join('\n'), definitions.join('\n')
  ].join('\n\n').trimEnd() + '\n';
}

function glossaryText(doc: Document, base: URL) {
  const definitions = [...doc.querySelectorAll('main dl > div')].map(term => {
    const link = term.querySelector('dd a')!;
    const url = new URL(link.getAttribute('href')!.replace(/\/$/, '.md'), base);
    link.remove();
    return `## ${term.querySelector('dt')!.textContent}\n\n${term.querySelector('dd')!.textContent.trim()} [${link.textContent}](${url})`;
  });
  if (!definitions.length) throw new Error('Missing glossary entries');
  return ['# Glossary', revision, ...definitions].join('\n\n') + '\n';
}

async function exportDocs(dir: URL, base: URL) {
  const load = async (slug: string) => createDocument(await readFile(new URL(`handbook/${slug}/index.html`, dir), 'utf8'));
  const save = (path: string, text: string) => writeFile(new URL(path.slice(1), dir), text);
  const cli = cliMarkdown(base);
  const glossary = glossaryText(await load('glossary'), base);
  const full = [`# ${handbook.title}\n\n${handbook.description}\n\n${revision}\n`, cli];
  for (const chapter of chapters) {
    const text = chapterText(await load(chapter.slug), chapter, base);
    await save(markdown(chapter.slug), text);
    full.push(text);
  }
  await save(markdown('glossary'), glossary);
  await save(markdown('cli'), cli);
  await save('/llms.txt', directory(base));
  await save('/llms-full.txt', [...full, glossary].join('\n---\n\n'));
}

export default function agentDocs(): AstroIntegration {
  let base: URL, out: URL;
  return {
    name: 'pilot-agent-docs',
    hooks: {
      'astro:config:done': ({ config }) => {
        if (!config.site) throw new Error('Set Astro’s site URL to build absolute handbook links');
        base = new URL(config.site);
        out = config.outDir;
      },
      'astro:server:setup': ({ server }) => {
        // As with Pagefind, serve the last build in development.
        server.middlewares.use(async (request, response, next) => {
          const path = request.url?.split('?')[0] ?? '';
          if (!/^\/(llms(-full)?\.txt|handbook\/[a-z0-9-]+\.md)$/.test(path)) return next();
          const text = await readFile(new URL(path.slice(1), out), 'utf8').catch(() => null);
          if (!text) return next();
          const local = server.resolvedUrls?.local[0];
          response.setHeader('Content-Type', path.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8');
          response.end(local ? text.replaceAll(base.origin, new URL(local).origin) : text);
        });
      },
      'astro:build:done': async ({ dir, logger }) => {
        await exportDocs(dir, base);
        logger.info(`Generated CLI reference, ${chapters.length} chapters, glossary and llms.txt files`);
      }
    }
  };
}
