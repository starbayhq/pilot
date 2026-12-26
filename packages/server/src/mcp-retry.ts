import { setTimeout as delay } from 'node:timers/promises';
import type { Extension } from '@earendil-works/pi-durable';
import type { MissingServer } from './mcp.ts';

const maxRetryMs = 300_000;

/** Give chats the tools of a server that was down at start as soon as it answers, without a restart. */
export async function awaitMcpServers(missing: readonly MissingServer[], install: (extension: Extension) => void, signal: AbortSignal,
  firstRetryMs = 5_000) {
  await Promise.all(missing.map(async ({ name, find }) => {
    try {
      let found: Extension[] | undefined;
      for (let wait = firstRetryMs; !found; wait = Math.min(wait * 2, maxRetryMs)) {
        await delay(wait, undefined, { signal, ref: false });
        found = await find(signal);
      }
      signal.throwIfAborted();
      found.forEach(install);
    } catch (error) {
      if (!signal.aborted) console.warn(error instanceof Error ? error.message : `MCP ${name}: the tools could not be installed.`);
    }
  }));
}
