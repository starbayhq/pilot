import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { validateMcpServerConfig, type McpHttpServerConfig, type McpStdioServerConfig } from '@earendil-works/pi-mcp';

export type McpServer = Pick<McpHttpServerConfig, 'timeout' | 'protocol'> & {
  name: string;
  exposure?: 'direct';
  discourse?: 'read' | 'write' | 'admin';
  privateMessages?: boolean;
  approval?: 'never';
  offline?: true;
  redactions?: string[];
  credentials?: string[];
  /** See isKey. An answer that repeats one is refused. */
  keys?: string[];
  problem?: string;
} & (Pick<McpHttpServerConfig, 'url' | 'headers'> | Pick<McpStdioServerConfig, 'command' | 'args' | 'env' | 'cwd'>);

const common = ['type', 'timeout', 'protocol', 'enabled', 'description', 'exposure', 'approval', 'offline'];
const http = new Set([...common, 'url', 'headers', 'discourse', 'privateMessages']);
const stdio = new Set([...common, 'command', 'args', 'env', 'cwd']);
const reservedHeaders = new Set([
  'host', 'connection', 'transfer-encoding', 'content-length', 'content-type', 'accept',
  'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name'
]);

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const sensitive = /key|token|secret|password|passwd|authorization|credential|cookie|bearer|signature|auth|private|\b(?:pat|pass|pwd|dsn)\b/i;
const opaque = /[\w-]{28,}|^(?:sk-|gh[pousr]_|glpat-|eyJ|xox[baprs]-)/;
const mask = '•••';

/** Whether no answer needs this value. A sign-in link names the client ID, and an error the file or address of a setting. */
const isKey = (name: string, value: string) => sensitive.test(name) && opaque.test(value)
  && !/client[-_]?id$/i.test(name) && !/^(?:https?:\/\/[^?@]+$|[~.]{0,2}\/.*[-_.])/i.test(value);

export function redact(server: McpServer, text: string, identifier = false) {
  for (const secret of server.redactions ?? []) text = text.replaceAll(secret, mask);
  for (const secret of server.credentials ?? []) text = text.replaceAll(secret, mask);
  if (identifier) return text;
  // A server can send megabytes of this, so each part is read once.
  return text.replace(/(https?:\/\/)(\S+)/gi, (_, scheme: string, rest: string) => scheme + rest.replace(/^[^/@]*@/, '').replace(/[?#].+/, '?•••'))
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 •••')
    .replace(/((?:key|token|secret|password|passwd|authorization|cookie|signature)\b["']?\s*[:=]\s*).*/gi, '$1•••')
    .replace(/[\w-]{32,}/g, mask);
}

export function parseMcpServer(name: string, entry: unknown): McpServer {
  if (!/^[\w-]+$/.test(name)) throw new Error('Use letters, digits, underscores or hyphens for the MCP server name.');
  const invalid = (reason: string) => new Error(`Invalid MCP configuration for mcp.${name}: ${reason}`);
  if (!record(entry)) throw invalid('The server entry must be an object.');
  if (entry.exposure !== undefined && entry.exposure !== 'direct' || 'toolExposure' in entry) {
    throw invalid('Omit exposure for automatic tool loading or set it to "direct" on the server entry.');
  }
  if (entry.approval !== undefined && entry.approval !== 'never') {
    throw invalid('Omit approval to ask before tools that are not declared read-only, or set it to "never".');
  }
  if (entry.offline !== undefined && typeof entry.offline !== 'boolean') throw invalid('Set offline to true to keep the server in chats without web access, or omit it.');
  const fields = 'command' in entry ? stdio : http;
  if (Object.keys(entry).some(key => !fields.has(key))) throw invalid('The server entry contains an unsupported field.');
  const secrets = new Set<string>();
  const expand = (value: string) => value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => {
    const secret = process.env[variable];
    if (!secret) throw Object.assign(invalid(`Set ${variable} in the host environment.`), { variable });
    secrets.add(secret);
    return secret;
  });
  const validated = validateMcpServerConfig(name, typeof entry.url === 'string' ? { ...entry, url: expand(entry.url) } : entry);
  if (validated.kind === 'invalid') throw invalid(validated.error);
  const { timeout, protocol } = validated.config;
  if (timeout !== undefined && timeout > 2_147_483.647) throw invalid('timeout exceeds the supported range in seconds.');
  const options = { name, timeout, protocol, exposure: entry.exposure, approval: entry.approval, offline: entry.offline ? true : undefined } as const;
  const values: [string, string][] = [], keys: string[] = [];
  // Also inside a value: --api-key=…, ?apiKey=…, Authorization: Bearer … and {"api_key": "…"}
  const findKeys = (text: string) => {
    const pairs = text.matchAll(/(?<![\w-])([\w-]+)["']?(?:=|:(?!\/\/)\s*)(?=["']?(?:(?:Bearer|Basic|Token|Api-?Key)\s+)?([^\s&?"']+))/gi);
    for (const [, name, value] of pairs) if (isKey(name, value)) keys.push(value);
  };
  const resolved = new Headers();
  for (const [key, value] of Object.entries((validated.kind === 'http' ? validated.config.headers : validated.config.env) ?? {})) {
    const expanded = expand(value);
    const secret = expanded.replace(/^(?:Bearer|Basic|Token|Api-?Key)\s+/i, '');
    if (isKey(key, secret)) keys.push(secret);
    findKeys(expanded);
    if (validated.kind === 'http') {
      if (value.trimStart().startsWith('!')) throw invalid('Command-valued headers (!command) are unsupported. Use a static value or an environment variable.');
      try {
        const lower = key.toLowerCase();
        if (reservedHeaders.has(lower) || lower.startsWith('mcp-param-') || resolved.has(key)) throw new Error();
        resolved.set(key, expanded);
      } catch {
        throw invalid('Headers must use valid, distinct names and values. HTTP and MCP protocol headers are managed by Pilot.');
      }
      secrets.add(secret);
    } else if (!key || /[=\0]/.test(key) || expanded.includes('\0')) throw invalid('Invalid environment variable.');
    secrets.add(expanded);
    values.push([key, expanded]);
  }
  let server: McpServer;
  if (validated.kind === 'http') {
    const { url } = validated.config;
    const endpoint = new URL(url);
    if (endpoint.username || endpoint.password || url.includes('#') || url.includes('${')) {
      throw invalid('Use a URL without embedded credentials, fragments or unresolved variables.');
    }
    findKeys(url);
    for (const value of endpoint.searchParams.values()) secrets.add(value);
    for (const part of endpoint.pathname.split('/')) if (opaque.test(part)) secrets.add(part);
    server = { ...options, url, headers: values.length ? Object.fromEntries(values) : undefined };
    if (entry.discourse !== undefined) {
      if (!url.endsWith('/mcp') || endpoint.search || resolved.has('authorization') ||
        entry.discourse !== 'read' && entry.discourse !== 'write' && entry.discourse !== 'admin') {
        throw invalid('Use a Discourse /mcp address and choose read, write or admin.');
      }
      server.discourse = entry.discourse;
    }
    if (entry.privateMessages !== undefined) {
      if (!server.discourse || typeof entry.privateMessages !== 'boolean') throw invalid('Use privateMessages only with discourse and set it to true or false.');
      server.privateMessages = entry.privateMessages;
    }
  } else {
    const { command, cwd } = validated.config;
    if (!command.trim() || command.includes('\0') || cwd?.includes('\0')) throw invalid('Supply a program name and a valid working directory.');
    const args = validated.config.args?.map(expand) ?? [];
    for (const [i, arg] of args.entries()) {
      if (arg.includes('\0')) throw invalid('Invalid program argument.');
      findKeys(arg);
      if (/^-[^=]+$/.test(args[i - 1] ?? '') && isKey(args[i - 1], arg)) keys.push(arg);
      if (opaque.test(arg) || /:\/\/[^/]*@/.test(arg) || /[?&]\w+=/.test(arg)
        || /^(?:-e|-c|--eval|-H|--header)$/.test(args[i - 1] ?? '') || (sensitive.test(args[i - 1] ?? '') && !args[i - 1].includes('='))) secrets.add(arg);
      if (sensitive.test(arg) && arg.includes('=')) secrets.add(arg.slice(arg.indexOf('=') + 1));
    }
    server = { ...options, command, args, cwd, env: Object.fromEntries(values) };
  }
  secrets.delete('');
  if (keys.length) server.keys = keys;
  if (secrets.size) server.redactions = [...secrets].sort((a, b) => b.length - a.length);
  return server;
}

/** A variable that is gone must not keep Pilot from starting. The server fails with its name instead. */
export function parseSavedServer(name: string, entry: Record<string, unknown>): McpServer {
  try { return parseMcpServer(name, entry); }
  catch (error) {
    const { variable } = error as { variable?: string };
    if (!variable) throw error;
    const problem = `Set ${variable} in Pilot’s environment, then restart Pilot`;
    return typeof entry.url === 'string' ? { name, url: entry.url, problem } : { name, command: String(entry.command), problem };
  }
}

export async function loadMcpConfig(path: string, names: readonly string[]): Promise<McpServer[]> {
  if (names.some(name => !/^[\w-]+$/.test(name))) throw new Error('Invalid MCP extension name. Use mcp.<server> in extensions.add or extensions.enabled with letters, digits, underscores or hyphens.');
  let source: string;
  try { source = await readFile(path, 'utf8'); }
  catch { throw new Error(`Could not read ${path}, the file set in mcp.config.`); }
  let json: unknown;
  try { json = JSON.parse(source); }
  catch { throw new Error(`${path}, the file set in mcp.config, must contain valid JSON.`); }
  if (!record(json) || !record(json.mcpServers)) throw new Error('mcp.config must contain an mcpServers object.');
  const entries = json.mcpServers;
  return names.flatMap(name => {
    if (!Object.hasOwn(entries, name)) throw new Error(`Invalid MCP configuration for mcp.${name}: Add the server to mcpServers.`);
    const entry = entries[name];
    if (record(entry) && entry.enabled === false) return [];
    if ('exposure' in json || 'toolExposure' in json) throw new Error(`Invalid MCP configuration for mcp.${name}: Set exposure on the server entry.`);
    return [parseMcpServer(name, entry)];
  });
}
