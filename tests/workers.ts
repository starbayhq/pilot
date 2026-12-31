import { availableParallelism, totalmem } from 'node:os';

// Cases can overlap while waiting for Chromium, a socket or SQLite. Budget for
// both suites and their child processes sharing the runner during test:all.
export function testWorkers(cap: number, mebibytes: number) {
  const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  return Math.max(1, Math.min(cap, 2 * availableParallelism(), Math.floor(memory / (mebibytes * 2 ** 20))));
}
