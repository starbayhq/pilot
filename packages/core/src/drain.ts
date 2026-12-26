import { setTimeout as delay } from 'node:timers/promises';
import { ToolTask, hook, type Harness } from '@earendil-works/pi-durable';

// Pi asks about a held call again whenever it opens the store, so the call runs at once after a restart.
// The time matters only if this process goes on.
const holdMs = 60_000;

/** Before a stop, let running tools and replies finish, and hold what they would start next. */
export function createDrain(harness: () => Harness) {
  let stopping = false;
  return {
    get stopping() { return stopping; },
    hook: hook(ToolTask, {
      // A nested call belongs to a tool that is already running.
      beforeTool(call, api) {
        if (stopping && !call.parent) return { sleep: { until: api.now() + holdMs } };
      }
    }),
    /** A run that waits for approval, another run or a time isn't active, so it never delays the stop. */
    async finish(limitMs: number) {
      stopping = true;
      const end = performance.now() + limitMs;
      try {
        while (harness().wake().active && performance.now() < end) await delay(50);
      } catch {
        // A closed or failed store has no work to wait for.
      }
    }
  };
}
