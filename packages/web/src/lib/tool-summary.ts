import { graphemeSlice, isCitationUrl, publicWebSearchTool, visibleArguments } from '@starbayhq/pilot-core/contracts';
import { describeToolStatus } from './status-text';
import type { Activity, Row, Step } from './transcript.svelte';

function singleLine(value: string) {
  return visibleArguments(value).arguments.replace(/\s+/gu, ' ').trim();
}

export function excerpt(value: string) {
  const plain = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  // A single line can span the whole result. Read on only if the folded prefix fits.
  let line = singleLine(plain.slice(0, 256));
  if (line.length <= 140 && plain.length > 256) line = singleLine(plain);
  return line.length > 140 ? graphemeSlice(line, 0, 139) + '…' : line;
}

/** `mcp__discourse__discourse_search` is `search on discourse`. A narrow screen shows only the start, which all tools of a server share. */
export function toolLabel(name: string) {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  // Many servers repeat their own name in each tool. `discourse-2` is the second one of its kind.
  return excerpt(server ? tool.replace(new RegExp('^' + server.replace(/-\d+$/, '') + '_(?=.)', 'i'), '') + ' on ' + server : name);
}

// Only the whole result can name a step. A search hit, post or progress update cannot.
export function mcpTitle(call: Pick<Step, 'name' | 'status' | 'output'>) {
  if (!call.name.startsWith('mcp__') || !['completed', 'result'].includes(call.status)) return '';
  try {
    const title = JSON.parse(call.output)?.title;
    const text = typeof title === 'string' ? excerpt(title) : '';
    return text && JSON.stringify(text);
  } catch { return ''; }
}

export function toolPurpose(name: string, args?: string, title = '') {
  if (!args) return title;
  try {
    const values = JSON.parse(args);
    const field = (key: string): string => typeof values?.[key] === 'string' ? values[key].trim() : '';
    switch (name) {
      case 'bash':
      case 'bash_background':
      case 'powershell': return excerpt(field('description') || field('command'));
      case 'background_jobs': return field('id') ? excerpt((values.wait ? 'Wait for job ' : 'Check job ') + field('id')) : 'List background jobs';
      case 'stop_background_job': return excerpt('Stop job ' + field('id'));
      case publicWebSearchTool: return excerpt(field('query'));
      case 'read_url': {
        const url = field('url');
        return isCitationUrl(url) ? excerpt(url) : '';
      }
      case 'git_clone': return field('directory') && excerpt('Clone ' + field('directory'));
      case 'delegate': return excerpt(field('task'));
      case 'continue_delegate': return excerpt('Continue task ' + field('id') + ' · ' + field('task'));
      case 'wait_delegate': return excerpt('Wait for task ' + field('id'));
      case 'delegation_status': return excerpt('Check task ' + field('id'));
      case 'cancel_delegate': return excerpt('Stop task ' + field('id'));
      case 'read':
      case 'workspace_read': return field('path') && excerpt('Read ' + field('path'));
      case 'search_chats': return excerpt((values.archived ? 'Search archived chats for ' : 'Search other chats for ') + field('query'));
      case 'read_skill': return excerpt('Read skill ' + field('name'));
      case 'edit': return field('path') && excerpt('Edit ' + field('path'));
      case 'publish_file': return field('path') && excerpt('Publish ' + field('path'));
      case 'write': return field('path') && excerpt('Write ' + field('path'));
      case 'ls':
      case 'workspace_list': return excerpt('List ' + (field('path') || '.'));
      case 'find':
      case 'grep': return field('pattern') && excerpt('Find ' + field('pattern'));
      default:
        if (!name.startsWith('mcp__')) return '';
        const { topic_id: topic, start_post_number: start } = values;
        const paths = Array.isArray(values.paths) ? values.paths.join(', ') : '';
        const subject = excerpt(field('query') || field('path') || paths || field('title')) || title;
        if (!Number.isSafeInteger(topic) || topic < 1) return subject;
        return (Number.isSafeInteger(start) && start > 1 ? 'From post ' + start + ' · ' : '') + (subject || 'Topic ' + topic);
    }
  } catch { return ''; } // Text that is not JSON has no summary.
}

// A carriage return rewinds the cursor. Read updates from newest to oldest,
// keeping only the suffix left uncovered by later writes.
function progressLine(line: string) {
  let shown = '';
  let end = line.length;
  while (end > 0) {
    const start = line.lastIndexOf('\r', end - 1) + 1;
    shown += line.slice(start + shown.length, end);
    end = start - 1;
  }
  return shown;
}

export function toolText(body: string) {
  if (!body.includes('\r')) return body;
  if (!body.includes('\n')) return progressLine(body);
  const text = body.replace(/\r\n/g, '\n');
  return text.includes('\r') ? text.replace(/[^\n]+/g, progressLine) : text;
}

/** Pi appends its diagnostics, such as an exit code or a timeout, in a final harness block.
 * A command can print the same tags itself, but only before that block. */
export function splitDiagnostics(text: string): [output: string, notes: string[]] {
  const block = text.endsWith('\n</harness>') ? ('\n' + text).lastIndexOf('\n<harness>\n') : -1;
  return block < 0 ? [text, []] : [text.slice(0, block).trimEnd(), text.slice(block).split('\n').slice(1, -1)];
}

/** Show actual output when an exit code is the only diagnostic. */
export function toolOutcome(name: string, text: string, failed: boolean) {
  // JSON and the random code before each Logbook note are for the model. A note in brackets says what is missing,
  // and many servers report a failure only as {"error":"…"}.
  if (!failed && name.startsWith('mcp__') && /^\s*(?:\{(?!\s*"error"\s*:\s*["{])|\[[\s\[\]{"]|[A-Z2-7]{6} ===)/.test(text)) return '';
  if (!failed && name === publicWebSearchTool) return text === '{"results":[]}' ? 'No results' : '';
  if (!failed && (name === 'read_url' || name === 'publish_web_artifact')) return '';
  let notes: string[];
  [text, notes] = splitDiagnostics(text.trimEnd());
  const diagnostic = (notes.find(line => line.startsWith('[error] ')) ?? notes[0])?.replace(/^\[\w+\] /, '');
  if (failed && diagnostic && !/^Project command exited with code \d+\.$/.test(diagnostic)) return excerpt(diagnostic);

  // Find a position on the preview line. A newline after "error:" doesn't count as a space.
  let at = failed ? text.search(/(?:error|\bfatal):[^\S\n]/i) : -1;
  if (at < 0) {
    if (failed || name === 'bash' || name === 'powershell' || name === 'git_clone') {
      // Match backwards from the end to skip trailing whitespace and delimiters in one pass.
      const suffix = /(?<=([\s[\]{}(),;]*))$/.exec(text)![1];
      at = text.length - suffix.length - 1;
    } else at = text.search(/[^\s[\]{}(),;]/);
  }
  if (at < 0) at = text.search(/\S/);
  if (at < 0) return excerpt(diagnostic ?? '');
  const end = text.indexOf('\n', at);
  return excerpt(text.slice(text.lastIndexOf('\n', at) + 1, end < 0 ? undefined : end));
}

const command = (call: Step) => ['bash', 'bash_background', 'powershell'].includes(call.name);

const verbs: Partial<Record<string, string>> = { read: 'Read', workspace_read: 'Read', ls: 'List', workspace_list: 'List',
  edit: 'Edit', write: 'Write', find: 'Find', grep: 'Find' };
const searching = (name: string) => name === 'find' || name === 'grep';

/** What a step does to which file or folder. The end of a long path says which one it is, so `short` drops the rest. */
export function toolTarget(name: string, args = '', short = true) {
  const verb = verbs[name];
  if (!verb) return;
  try {
    const values = JSON.parse(args);
    const field = (key: string): string => typeof values?.[key] === 'string' ? values[key].trim() : '';
    const path = excerpt(short ? field('path').replace(/^\/(?:[^/]+\/)+(?=[^/]+\/[^/]+\/?$)/, '…/') : field('path'));
    const target = searching(name) ? excerpt(field('pattern')) : path || (verb === 'List' ? '.' : '');
    return target ? { verb, target, place: searching(name) && path !== '.' ? path : '' } : undefined;
  } catch { /* Text that is not JSON has no target. */ }
}

function purpose(call: Step) {
  const label = toolLabel(call.name), target = toolTarget(call.name, call.arguments);
  const detail = target ? target.verb + ' ' + target.target : call.name === 'publish_file' ? '' : toolPurpose(call.name, call.arguments, mcpTitle(call));
  if (call.name === 'delegate') return detail ? 'Task · ' + detail : 'Delegate task';
  if (call.name === publicWebSearchTool) return [call.status === 'running' ? 'Searching the web…' : 'Web search', detail].filter(Boolean).join(' · ');
  if (call.name === 'read_url' && detail) return (call.status === 'running' ? 'Reading ' : 'Web page · ') + detail;
  if (call.name.startsWith('mcp__')) return [label, detail, call.status === 'running' && 'running'].filter(Boolean).join(' · ');
  if (call.status === 'running') {
    if (['read', 'workspace_read', 'read_skill'].includes(call.name)) return detail ? detail.replace(/^Read /, 'Reading ') + '…' : 'Reading…';
    // The model words a command as an instruction, which does not follow on from “Running”.
    return (command(call) && detail ? 'Running: ' + detail : 'Running ' + (detail || label)) + '…';
  }
  if (call.status === 'completed' && call.name === 'edit' && detail) return detail.replace(/^Edit /, 'Edited ');
  if (command(call)) return detail ? 'Command: ' + detail : label;
  return detail || label;
}

export const pictureLabel = (count: number) => count === 1 ? '1 picture' : `${count} pictures`;

/** The icon of a tool whose purpose already says what it does. Other tools show their name. */
export function toolIcon(name: string) {
  switch (name) {
    case 'bash':
    case 'bash_background':
    case 'powershell':
    case 'background_jobs':
    case 'stop_background_job': return 'terminal';
    case 'read':
    case 'workspace_read':
    case 'read_skill':
    case 'publish_file': return 'page';
    case 'ls':
    case 'workspace_list': return 'folder';
    case 'grep':
    case 'find':
    case 'search_chats':
    case publicWebSearchTool: return 'search';
    case 'edit':
    case 'write': return 'pencil';
    case 'read_url': return 'external';
  }
}

/** Time under a second says nothing about where a reply spent its time. */
export function elapsed(ms = 0) {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60);
  if (seconds < 1) return '';
  if (minutes < 1) return seconds + 's';
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const finished = (status: string) => ['completed', 'done', 'result', 'failed'].includes(status);
// Repeating such a call could do its work twice, so it stands out from ordinary failures.
const uncertain = (call: Step) => call.status === 'outcome unknown'
  || (call.status === 'failed' && /outcome is unknown|may already have happened|may have partially run/i.test(call.output));

function settled(row: Activity) {
  if (row.role === 'search') return row.searches.every(s => s.status === 'completed' || s.status === 'failed');
  return row.calls.every(c => (c.status === 'completed' || c.status === 'failed') && !c.pictures && !uncertain(c));
}

/**
 * Finished steps in a row share the line of the first one. The others map to null. A focused line stays and takes in the
 * steps above it. An open one stays too, and only takes in those that follow, so that nothing moves under the reader.
 */
export function foldSteps(rows: Row[], focused?: string, open: ReadonlySet<string> = new Set()) {
  const lines = new Map<Activity, Activity[] | null>();
  let line: Activity[] = [], shown: Activity | undefined;
  for (const row of rows) {
    if ((row.role !== 'tools' && row.role !== 'search') || !settled(row)) { shown = undefined; continue; }
    const focus = row.id === focused;
    if (shown && !open.has(row.id) && !(focus && open.has(shown.id))) {
      line.push(row);
      lines.set(row, null);
      if (!focus) continue;
      lines.set(shown, null);
    } else line = [row];
    lines.set(shown = row, line);
  }
  return lines;
}

export const stepCount = (row: Activity) => row.role === 'search' ? row.searches.length : row.calls.length;

function searchLine({ id, searches }: Activity & { role: 'search' }) {
  const active = searches.find(s => s.status === 'running');
  const failed = searches.filter(s => s.status === 'failed').length, cut = searches.filter(s => s.status === 'interrupted').length;
  const hint = (s: typeof active) => s && excerpt(s.query || s.queries?.[0] || URL.parse(s.url ?? '')?.host || s.pattern || '');
  const pages = searches.filter(s => s.action === 'open_page' && s.status === 'completed').length;
  const label = active ? 'Searching the web…' : failed || cut ? 'Web search' : 'Searched the web';
  return { key: id, text: [label, active ? hint(active) : pages ? pages + (pages === 1 ? ' page' : ' pages') : hint(searches[0])].filter(Boolean).join(' · '),
    notes: [failed && failed + ' failed', cut && cut + ' interrupted'].filter(Boolean).join(' · '), problem: '',
    running: !!active, startedAt: active?.startedAt, durationMs: 0 };
}

function kind(name: string): [one: string, many: string] {
  if (['bash', 'bash_background', 'powershell'].includes(name)) return ['command', 'commands'];
  if (searching(name)) return ['search', 'searches'];
  switch (verbs[name] ?? name) {
    case 'Read': return ['file read', 'file reads'];
    case 'List': return ['folder listing', 'folder listings'];
    case 'Edit':
    case 'Write': return ['edit', 'edits'];
    case publicWebSearchTool: return ['web search', 'web searches'];
    case 'read_url': return ['web page', 'web pages'];
    default: return ['other', 'others'];
  }
}

/** Counts what many finished steps of different kinds did, most frequent first. */
function tally(rows: Activity[]) {
  const names = rows.flatMap(row => row.role === 'search'
    ? row.searches.map(search => search.action === 'open_page' ? 'read_url' : publicWebSearchTool) : row.calls.map(call => call.name));
  const kinds = [...Map.groupBy(names, name => kind(name)[1]).values()];
  if (names.length < 3 || kinds.length < 2) return '';
  const other = (group: string[]) => Number(kind(group[0])[0] === 'other');
  return kinds.sort((a, b) => other(a) - other(b) || b.length - a.length)
    .map(group => group.length + ' ' + kind(group[0])[group.length === 1 ? 0 : 1]).join(', ');
}

/** The counts, and the last step if it did more than look around. */
function manySteps(rows: Activity[], last: string) {
  const counts = tally(rows), row = rows.at(-1)!;
  const acted = row.role === 'tools' && ['command', 'edit'].includes(kind(row.calls.at(-1)!.name)[0]);
  return [counts, (!counts || acted) && last].filter(Boolean).join(' · ');
}

function toolLine({ calls }: Activity & { role: 'tools' }, latest: boolean) {
  const states = Map.groupBy(calls, call => describeToolStatus(call.status));
  const live = states.get('running')?.[0], failed = states.get('failed')?.[0], last = calls.at(-1)!;
  const current = live ?? states.get('waiting for approval')?.[0];
  const waiting: string[] = [], notes: string[] = [];
  for (const [state, { length }] of states) {
    if (state === 'failed' || state === 'not run' || state === 'interrupted') notes.push(length + ' ' + state);
    else if (state === 'result not loaded') waiting.push(length + (length === 1 ? ' result' : ' results') + ' not loaded');
    else if (!finished(state) && state !== 'running' && state !== 'outcome unknown') waiting.push(length + ' ' + state);
  }
  const unknown = calls.find(uncertain);
  let text = purpose(current ?? last);
  if (calls.length > 1 && !latest) {
    const done = calls.every(call => call.status === 'completed');
    const read = (call: Step) => call.name === 'read' || call.name === 'workspace_read';
    const reads = done && !read(last) ? calls.slice(0, -1) : calls;
    if (done && calls.every(c => c.name === 'delegate')) text = 'Requested ' + calls.length + ' tasks';
    else if (done && reads.length > 1 && reads.every(read)) {
      const files = new Set(reads.map(c => toolPurpose(c.name, c.arguments)));
      text = files.size === reads.length && !files.has('') ? 'Read ' + files.size + ' files' : reads.length + ' file reads';
      if (reads !== calls) text += ' · ' + purpose(last);
    } else {
      const over = calls.every(call => finished(call.status) && !uncertain(call));
      text = calls.length + ' steps · ' + (over && calls.length > 2 ? manySteps([{ role: 'tools', id: '', calls }], text)
        : (!current && calls.length === 2 ? purpose(calls[0]) + ' · ' : '') + text);
    }
  }
  const pictures = calls.reduce((count, call) => count + (call.pictures?.count ?? 0), 0);
  if (pictures) text += ' · ' + pictureLabel(pictures);
  return { key: (unknown ?? live ?? failed ?? states.get('result not loaded')?.[0] ?? current ?? last).key,
    text: [...waiting, text].join(' · '), notes: notes.join(' · '), problem: unknown ? 'Outcome unknown. Check before retrying.' : '',
    running: !!live, startedAt: live?.startedAt, durationMs: calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0) };
}

/** One line for the steps of one or more rows, oldest first. Its key names the step to look at first. */
export function activitySummary(rows: Activity[]) {
  const lines = rows.map(row => row.role === 'search' ? searchLine(row) : toolLine(row, rows.length > 1));
  const last = lines.at(-1)!;
  if (lines.length === 1) return last;
  const failed = rows.reduce((count, row) => count + (row.role === 'search' ? row.searches : row.calls).filter(step => step.status === 'failed').length, 0);
  return { ...last, key: lines.find(line => line.notes)?.key ?? last.key,
    text: rows.reduce((count, row) => count + stepCount(row), 0) + ' steps · ' + manySteps(rows, last.text),
    notes: failed ? failed + ' failed' : '', durationMs: lines.reduce((sum, line) => sum + line.durationMs, 0) };
}
