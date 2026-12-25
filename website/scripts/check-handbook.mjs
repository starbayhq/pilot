#!/usr/bin/env node
// Check the chapters before they are published: links, quotes, structure, length and wording.
//
//   pnpm check:handbook                 every chapter
//   pnpm check:handbook routines        one or more chapters
//   pnpm check:handbook --quotes        only the quoted code, as every build does
//
// An error fails the check. A warning is something to look at.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseFrontmatter } from 'astro/markdown';
import { MetaOptions } from 'astro-expressive-code';
import { chapters, chapterBySlug, pagePath, parts, paths, pilot } from '../src/data/handbook.ts';
import { piPackages, verifyCitation } from '../src/lib/verify.ts';
import { maskMdxData, prose, wordCount } from '../src/lib/words.ts';
import { checkExcerpt } from './lib/excerpts.mjs';

const { values: { quotes }, positionals } = parseArgs({ allowPositionals: true, options: { quotes: { type: 'boolean' } } });
const folder = 'src/content/chapters';
const styleGuide = 'src/content/examples/style-guide.mdx';
const selected = new Set(positionals.map(name => basename(name, '.mdx')));
let errors = 0;
const error = (where, message) => { errors++; console.error(`${where}: error: ${message}`); };
const warn = (where, message) => console.error(`${where}: warning: ${message}`);

// A snapshot from a different revision can silently validate stale examples.
if (existsSync('.source')) {
  const value = file => existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (value('.source/COMMIT') !== pilot.commit) error('.source', 'Pilot commit does not match the handbook. Run pnpm source:sync.');
  for (const [folder, version] of [['pilot', pilot.version], ...Object.values(piPackages).map(name => [`pi/${name}`, pilot.pi.version])]) {
    const manifest = `.source/${folder}/package.json`;
    if (JSON.parse(value(manifest) || '{}').version !== version) error(manifest, `Expected ${version}. Check the pin and run pnpm source:sync.`);
  }
}

/* Read every file first, because a chapter may use a term that another one defines. */
const documents = [...readdirSync(folder).filter(file => file.endsWith('.mdx')).sort().map(file => join(folder, file)), styleGuide].map(path => {
  const raw = readFileSync(path, 'utf8');
  const { frontmatter, content } = parseFrontmatter(raw, { fileId: resolve(path) });
  return { path, slug: basename(path, '.mdx'), content, startLine: raw.slice(0, raw.length - content.length).split('\n').length, terms: frontmatter.terms ?? [] };
});
const definedBy = new Map();
const pages = new Set(['/', '/fonts/', '/handbook/', '/handbook/glossary/', ...chapters.map(chapter => pagePath(chapter.slug))]);
const sections = new Set(parts.map(part => part.id));

/* The outline in src/data/handbook.ts */
if (!quotes && !selected.size) {
  for (const chapter of chapters) {
    if (!existsSync(join(folder, `${chapter.slug}.mdx`))) error('src/data/handbook.ts', `${chapter.slug} has no file in ${folder}.`);
    for (const source of chapter.sources) {
      const file = source.startsWith('node_modules/') ? source.replace(/^node_modules\/@earendil-works\//, '.source/pi/') : join('.source/pilot', source);
      if (existsSync('.source') && !existsSync(file)) error('src/data/handbook.ts', `${chapter.slug}: ${source} is not in the snapshot.`);
    }
  }
  for (const path of paths) for (const slug of path.chapters) if (!chapterBySlug(slug)) error('src/data/handbook.ts', `The path “${path.title}” names ${slug}, which doesn’t exist.`);
}
for (const { path, slug, terms } of documents) for (const { id } of terms) {
  if (definedBy.has(id)) error(path, `The term “${id}” is already defined in ${definedBy.get(id)}.`);
  definedBy.set(id, slug);
}

/* Words Starbay doesn't use. The list and the reasons are in AUTHORING.md. */
const words = [
  'powerful', 'seamless(?:ly)?', 'effortless(?:ly)?', 'blazing(?:ly)? fast', 'next-generation', 'revolutionary', 'magical(?:ly)?', 'delightful',
  'orchestrates?', 'empowers?', 'streamlines?', 'leverages?', 'reimagined?', 'cutting-edge', 'state-of-the-art', 'game-chang\\w+', 'supercharges?',
  'copilot', 'chatbot', 'AI-powered', 'delve', 'dive in', 'robust', 'comprehensive', 'crucial(?:ly)?', 'simply', 'obviously', 'of course',
  'under the hood', 'in other words', 'it’s worth noting', 'at its core', 'mission control', 'first-class', 'battle-tested', 'rock-solid', 'elegant(?:ly)?'
];
const avoid = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${words.join('|')})(?![\p{L}\p{N}])`, 'giu');

const blank = text => text.replace(/[^\n]/g, ' ');
const attributes = text => Object.fromEntries([...text.matchAll(/([\w-]+)\s*=\s*(?:\{\s*)?(?:"([^"]*)"|'([^']*)')/g)].map(match => [match[1], match[2] ?? match[3]]));

for (const { path, slug, content, startLine } of documents) {
  if (selected.size && !selected.has(slug)) continue;
  const lines = content.split(/\r?\n/);

  /* Quoted code */
  const outside = [...lines];
  let fence;
  for (const [index, line] of lines.entries()) {
    if (fence) {
      outside[index] = blank(line);
      if (line.trim().length >= fence.marker.length && [...line.trim()].every(char => char === fence.marker[0])) {
        const where = `${path}:${startLine + fence.index}`;
        try {
          checkExcerpt(new MetaOptions(fence.meta), lines.slice(fence.index + 1, index).join('\n'), where);
        } catch (problem) { error(where, problem.message.replace(`${where}: `, '')); }
        fence = undefined;
      }
      continue;
    }
    const opening = /^[ \t]*(`{3,}|~{3,})\s*\S*[ \t]*(.*)$/.exec(line);
    if (opening) {
      fence = { marker: opening[1], meta: opening[2], index };
      outside[index] = blank(line);
    }
  }
  if (fence) error(`${path}:${startLine + fence.index}`, 'This code block is never closed.');
  if (quotes) continue;

  // Hide comments and inline code, and keep every character in its place for the line numbers.
  const markdown = outside.join('\n').replace(/\{\/\*[\s\S]*?\*\/\}|<!--[\s\S]*?-->/g, blank);
  const visible = markdown.replace(/(`+)[^\n]*?\1/g, blank);
  const at = index => `${path}:${startLine + visible.slice(0, index).split('\n').length - 1}`;

  /* Citations, terms and links */
  for (const match of visible.matchAll(/<Source\b((?:"[^"]*"|'[^']*'|[^"'<>])*)>/g)) {
    const { file, repo, ...rest } = attributes(match[1]);
    if (!file || Object.keys(rest).some(key => key !== 'label') || (repo && repo !== 'pi')) {
      error(at(match.index), '<Source> takes a file, an optional label and repo="pi" for Pi.');
    } else {
      try { verifyCitation({ file, repo }, at(match.index)); } catch (problem) { error(at(match.index), problem.message.replace(`${at(match.index)}: `, '')); }
    }
  }
  for (const match of visible.matchAll(/<Term\b((?:"[^"]*"|'[^']*'|[^"'<>])*)>/g)) {
    const { id } = attributes(match[1]);
    if (!definedBy.has(id)) error(at(match.index), `No chapter defines the term “${id}”.`);
  }
  for (const match of markdown.matchAll(/\]\(\s*<?(\/(?!\/)[^\s>)]+)|\bhref\s*=\s*(?:\{\s*)?["'](\/(?!\/)[^"'\s]+)/gm)) {
    const [page, hash] = (match[1] ?? match[2]).split('#');
    if (!pages.has(page)) error(at(match.index), `There is no page ${page}. Addresses start with / and end with /.`);
    if (page === '/handbook/' && hash && !sections.has(hash)) error(at(match.index), `The front page has no section #${hash}.`);
  }
  if (path === styleGuide) continue;

  /* Structure and length */
  if (!chapterBySlug(slug)) error(path, 'No chapter in src/data/handbook.ts has this name.');
  const reference = chapterBySlug(slug)?.part === 'reference';
  const text = maskMdxData(markdown);
  let last = -1;
  for (const tag of reference ? ['Lede', 'Recap'] : ['Lede', 'Learn', 'Recap', 'Quiz']) {
    const index = text.search(new RegExp(`<${tag}(?=[\\s/>])`));
    if (index < 0) error(path, `<${tag}> is missing.`);
    else if (index < last) error(at(index), `<${tag}> is out of order.`);
    else last = index;
  }
  for (const heading of text.matchAll(/^ {0,3}#\s+.+/gm)) error(at(heading.index), 'The page has its title already. Start with ##.');
  let deep = 0;
  const tour = wordCount(text.replace(/<DeepDive\b[^>]*>([\s\S]*?)<\/DeepDive>/g, (_, inside) => { deep += wordCount(inside); return ''; }));
  console.log(`${path}: ${tour} words, ${deep} more in deep dives`);
  if (!reference && (tour < 700 || tour > 1700)) warn(path, 'The main text should have 700 to 1,700 words.');
  if (deep > 1300) warn(path, 'The deep dives should have at most 1,300 words.');

  /* Wording. Figure data counts too, because people read it. */
  const copy = prose(text);
  for (const match of visible.matchAll(avoid)) warn(at(match.index), `Avoid “${match[0]}”.`);
  for (const match of visible.matchAll(/—|(?<=\s)–(?=\s)/g)) error(at(match.index), 'Use a comma, a colon or two sentences instead of a dash.');
  for (const match of copy.matchAll(/(?<=\p{L})'(?=\p{L})|(?<=\s)"(?=\p{L})/gu)) warn(at(match.index), 'Use curly quotes in text.');
}
if (existsSync('.source') && !statSync('.source/pilot', { throwIfNoEntry: false })) error('.source', 'Run pnpm source:sync.');
if (!existsSync('.source')) warn('.source', 'There is no snapshot of Pilot, so quotes and citations were not checked. Run pnpm source:sync.');
console.log(errors ? `${errors} ${errors === 1 ? 'error' : 'errors'}` : 'No errors');
if (errors) process.exitCode = 1;
