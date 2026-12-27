import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parse, type TomlError } from 'smol-toml';

export type ConfigFile = { path: string; parsed: unknown };

// Only an explicit selection activates a configured path, including an Eclipse pin.
// This runs before schema validation. Leave malformed selections to loadConfig.
export function selectsHostModule({ modules, enabled, add }: Record<string, unknown> = {}) {
  const selected = enabled ?? add;
  if (!modules || !Array.isArray(selected)) return false;
  const names = new Set(Object.keys(modules).map(name => name.trim()));
  return selected.some(name => typeof name === 'string' && names.has(name.trim()));
}

export async function readConfigFile(filename = process.env.PILOT_CONFIG): Promise<ConfigFile> {
  const path = resolve(filename ?? 'config.toml');
  let source = '';
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (filename !== undefined) throw new Error(`Pilot could not find ${path}. Check the path in PILOT_CONFIG.`);
  }
  try {
    return { path, parsed: parse(source) };
  } catch (error) {
    // The parser's message quotes the file, which can hold secrets.
    const { line, column } = error as TomlError;
    throw new Error(`Invalid TOML in ${path}, line ${line}, column ${column}.`);
  }
}
