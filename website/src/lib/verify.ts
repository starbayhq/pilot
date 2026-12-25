/**
 * Build-time checks that keep the handbook honest.
 *
 * Every citation and every quoted excerpt is compared with the read-only snapshot in
 * .source/: Pilot at the commit in src/data/handbook.ts, and the documentation of the Pi
 * packages it uses. A mismatch fails the build and names the place. While you write, with
 * `pnpm dev`, it only prints a warning.
 *
 * Runs on the server only: in .astro components, integrations and scripts.
 * Without .source/, for example in a fresh clone, these checks are skipped.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { pilot } from '../data/handbook.ts';

export interface Citation {
  /** Path in the repository, such as packages/core/src/index.ts. */
  file: string;
  /** Leave it out for Pilot. */
  repo?: 'pi';
}

const root = resolve(process.cwd(), '.source');
/** Where each Pi package lives in the Pi repository, and in the snapshot. */
export const piPackages: Record<string, string> = {
  'packages/durable/': 'pi-durable',
  'packages/ai/': 'pi-ai',
  'packages/schema/': 'pi-schema',
  'packages/codemode/': 'pi-codemode',
  'packages/mcp/': 'pi-mcp',
  'packages/chord/': 'chord'
};

const sourceAvailable = existsSync(resolve(root, 'pilot'));

function check(run: () => void) {
  if (!sourceAvailable) return;
  if (process.env.NODE_ENV !== 'development') return run();
  try { run(); } catch (error) { console.warn((error as Error).message); }
}

/** The cited file in the snapshot, or an error that names the place. */
function citedFile({ file, repo }: Citation, where: string) {
  if (file.startsWith('/') || file.split('/').includes('..')) {
    throw new Error(`${where}: cite a path inside the repository, not ${file}`);
  }
  let path = resolve(root, 'pilot', file);
  if (repo === 'pi') {
    const folder = Object.keys(piPackages).find(key => file.startsWith(key));
    if (!folder) throw new Error(`${where}: a Pi citation starts with one of ${Object.keys(piPackages).join(', ')} (got ${file})`);
    const rest = file.slice(folder.length);
    // The snapshot also has built type declarations. They are not in the Pi repository, so a link to one would be dead.
    if (!/^(?:README\.md|CHANGELOG\.md|docs\/.+)$/.test(rest)) {
      throw new Error(`${where}: cite a Pi package by its README.md, CHANGELOG.md or docs/ (got ${file})`);
    }
    path = resolve(root, 'pi', piPackages[folder], rest);
  }
  if (!path.startsWith(root + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${where}: ${repo ?? 'pilot'}:${file} is not a file in the snapshot`);
  }
  return path;
}

/** The cited file exists. */
export const verifyCitation = (citation: Citation, where: string) => check(() => citedFile(citation, where));

const squeeze = (text: string) => text.replace(/\s+/g, '');
/** A line that stands for omitted code: "// …", "# …", "<!-- … -->", also with three dots. */
const elision = /^\s*(?:\/\/|#|\/\*|<!--|--|;)?\s*(?:…|\.\.\.)\s*(?:\*\/|-->)?\s*$/;

/**
 * The excerpt appears in the cited file. Whitespace is ignored, so an excerpt may be
 * wrapped and indented differently. Lines that hold only an ellipsis split it into pieces,
 * and each piece must appear in the file, in order.
 */
export const verifyExcerpt = (excerpt: Citation & { text: string }, where: string) => check(() => {
  const cited = squeeze(readFileSync(citedFile(excerpt, where), 'utf8'));
  const pieces = [''];
  for (const line of excerpt.text.split('\n')) {
    if (elision.test(line)) pieces.push('');
    else pieces[pieces.length - 1] += squeeze(line);
  }
  let from = 0;
  for (const piece of pieces.filter(Boolean)) {
    const at = cited.indexOf(piece, from);
    if (at < 0) {
      throw new Error(`${where}: this excerpt does not appear in ${excerpt.file}.\n`
        + `Quote the source exactly (only whitespace may differ). First piece that did not match:\n${piece.slice(0, 200)}`);
    }
    from = at + piece.length;
  }
});

/** The address of a cited file on GitHub. */
export function sourceUrl({ file, repo }: Citation) {
  return repo === 'pi' ? `${pilot.pi.repo}/blob/${pilot.pi.commit}/${file}` : `${pilot.repo}/blob/${pilot.commit}/${file}`;
}
