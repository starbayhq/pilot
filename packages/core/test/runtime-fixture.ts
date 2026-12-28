import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import { createRuntime, type PilotRuntime, type RuntimeOptions } from '../src/index.ts';
import * as schedule from '../src/routine-schedule.ts';

export function runtimeFixture(defaults: Partial<RuntimeOptions>) {
  const roots: string[] = [];
  const runtimes: PilotRuntime[] = [];
  async function open(options: Partial<RuntimeOptions> = {}) {
    const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'pilot-core-'));
    if (options.dataDir === undefined) roots.push(dataDir);
    const runtime = await createRuntime({ ...defaults, ...options, dataDir });
    runtimes.push(runtime);
    return runtime;
  }
  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.close();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  return { open, roots };
}

export async function settled(runtime: PilotRuntime, id: string) {
  for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) if (state.status !== 'running') return state;
  throw new Error(`Chat ${id} did not finish.`);
}

export function onceIn(ms: number) {
  return { kind: 'once' as const, timezone: 'UTC', localTime: new Date(Date.now() + ms).toISOString().slice(0, -1) };
}

/** Ends every wait between provider attempts at once, by moving the wall clock past it. Call before opening a runtime. */
export function skipRetryWaits() {
  const { wallClockTimer } = schedule;
  const { now } = Date;
  let skipped = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + skipped);
  const timer = vi.spyOn(schedule, 'wallClockTimer').mockImplementation((callback, delayMs, options) => {
    if (options.background) return wallClockTimer(callback, delayMs, options);
    const due = Date.now() + delayMs;
    return wallClockTimer(() => { skipped += Math.max(0, due - Date.now()); callback(); }, 0, options);
  });
  return { [Symbol.dispose]() { clock.mockRestore(); timer.mockRestore(); } };
}
