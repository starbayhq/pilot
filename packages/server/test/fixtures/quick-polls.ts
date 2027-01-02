import type * as Timers from 'node:timers/promises';

/** Pilot looks at a background job every half second and waits before it tries a sign-out again. A test does both sooner. */
export function quickPolls(timers: typeof Timers): typeof Timers {
  return { ...timers, setTimeout: (ms, ...rest) => timers.setTimeout([100, 250, 500].includes(ms ?? 0) ? 10 : ms, ...rest) };
}
