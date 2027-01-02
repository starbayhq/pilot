import type { ProjectFileList } from '@starbayhq/pilot-core/contracts';
import { api, controlTimeout } from './api';

/** The file name that somebody is typing after an @, which starts a word. Quotes allow spaces. */
export function mentionAt(text: string, caret: number) {
  const [match, quoted, plain] = /(?<=^|[\s(])@(?:"([^"\n]*)|([^\s"@]*))$/u.exec(text.slice(0, caret)) ?? [];
  return match === undefined ? undefined : { start: caret - match.length, query: quoted ?? plain };
}
export const mention = (path: string) => /[\s"()]/u.test(path) ? `@"${path}" ` : `@${path} `;

function score(path: string, query: string) {
  const name = path.slice(path.lastIndexOf('/') + 1), at = name.indexOf(query);
  if (at >= 0) return name === query ? 5 : at === 0 ? 4 : 3;
  if (path.includes(query)) return 2;
  let end = -1;
  for (const letter of query) if ((end = name.indexOf(letter, end + 1)) < 0) return 0;
  return 1;
}
/** The best matches first. Of two equal ones, the file closer to the root leads. Scattered letters count only if nothing else fits. */
export function rankFiles(files: readonly string[], query: string, limit = 12) {
  const needle = query.toLowerCase().replace(/^\.\//, '');
  const found = files.map(path => ({ path, score: score(path.toLowerCase(), needle), depth: path.split('/').length })).filter(item => item.score);
  const close = found.filter(item => item.score > 1);
  return (close.length ? close : found).sort((a, b) => b.score - a.score || a.depth - b.depth || a.path.length - b.path.length)
    .slice(0, limit).map(item => item.path);
}

/** Finds files of a project. One list serves all letters, unless the project has more files than fit in it. */
export function fileFinder(location: string, project?: string) {
  const load = (q: string, signal?: AbortSignal) => api<ProjectFileList>('settings/workspace/files?'
    + new URLSearchParams({ location, ...(project && { project }), ...(q && { q }) }), 'GET', undefined, controlTimeout(signal));
  let list: Promise<ProjectFileList> | undefined, loaded = 0;
  return async (query: string, signal: AbortSignal) => {
    if (!list || Date.now() - loaded > 20_000) {
      loaded = Date.now();
      const next = list = load('');
      next.catch(() => { if (list === next) list = undefined; });
    }
    const { files, truncated } = await list;
    if (!truncated || !query) return rankFiles(files, query);
    await new Promise(done => setTimeout(done, 150));
    signal.throwIfAborted();
    return rankFiles((await load(query, signal)).files, query);
  };
}
