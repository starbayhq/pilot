import { graphemeSlice, isCitationUrl, publicWebSearchTool, visibleArguments } from '@starbayhq/pilot-core/contracts';

function singleLine(value: string) {
  return visibleArguments(value).arguments.replace(/\s+/gu, ' ').trim();
}

function excerpt(value: string) {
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
  return server ? tool.replace(new RegExp('^' + server.replace(/-\d+$/, '') + '_(?=.)', 'i'), '') + ' on ' + server : name;
}

export function toolPurpose(name: string, args?: string) {
  if (!args) return '';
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
      case 'write': return field('path') && excerpt('Write ' + field('path'));
      case 'ls':
      case 'workspace_list': return excerpt('List ' + (field('path') || '.'));
      case 'find':
      case 'grep': return field('pattern') && excerpt('Find ' + field('pattern'));
      default: return name.startsWith('mcp__') ? excerpt(field('query')) : '';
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
