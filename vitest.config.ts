import { defineConfig } from 'vitest/config';
import { testWorkers } from './tests/workers.ts';

export default defineConfig({
  test: {
    // Both suites share the runner during test:all, so a working case can take far longer than it does alone.
    testTimeout: 15_000,
    maxWorkers: testWorkers(8, 1024),
    setupFiles: ['tests/setup.ts'],
    expect: { poll: { interval: 5 } },
    include: ['packages/*/test/**/*.test.ts', 'tests/**/*.test.ts']
  }
});
