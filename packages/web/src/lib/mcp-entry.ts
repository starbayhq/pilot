import { record, visibleArguments, type McpServerView } from '@starbayhq/pilot-core/contracts';

/** One entry of the usual `mcpServers` form. */
type McpEntry = { enabled?: false; timeout?: number; protocol?: string } & (
  { command: string; args: string[]; env?: Record<string, string>; cwd?: string } | { url: string; headers?: Record<string, string> }
);
/** A value that the owner fills in or checks: every header and env value, and an argument that holds a placeholder. */
interface McpField {
  list: 'env' | 'headers' | 'args'; key: string | number; label: string; value: string;
  /** The text around a placeholder. `more`: another placeholder of the same value comes before this one. */
  prefix: string; suffix: string; more?: boolean;
  /** The README's example, such as `<your key>`. The owner has to replace it. */
  hint?: string;
}
export interface McpDraft { name: string; entry: McpEntry; fields: McpField[] }

const assignment = /^[A-Za-z_]\w*=/;
const placeholder = /<[^<>]+>|\$\{input:[^}]+\}|(?<!\$\{)\b(?:your|my)[-_ ][\w-]+(?: [\w-]+)*|(?:\bx{3,}\b|\.{3}|…)[\w-]*/gi;
const noise = new Set(['mcp', 'server', 'modelcontextprotocol', 'www', 'api']);
const runners = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'pnpm', 'yarn', 'bun', 'uv', 'dlx', 'x', 'run', 'exec', 'tool', 'docker', 'podman', 'node', 'deno', 'python', 'python3']);

/** Addresses from each service's own documentation, read on 2026-12-29. The owner sees the address before adding it. */
const services = new Map([
  ['airtable', 'https://mcp.airtable.com/mcp'], ['cloudflare', 'https://mcp.cloudflare.com/mcp'], ['linear', 'https://mcp.linear.app/mcp'],
  ['miro', 'https://mcp.miro.com/'], ['netlify', 'https://mcp.netlify.com/mcp'], ['notion', 'https://mcp.notion.com/mcp'],
  ['posthog', 'https://mcp.posthog.com/mcp'], ['sentry', 'https://mcp.sentry.dev/mcp'], ['stripe', 'https://mcp.stripe.com'],
  ['supabase', 'https://mcp.supabase.com/mcp']
]);

const slug = (text = '') => text.toLowerCase().split(/[^a-z0-9]+/).filter(part => part && !noise.has(part)).join('-');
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

function program(parts: string[], variables?: unknown): McpEntry | undefined {
  const given: Record<string, string> = {};
  let first = 0;
  for (; assignment.test(parts[first]); first++) {
    const at = parts[first].indexOf('=');
    given[parts[first].slice(0, at)] = parts[first].slice(at + 1);
  }
  const [command, ...args] = parts.slice(first);
  if (/(^|[\\/])(claude|codex)(\.exe)?$/i.test(command) && args.some((word, i) => word === 'mcp' && args[i + 1]?.startsWith('add'))) return;
  const env = strings({ ...given, ...record(variables) && variables });
  return command ? { command, args, ...(env && { env }) } : undefined;
}

/** A web address with its host as the browser opens it, so that no look-alike letter passes for another site. */
function address(text: unknown) {
  if (typeof text !== 'string' || !/^https?:\/\/\S+$/i.test(text)) return;
  const url = URL.parse(text);
  if (url) return text.replace(/^(https?:\/\/(?:[^/?#\\]*@)?)[^/?#\\$]+(?=[/?#\\]|$)/i, (_, start) => start + url.host);
}

function jsonDraft(value: unknown, name = '') {
  if (!record(value)) return;
  const url = address(value.url ?? value.serverUrl ?? value.httpUrl);
  let entry: McpEntry | undefined;
  if (url) {
    const headers = strings(value.headers);
    entry = { url, ...(headers && { headers }) };
  } else if (typeof value.command === 'string') {
    const args = Array.isArray(value.args) ? value.args.map(String) : [];
    // Some READMEs put the whole command line in `command`.
    entry = program(args.length ? [value.command, ...args] : words(value.command) ?? [], value.env);
  }
  if (!entry) return;
  // The owner sets approval and access in offline chats separately, never through pasted JSON.
  if (value.enabled === false) entry.enabled = false;
  if (typeof value.timeout === 'number') entry.timeout = value.timeout;
  if (value.protocol === '2026-07-28') entry.protocol = value.protocol;
  if ('command' in entry && typeof value.cwd === 'string') entry.cwd = value.cwd;
  return draft(entry, name);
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

function draft(entry: McpEntry, name = ''): McpDraft {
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
  const env: string[] = [], headers: Record<string, string> = {};
  let name = '', url = '';
  while (parts.length && parts[0] !== '--') {
    const part = parts.shift()!;
    if (!part.startsWith('-')) {
      if (!name) name = part;
      else if (!url && address(part)) url = part;
      else { parts.unshift('--', part); break; } // Many READMEs leave out the dashes before the command.
      continue;
    }
    const flag = short[part] ?? part, value = parts.shift() ?? '', header = /^([^:\s]+):\s*(.+)$/.exec(value);
    if (flag === '--url' && !url) url = value;
    else if (flag === '--header' && header) headers[header[1]] = header[2];
    else if (flag === '--bearer-token-env-var' && /^\w+$/.test(value)) headers.Authorization = 'Bearer ${' + value + '}';
    else if (flag === '--env' && assignment.test(value)) {
      env.push(value);
      while (assignment.test(parts[0])) env.push(parts.shift()!);
    } else if (flag !== '--scope' && (flag !== '--transport' || value === 'sse')) return;
  }
  if (url) return !parts.length && !env.length && jsonDraft({ url, headers }, name);
  const entry = !Object.keys(headers).length && program([...env, ...parts.slice(1)]);
  return entry && draft(entry, name);
}

/** A forum link is only a hint. An explicit URL can also be a working MCP endpoint. */
export function discourseHint(text: string) {
  const forum = /^(?:https?:\/\/)?(?:forums?|discourse|meta\.discourse)\.[\w.-]+(?::\d+)?(?:\/(\S*))?$/i.exec(text);
  const link = /^(?:[^/?#\\]+\/)*(?:p\/[1-9]\d*|t\/(?:[^/?#\\]+\/)?[1-9]\d*(?:\/[1-9]\d*)?)\/?(?:[?#].*)?$/;
  if (/^discourse$/i.test(text) || forum && (!forum[1] || link.test(forum[1]))) {
    return 'To connect a forum, choose Discourse under MCP servers. If it’s missing, turn it on in Settings → Extensions.';
  }
}

/**
 * Read a known service's name or what a server's README gives: a web address, a command, or JSON in any of the usual forms
 * (`mcpServers`, VS Code's `servers`, one named entry, one bare entry). Answers with the reason if it cannot.
 */
export function readMcpInput(input: string): McpDraft[] | string {
  const named = input.trim(), text = services.get(named.toLowerCase()) ?? named.replace(/^\$\s+/, '');
  if (/^https?:\/\/\S*$/i.test(text)) {
    const url = address(text);
    return url ? [draft({ url })] : 'This web address is not complete.';
  }
  if (/^logbook$/i.test(named)) return 'Turn on Logbook in Settings → Extensions, then choose Logbook under MCP servers. If it’s already listed, open its row.';
  const hint = discourseHint(named);
  if (hint) return hint;
  if (!/^[{"]/.test(text)) {
    const parts = words(text);
    if (!parts) return 'A quote in this command is not closed.';
    if (/^(claude|codex) mcp add(-json)?$/.test(parts.slice(0, 3).join(' '))) {
      if (parts[2] === 'add-json' && parts.length === 5) return readMcpInput(`{${JSON.stringify(parts[3])}:${parts[4]}}`);
      const added = parts[2] === 'add' && addLine(parts.slice(3));
      return added ? [added] : 'Pilot can’t read this line. Paste the server’s web address, the command after -- or its JSON.';
    }
    const entry = program(parts);
    return entry ? [draft(entry)] : 'Paste a web address, a command or JSON.';
  }
  let json: Record<string, unknown>;
  try { json = JSON.parse(text.startsWith('{') ? text : '{' + text.replace(/,\s*$/, '') + '}'); }
  catch { return 'This JSON is not complete. Copy it again with all its brackets and quotes.'; }
  const one = jsonDraft(json);
  if (one) return [one];
  const servers = [json.mcpServers, json.servers, record(json.mcp) && json.mcp.servers, json].find(record)!;
  const drafts = Object.entries(servers).flatMap(([name, value]) => jsonDraft(value, name) ?? []);
  return drafts.length ? drafts : 'Pilot found no server in this JSON. Each one needs a "command" or a "url".';
}

/** A forum that waits for its sign-in is listed with its address in place of a command. */
export const forumSignIn = (server: McpServerView) => server.kind === 'program' && /^https?:\/\//.test(server.target);

export function logbookAddress(input: string) {
  const text = input.trim();
  const explicit = text.includes('://');
  const url = URL.parse(explicit ? text : 'https://' + text);
  if (!explicit && (text.startsWith('/') || !url?.hostname.includes('.') && url?.hostname !== 'localhost')) return;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /\s|\\|\$\{/.test(text + url.origin)) return;
  return url.origin + '/mcp';
}

/** Accept a forum address or a link copied from the forum. */
export function forumAddress(input: string, saved?: string) {
  const text = input.trim();
  const url = URL.parse(/^https?:\/\//i.test(text) ? text : 'https://' + text);
  if (!url) return;
  const path = url.pathname.replace(/\/+$/, '');
  // A saved forum can itself live under /p/42, even if the owner pastes it with a trailing slash.
  const previous = saved && URL.parse(saved);
  if (previous && url.origin === previous.origin && path === previous.pathname.replace(/\/+$/, '')) return url.origin + path;
  if (!url.hostname.includes('.') && url.hostname !== 'localhost') return;
  return url.origin + path.replace(/\/(?:p\/[1-9]\d*|(?:t|c|u|g|tags?|latest|top|new|unread|categories|search|about|login)(?:\/.*)?)$/, '');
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
