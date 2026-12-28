import { visibleArguments } from '@starbayhq/pilot-core/contracts';

/** One entry of the usual `mcpServers` form. */
export type McpEntry = { enabled?: false; timeout?: number; protocol?: string } & (
  { command: string; args: string[]; env?: Record<string, string>; cwd?: string } | { url: string; headers?: Record<string, string> }
);
/** A value that the owner fills in or checks: every header and env value, and an argument that holds a placeholder. */
export interface McpField {
  list: 'env' | 'headers' | 'args'; key: string | number; label: string; value: string;
  /** The text around a placeholder. `more`: another placeholder of the same value comes before this one. */
  prefix: string; suffix: string; more?: boolean;
  /** The README's example, such as `<your key>`. The owner has to replace it. */
  hint?: string;
}
export interface McpDraft { name: string; entry: McpEntry; fields: McpField[] }

const placeholder = /<[^<>]+>|\$\{input:[^}]+\}|\b(?:your|my)[-_ ][\w-]+(?: [\w-]+)*|(?:\bx{3,}\b|\.{3}|…)[\w-]*/gi;
const noise = new Set(['mcp', 'server', 'modelcontextprotocol', 'www', 'api']);
const runners = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'pnpm', 'yarn', 'bun', 'uv', 'dlx', 'x', 'run', 'exec', 'tool', 'docker', 'podman', 'node', 'deno', 'python', 'python3']);

const slug = (text = '') => text.toLowerCase().split(/[^a-z0-9]+/).filter(part => part && !noise.has(part)).join('-');
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown) => record(value) && Object.keys(value).length
  ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item ?? '')])) : undefined;

/** Split as a shell does: quotes group, a backslash keeps the next character, and one at a line's end joins the lines. */
function words(text: string) {
  const out: string[] = [];
  let word: string | undefined, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    // READMEs write placeholders such as <your key> without quotes.
    const hole = !quote && c === '<' && /^<[^<>\n]+>/.exec(text.slice(i));
    if (hole) {
      word = (word ?? '') + hole[0];
      i += hole[0].length - 1;
    } else if (c === '\\' && next && (quote ? quote === '"' && (next === '"' || next === '\\') : true)) {
      if (next !== '\n') word = (word ?? '') + next;
      i++;
    } else if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (/\s/.test(c)) { if (word !== undefined) out.push(word); word = undefined; }
    else word = (word ?? '') + c;
  }
  if (quote) return;
  if (word !== undefined) out.push(word);
  return out;
}

function program(parts: string[], env?: Record<string, string>): McpEntry | undefined {
  const given: Record<string, string> = {};
  let first = 0;
  for (; /^[A-Za-z_]\w*=/.test(parts[first] ?? ''); first++) {
    const at = parts[first].indexOf('=');
    given[parts[first].slice(0, at)] = parts[first].slice(at + 1);
  }
  const [command, ...args] = parts.slice(first);
  if (/(^|[\\/])(claude|codex)(\.exe)?$/i.test(command) && args.some((word, i) => word === 'mcp' && args[i + 1]?.startsWith('add'))) return;
  env = strings({ ...given, ...env });
  return command ? { command, args, ...(env && { env }) } : undefined;
}

/** A web address with its host as the browser opens it, so that no look-alike letter passes for another site. */
function address(text: unknown) {
  if (typeof text !== 'string' || !/^https?:\/\/\S+$/i.test(text) || !URL.canParse(text)) return;
  return text.replace(/^(https?:\/\/(?:[^/?#\\]*@)?)[^/?#\\$]+(?=[/?#\\]|$)/i, (_, start) => start + new URL(text).host);
}

function entryOf(value: unknown): McpEntry | undefined {
  if (!record(value)) return;
  const url = address(value.url ?? value.serverUrl ?? value.httpUrl);
  if (url) {
    const headers = strings(value.headers);
    return { url, ...(headers && { headers }) };
  }
  if (typeof value.command !== 'string') return;
  const args = Array.isArray(value.args) ? value.args.map(String) : [];
  // Some READMEs put the whole command line in `command`.
  return program(args.length ? [value.command, ...args] : words(value.command) ?? [], strings(value.env));
}

function suggest(entry: McpEntry) {
  if ('url' in entry) {
    const { hostname } = new URL(entry.url);
    return slug(/[a-z]/i.test(hostname) ? hostname.split('.').at(-2) : '') || slug(hostname);
  }
  const path = ([entry.command, ...entry.args].find(word => !word.startsWith('-') && !runners.has(word)) ?? entry.command)
    .replace(/(?!^)@[^/]*$/, '').split(/[\\/]/).filter(Boolean);
  return slug(path.at(-1)?.replace(/\.\w+$/, '')) || slug(path.at(-2));
}

function draft(entry: McpEntry, name = '', settings?: unknown): McpDraft {
  // The owner sets approval and access in offline chats separately, never through pasted JSON.
  if (record(settings)) {
    if (settings.enabled === false) entry.enabled = false;
    if (typeof settings.timeout === 'number') entry.timeout = settings.timeout;
    if (settings.protocol === '2026-07-28') entry.protocol = settings.protocol;
    if ('command' in entry && typeof settings.cwd === 'string') entry.cwd = settings.cwd;
  }
  const fields: McpField[] = [];
  const add = (list: McpField['list'], key: string | number, label: string, text: string, always = true) => {
    const hits = [...text.matchAll(placeholder)];
    if (!hits[0] && always) fields.push({ list, key, label, value: text, prefix: '', suffix: '' });
    // "Bearer <token>" and "user:<password>@host" keep the text around the secret, so that nothing starts that the page did not show.
    let end = 0;
    hits.forEach(({ 0: hint, index }, i) => {
      const prefix = text.slice(end, index);
      end = index + hint.length;
      fields.push({ list, key, label, hint, value: '', prefix, suffix: hits[i + 1] ? '' : text.slice(end), more: i > 0 });
    });
  };
  if ('url' in entry) for (const [key, value] of Object.entries(entry.headers ?? {})) add('headers', key, key, value);
  else {
    for (const [key, value] of Object.entries(entry.env ?? {})) add('env', key, key, value);
    entry.args.forEach((arg, index) => {
      const flag = arg.startsWith('-') ? arg.split('=')[0] : entry.args[index - 1];
      add('args', index, flag?.startsWith('-') ? flag : 'Value ' + (index + 1), arg, false);
    });
  }
  return { name: name.replace(/[^A-Za-z0-9_-]+/g, '-') || suggest(entry) || 'server', entry, fields };
}

/** The parts of a `claude mcp add` or `codex mcp add` line. An option that the owner would not see in the review is refused. */
function addLine(parts: string[]) {
  const short: Record<string, string> = { '-t': '--transport', '-e': '--env', '-H': '--header', '-s': '--scope' };
  const pair = /^[A-Za-z_]\w*=/, env: string[] = [], headers: Record<string, string> = {};
  let name = '', url = '';
  while (parts.length && parts[0] !== '--') {
    const part = parts.shift()!;
    if (!part.startsWith('-')) {
      if (!name) name = part;
      else if (address(part)) url = part;
      else { parts.unshift('--', part); break; } // Many READMEs leave out the dashes before the command.
      continue;
    }
    const flag = short[part] ?? part, value = parts.shift() ?? '', header = /^([^:\s]+):\s*(.+)$/.exec(value);
    if (flag === '--url') url = value;
    else if (flag === '--header' && header) headers[header[1]] = header[2];
    else if (flag === '--bearer-token-env-var' && /^\w+$/.test(value)) headers.Authorization = 'Bearer ${' + value + '}';
    else if (flag === '--env' && pair.test(value)) {
      env.push(value);
      while (pair.test(parts[0])) env.push(parts.shift()!);
    } else if (flag !== '--scope' && (flag !== '--transport' || value === 'sse')) return;
  }
  const entry = url ? !parts.length && !env.length && entryOf({ url, headers })
    : !Object.keys(headers).length && program([...env, ...parts.slice(1)]);
  return entry && draft(entry, name);
}

/**
 * Read what a server's README gives: a web address, a command, or JSON in any of the usual forms
 * (`mcpServers`, VS Code's `servers`, one named entry, one bare entry). Answers with the reason if it cannot.
 */
export function readMcpInput(input: string): McpDraft[] | string {
  const text = input.trim().replace(/^\$\s+/, '');
  if (/^https?:\/\/\S*$/i.test(text)) {
    const url = address(text);
    return url ? [draft({ url })] : 'This web address is not complete.';
  }
  if (!/^[{"]/.test(text)) {
    const parts = words(text);
    if (parts && /^(claude|codex) mcp add(-json)?$/.test(parts.slice(0, 3).join(' '))) {
      if (parts[2] === 'add-json' && parts.length === 5) return readMcpInput(`{${JSON.stringify(parts[3])}:${parts[4]}}`);
      const added = parts[2] === 'add' && addLine(parts.slice(3));
      return added ? [added] : 'Pilot can’t read this line. Paste the server’s web address, the command after -- or its JSON.';
    }
    const entry = parts && program(parts);
    return entry ? [draft(entry)] : parts ? 'Paste a web address, a command or JSON.' : 'A quote in this command is not closed.';
  }
  let json: unknown;
  try { json = JSON.parse(text.startsWith('{') ? text : '{' + text.replace(/,\s*$/, '') + '}'); }
  catch { return 'This JSON is not complete. Copy it again with all its brackets and quotes.'; }
  if (!record(json)) return 'Paste a web address, a command or JSON.';
  const one = entryOf(json);
  if (one) return [draft(one, '', json)];
  const servers = [json.mcpServers, json.servers, record(json.mcp) && json.mcp.servers, json].find(record)!;
  const drafts = Object.entries(servers).flatMap(([name, value]) => {
    const entry = entryOf(value);
    return entry ? [draft(entry, name, value)] : [];
  });
  return drafts.length ? drafts : 'Pilot found no server in this JSON. Each one needs a "command" or a "url".';
}

/** A forum's own address from what the owner typed or copied: with https, and without the path of a topic or a list. */
export function forumAddress(input: string) {
  const text = input.trim();
  const address = /^https?:\/\//i.test(text) ? text : 'https://' + text;
  if (!text || !URL.canParse(address)) return;
  const { origin, hostname, pathname } = new URL(address);
  if (!hostname.includes('.') && hostname !== 'localhost') return;
  return origin + pathname.replace(/\/(?:(?:t|c|u|g|tag|tags|latest|top|new|unread|categories|search|about|login)(?:\/.*)?)?$/, '');
}

/**
 * What Pilot will start or connect to, with its settings. A part with spaces, quotes or hidden characters is written out
 * in quotes, so that none passes for another. A secret that the owner fills in keeps its placeholder.
 */
export function commandLine({ entry, fields }: McpDraft) {
  const word = (text: string) => /^[^\s"'\\]+$/.test(text) ? text : JSON.stringify(text);
  const parts = 'url' in entry ? [entry.url] : [
    ...Object.entries(entry.env ?? {}).map(([key, text]) => word(key) + '=' + word(fields.find(field => field.key === key && !field.hint)?.value ?? text)),
    ...[entry.command, ...entry.args].map(word)
  ];
  return visibleArguments(parts.join(' ')).arguments;
}

/** The entry to send, with the fields filled in. */
export function finishMcpEntry({ entry, fields }: McpDraft): McpEntry {
  const result: McpEntry = structuredClone(entry);
  const lists = result as { [list in McpField['list']]?: Record<string | number, string> };
  for (const { list, key, value, prefix, suffix, more } of fields) {
    // The owner may paste "Bearer abc" or "sk-abc" whole.
    const filled = (/\w/.test(prefix) && value.startsWith(prefix) ? '' : prefix) + value + suffix;
    lists[list]![key] = more ? lists[list]![key] + filled : filled;
  }
  return result;
}
