import { defineConfig, devices } from '@playwright/test';
import { testWorkers } from './tests/workers.ts';

export default defineConfig({
  testDir: './tests/browser', timeout: 45_000, fullyParallel: true, forbidOnly: !!process.env.CI,
  workers: testWorkers(16, 640),
  projects: [
    { name: 'desktop', grepInvert: /@mobile/, use: { ...devices['Desktop Chrome'], colorScheme: 'light' } },
    {
      name: 'mobile', grepInvert: /@desktop/,
      // These fixtures exercise API or DOM behavior without a responsive layout or touch input.
      testIgnore: ['**/host-module.spec.ts', '**/markdown.spec.ts', '**/eclipse-capture.spec.ts'],
      use: { ...devices['Pixel 7'], colorScheme: 'dark' }
    }
  ]
});
