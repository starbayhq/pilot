import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

/** Pi gives a script no time limit unless the script sets one, so an endless loop would use a CPU core for the whole run. */
export function openCodemode(limitMs = 120_000) {
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
  const start = sandbox.start.bind(sandbox);
  sandbox.start = (code, options) => start(code, { ...options, timeoutMs: Math.min(options.timeoutMs ?? limitMs, limitMs) });
  return { extension: createCodemodeExtension({ sandbox, models: false }), close: () => sandbox.close() };
}
