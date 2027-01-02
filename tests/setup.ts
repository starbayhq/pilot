import { vi } from 'vitest';

// Vitest checks a condition every 50 ms. Most of them hold sooner, and those waits were a large part of the suite’s time.
const { waitFor, waitUntil } = vi;
const often = (options: Parameters<typeof waitFor>[1]) => ({ interval: 5, ...(typeof options === 'number' ? { timeout: options } : options) });
vi.waitFor = (check, options) => waitFor(check, often(options));
vi.waitUntil = (check, options) => waitUntil(check, often(options));
