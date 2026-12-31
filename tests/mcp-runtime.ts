import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';
import { type McpServer } from '../packages/server/src/mcp-config.ts';
import type { HostExtension } from '@starbayhq/pilot-core';
import { animations } from '../packages/server/test/image-fixtures.ts';

export const cleanup: (() => Promise<void>)[] = [];
export async function open(servers: McpServer[], installed?: HostExtension[]) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'pilot-tools-'));
  cleanup.push(dir.remove);
  const mcp = await loadMcpExtensions(dir.path, servers, installed);
  cleanup.push(mcp.close);
  return mcp;
}

export async function discover(servers: McpServer[], installed?: HostExtension[]) {
  const mcp = await open(servers, installed);
  await mcp.start();
  return mcp.extensions();
}

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllEnvs();
});

export const limit = (seconds: number) => new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } });

export const picture = { type: 'image', mimeType: animations[0][1], data: animations[0][2] };
