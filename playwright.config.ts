import { defineConfig, devices } from '@playwright/test';
import { testWorkers } from './tests/workers.ts';

export default defineConfig({
  testDir: './tests/browser', timeout: 45_000, fullyParallel: true, forbidOnly: !!process.env.CI,
  workers: testWorkers(16, 640),
  // A test runs once, on the desktop. Tag it only if it depends on the phone: its layout, touch, the on-screen keyboard
  // or the side panel as a sheet. `@mobile` runs it on both, `@mobile-only` on the phone alone.
  projects: [
    { name: 'desktop', grepInvert: /@mobile-only/, use: { ...devices['Desktop Chrome'], colorScheme: 'light' } },
    { name: 'mobile', grep: /@mobile/, use: { ...devices['Pixel 7'], colorScheme: 'dark' } }
  ]
});
