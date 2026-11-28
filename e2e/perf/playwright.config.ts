import { defineConfig, devices } from '@playwright/test';

/**
 * Performance measurements against a running stack (not part of the acceptance suite):
 *   BOOKCLUB_URL=… pnpm exec playwright test -c perf/playwright.config.ts
 * Each spec prints what it measured and writes it to reports/perf-*.json.
 * Use reader-commits.playwright.config.ts with the instrumented web build for reader commits.
 */
export default defineConfig({
  testDir: '.',
  testIgnore: 'reader-audio-renders.spec.ts',
  timeout: 600_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: process.env.BOOKCLUB_URL ?? 'http://127.0.0.1:47100' },
  projects: [
    { name: 'chromium-desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } } },
    { name: 'webkit-iphone', use: { ...devices['iPhone 15'] } },
  ],
});
