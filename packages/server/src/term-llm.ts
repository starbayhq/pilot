import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { record } from '@starbayhq/pilot-core/contracts';

/** Where term-llm keeps its settings, for the account that runs Pilot. */
export const termLlmFolder = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'term-llm');

function strings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map(item => strings(item, change));
  return record(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strings(item, change)])) : value;
}
// Only term-llm can look these up. The form asks the owner for a value in angle brackets.
const ask = (text: string) => /^\s*(?:(?:op|srv|file):\/\/|\$\()/.test(text) ? '<' + text.replace(/[<>]/g, '') + '>' : text;
// Pilot fills in ${NAME}, but knows no ${NAME:-default}.
const useDefault = (text: string) => text.replace(/\$\{\w+:-([^}]*)\}/g, '$1');

/** The MCP servers of term-llm without those in `taken`, as JSON for the form in Settings. It can hold secrets, and so can an error about it. */
export async function termLlmServers(taken: readonly string[]) {
  let json: unknown;
  try {
    await using handle = await open(join(termLlmFolder(), 'mcp.json'), constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (info.isFile() && info.size <= 1024 * 1024) json = JSON.parse(await handle.readFile('utf8'));
  } catch { return; }
  const servers = Object.entries(record(json) && record(json.servers) ? json.servers : {}).flatMap(([name, entry]) => {
    // The form names a server like this.
    if (!record(entry) || taken.includes(name.replace(/[^\w-]+/g, '-'))) return [];
    const { env, headers, ...rest } = entry;
    return [[name, { ...strings(rest, useDefault) as object, env: strings(env, ask), headers: strings(headers, ask) }]];
  });
  if (servers.length) return JSON.stringify({ servers: Object.fromEntries(servers) }, null, 2);
}
