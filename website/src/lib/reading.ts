import { chapterNumber, pilot, type Chapter } from '../data/handbook.ts';
import { piPackages, sourceUrl } from './verify.ts';

/** The address of a file, a folder or an installed Pi package listed under "In the source". */
export function chapterSource(path: string) {
  const pi = /^node_modules\/@earendil-works\/([^/]+)\//.exec(path)?.[1];
  const folder = pi && Object.keys(piPackages).find(key => piPackages[key] === pi);
  if (folder) return sourceUrl({ repo: 'pi', file: folder + path.split('/').slice(3).join('/') });
  return path.endsWith('/') ? `${pilot.repo}/tree/${pilot.commit}/${path}` : sourceUrl({ file: path });
}

export function chapterLabel(chapter: Chapter) {
  const number = chapterNumber(chapter.slug);
  return number ? `Chapter ${number}` : 'Reference';
}
