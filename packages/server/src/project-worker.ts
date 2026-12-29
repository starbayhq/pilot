import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { addAbortListener, once } from 'node:events';

export const changesWorker = new URL('../src/project-changes.mjs', import.meta.url);

// Wait for close so the backend drains both output pipes, even after the worker exits.
// A detached process of the command can hold them open, so stop reading soon after the exit.
export async function waitForWorker(child: ChildProcessWithoutNullStreams, timeoutMs: number, signal?: AbortSignal,
  abort = () => { child.kill('SIGKILL'); }) {
  let timedOut = false;
  using _timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  using _cancel = signal && !signal.aborted ? addAbortListener(signal, abort) : undefined;
  if (signal?.aborted) abort();
  child.stdin.on('error', () => {}); // An early failure is reported by the child.
  let drain: NodeJS.Timeout | undefined;
  child.once('exit', () => { drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 1000); });
  const [code, ended] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
  clearTimeout(drain);
  return { code, ended, timedOut };
}
