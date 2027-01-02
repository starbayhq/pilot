import { visibleArguments } from '@starbayhq/pilot-core/contracts';

/** Complete files in a list, and nothing else that would go unseen. */
const isFiles = (value: unknown): value is { path: string; text: string }[] => Array.isArray(value) && value.length > 0
  && value.every(file => typeof file?.path === 'string' && typeof file.text === 'string' && Object.keys(file).length === 2);

/** A request as its owner reads it: commands, files and longer text with real line breaks, other values as JSON.
 * Every argument stays visible, and the command comes first. */
export function readArguments(text: string) {
  function field(name: string, value: unknown, code = name === 'command') {
    const block = typeof value === 'string' && (code || value.includes('\n'));
    const shown = visibleArguments(block ? value as string : JSON.stringify(value, null, 2));
    return { name: /^[\w./-]+$/.test(name) ? name : visibleArguments(JSON.stringify(name)).arguments, block, ...code && { code },
      text: shown.arguments, hidden: shown.hiddenCharacters };
  }
  try {
    const args = JSON.parse(text);
    return Object.entries('command' in args ? { command: '', ...args } : args).flatMap(([name, value]) =>
      name === 'files' && isFiles(value) ? value.map(file => field(file.path, file.text, true)) : field(name, value));
  } catch { return []; /* The card shows the original text. */ }
}

/** What the heading of a request to save an add-on says. The card shows its files as for any other tool. */
export function requestedAddon(text: string) {
  try {
    const { name, description, base, files } = JSON.parse(text);
    if (typeof name !== 'string' || typeof description !== 'string' || !isFiles(files)) return;
    return { name: visibleArguments(name).arguments, description: visibleArguments(description).arguments, change: base !== undefined,
      // Files that a change leaves alone can hold code too.
      code: base !== undefined || files.some(({ path }) => path === 'server.mjs' || path === 'web.js'),
      skills: files.some(({ path }) => path.startsWith('skills/')) };
  } catch { /* Text that is not JSON has no heading of its own. */ }
}

/** Only describe complete, bounded requests. The tool result is the authority on what ran. */
export function requestedEdit(text: string) {
  if (text.length > 64 * 1024) return;
  try {
    const args = JSON.parse(text);
    if (typeof args?.path !== 'string' || !args.path || Object.keys(args).length !== 2 ||
        !Array.isArray(args.edits) || !args.edits.length || args.edits.length > 20) return;
    for (const edit of args.edits) {
      if (typeof edit?.oldText !== 'string' || typeof edit.newText !== 'string' || Object.keys(edit).length !== 2) return;
    }
    const edits: { oldText: string; newText: string }[] = args.edits;
    return { path: visibleArguments(JSON.stringify(args.path)).arguments, edits };
  } catch { /* Text that is not JSON has no preview. */ }
}

/** Emphasize one changed span without guessing the file's contents or matching separate hunks. */
export function replacement(oldText: string, newText: string) {
  // Quote both sides when spacing alone changes or characters would disappear.
  const escaped = [oldText, newText].some(value => /^\s+$|\p{Cs}/u.test(value) || visibleArguments(value).hiddenCharacters) ||
    (oldText !== newText && oldText.replace(/\s/g, '') === newText.replace(/\s/g, ''));
  const a = escaped ? visibleArguments(JSON.stringify(oldText)).arguments : oldText;
  const b = escaped ? visibleArguments(JSON.stringify(newText)).arguments : newText;
  return { escaped, ...changedSpan(a, b) };
}

export function changedSpan(a: string, b: string) {
  const limit = Math.min(a.length, b.length);
  let start = 0, end = 0;
  while (start < limit && a[start] === b[start]) start++;
  while (start + end < limit && a.at(-end - 1) === b.at(-end - 1)) end++;
  // Expand the two boundaries to whole graphemes without splitting the entire edit.
  if (/[^\x00-\x7f]/.test(a + b)) {
    const segmenter = new Intl.Segmenter();
    const [left, right] = [a, b].map(text => {
      const parts = segmenter.segment(text);
      start = parts.containing(start)?.index ?? start;
      const last = parts.containing(text.length - end - 1);
      return last ? text.length - last.index - last.segment.length : end;
    });
    // Identical code units can belong to different flags on the two sides.
    end = left === right ? left : 0;
  }
  return { prefix: a.slice(0, start), suffix: a.slice(a.length - end),
    find: a.slice(start, a.length - end), insert: b.slice(start, b.length - end) };
}
