import { defineConfig } from 'vitest/config';
import { testWorkers } from './tests/workers.ts';

export default defineConfig({
  test: {
    maxWorkers: testWorkers(8, 1024),
    include: ['packages/*/test/**/*.test.ts', 'tests/**/*.test.ts']
  }
});
