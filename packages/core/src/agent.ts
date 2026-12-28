import { readFile } from 'node:fs/promises';
import type { AgentConfig } from './contracts.ts';

/** Load the single agent's editable Markdown instructions. */
export async function loadAgent(path: string): Promise<AgentConfig> {
  const source = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Pilot could not find ${path}. Start from the repository root or check agent.instructions in your configuration.`);
  });
  const instructions = source.trim();
  if (!instructions) throw new Error('Agent instructions must not be empty.');
  return { instructions };
}
