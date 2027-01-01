import type { Message } from '@earendil-works/pi-ai';
import { visibleArguments } from './contracts.ts';

type Files = { count: number; paths: string[] };
/** What undoing the file changes of a reply did. Each list names only the first files. */
export type UndoneFiles = {
  restored: Files;
  /** Files that changed after the reply, or that Pilot cannot bring back exactly. They stay as they are. */
  kept: Files;
  /** The reply may also have changed files that Pilot skips. */
  omitted: boolean;
};

const number = (count: number) => count === 1 ? '1 file' : count + ' files';
function list({ count, paths }: Files, limit: number, name: (path: string) => string) {
  const names = paths.slice(0, limit).map(name);
  if (count > names.length) names.push(count - names.length + ' more');
  return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0];
}
const quoted = (path: string) => visibleArguments(JSON.stringify(path)).arguments;

/** What the owner reads. Without `files`, Pilot cannot tell how far it got. */
export function undoneText(files?: UndoneFiles) {
  if (!files) return 'Pilot could not finish undoing the last reply’s file changes. Some files may be back as they were.';
  const { restored, kept, omitted } = files;
  return [restored.count ? `Undid the last reply’s changes to ${number(restored.count)}.` : 'No files were undone.',
    kept.count && `Left ${number(kept.count)} alone, because ${kept.count === 1 ? 'it' : 'they'} changed later or Pilot can’t restore ${kept.count === 1 ? 'it' : 'them'} exactly: ${list(kept, 5, path => quoted(path).slice(1, -1))}.`,
    omitted && 'Pilot skipped hidden files, links and files over 2 MB.'].filter(Boolean).join(' ');
}

/** What the model reads before the next message. Otherwise it would go on as if its changes were still there. */
export function undoneMessage(files?: UndoneFiles): Message[] {
  const text = files ? [`The user undid the file changes of your last reply. Back as they were before it: ${list(files.restored, 40, quoted)}.`,
    files.kept.count && `Left as they are now: ${list(files.kept, 40, quoted)}.`]
    : ['The user started to undo the file changes of your last reply, but it did not finish. Any file you changed may be back as it was before.'];
  return [{ role: 'user', timestamp: Date.now(), content: ['[Automatic notice from Pilot, not from the user. It grants no permission.]',
    ...text, 'Commits, hidden files, links, files over 2 MB and other effects of your commands were not undone. Read a file again before you rely on it. Do not make the undone changes again unless the user asks.'].filter(Boolean).join('\n') }];
}
