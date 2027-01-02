import type { Extension } from '@earendil-works/pi-durable';
import { arr, bool, compile, obj, opt, str, unknown } from '@earendil-works/pi-schema';
import type { HostExtension } from '@starbayhq/pilot-core';
import type { McpAddonFor } from './mcp.ts';
import type { Messenger } from './messengers.ts';

export function jsonToolResult(value: object) {
  return { output: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

// Keep the largest number of characters or whole records that fit Pi's text
// limit after JSON escaping. Most results need just one serialization.
export function boundedJsonToolResult(length: number, build: (count: number) => object) {
  const maxResultBytes = 50 * 1024;
  const limit = Math.min(length, maxResultBytes);
  const render = (end: number) => jsonToolResult(build(end));
  const fits = (result: ReturnType<typeof render>) => Buffer.byteLength(result.output[0].text) <= maxResultBytes;
  const full = render(limit);
  if (fits(full)) return full;
  let low = 0, high = limit;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(render(mid))) low = mid;
    else high = mid;
  }
  return render(low);
}

const tool = obj({
  name: str({ minLength: 1 }),
  description: str({ minLength: 1 }),
  parameters: unknown(),
  execute: unknown(),
  // Without a scope the tool would run unasked.
  approval: opt(obj({ scope: str({ minLength: 1 }), review: opt(unknown()) }, { open: true }))
}, { open: true });
/** Who asks. `session` ends when they sign out. `confirm()` refuses the request unless they have just used their passkey, where Pilot has them. */
export type Caller = { session: AbortSignal; confirm(): void };
export type ExtensionFetch = (request: Request, path: string, caller?: Caller) => Response | Promise<Response>;
export type HostModule = Extension & { fetch?: ExtensionFetch; mcp?: McpAddonFor; messenger?: Messenger; offline?: boolean; providers?: object[] };
const extension = compile(obj({
  name: str(),
  namespace: opt(obj({ name: str({ minLength: 1 }), description: str(), instructions: opt(str()) })),
  sections: opt(arr(obj({ key: str({ minLength: 1 }), tag: opt(bool()), render: unknown() }), { minItems: 1 })),
  tools: opt(arr(tool, { minItems: 1 })),
  hooks: opt(arr(unknown(), { minItems: 1 })),
  // What it does with the tools of an MCP server.
  mcp: opt(unknown()),
  // How Pilot reaches its owner.
  messenger: opt(obj({ name: str({ minLength: 1 }), alert: unknown(), reply: opt(unknown()), listen: opt(unknown()) }, { open: true })),
  // model-provider.ts checks the rest.
  providers: opt(arr(obj({ id: opt(str()), destination: opt(str()) }, { open: true }))),
  fetch: opt(unknown()),
  // It sends nothing to another service, so a chat without web access keeps it.
  offline: opt(bool())
}));

/** What chats get from an add-on. It can call any service, so it is online unless it says otherwise. */
export function chatExtension({ fetch, mcp, messenger, offline, providers, ...extension }: HostModule): HostExtension | undefined {
  if (extension.tools?.length || extension.sections?.length || extension.hooks?.length) return { ...extension, ...(!offline && { online: true as const }) };
}

/** Check what an add-on exports. Pi would only find a wrong type in the middle of a reply. */
export function checkModule(exported: unknown): HostModule {
  if (exported === undefined) throw new Error('server.mjs has no default export.');
  if (!extension.check(exported)) {
    throw new Error(extension.errors(exported).map(({ path, message }) => `${path} ${message}`).join(', '));
  }
  for (const part of ['fetch', 'mcp'] as const) if (exported[part] !== undefined && typeof exported[part] !== 'function') throw new Error(`Expected ${part} to be a function.`);
  if (exported.messenger) for (const part of ['alert', 'reply', 'routine', 'listen'] as const) {
    const given = (exported.messenger as Record<string, unknown>)[part];
    if (given !== undefined && typeof given !== 'function') throw new Error(`Expected messenger.${part} to be a function.`);
  }
  if (exported.messenger?.listen && !exported.messenger.reply) throw new Error('A messenger with listen also needs reply, to answer what it passes on.');
  for (const { key, render } of exported.sections ?? []) {
    if (typeof render !== 'function') throw new Error(`Expected render for ${key} to be a function.`);
  }
  for (const { name, parameters, execute, approval } of exported.tools ?? []) {
    if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) {
      throw new Error(`Expected parameters for ${name} to be an object.`);
    }
    if (typeof execute !== 'function') throw new Error(`Expected execute for ${name} to be a function.`);
    if (approval?.review !== undefined && typeof approval.review !== 'function') {
      throw new Error(`Expected approval.review for ${name} to be a function.`);
    }
  }
  if (!exported.tools && !exported.sections && !exported.hooks && !exported.fetch && !exported.mcp && !exported.messenger && !exported.providers) {
    throw new Error('Provide tools, prompt sections, hooks, a messenger, model providers or a request handler.');
  }
  return exported as unknown as HostModule;
}
