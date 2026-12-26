// SPDX-License-Identifier: Apache-2.0
import { defineConfig, devices } from '@playwright/test';

const port = 4173;
/** The editor page's preview server (packages/editor); specs address it absolutely. */
export const editorPort = 4174;
/**
 * The editor page, on the origin of the app's own files; the fixtures are on `localhost` (ADR-0046).
 * `localhost` redirects here, but a spec that opens many pages must not go that way: every change of
 * site costs WebKit a new process, which doubled the time of the loops over all fixtures on Linux.
 */
export const editorPage = `http://127.0.0.1:${editorPort}/__inlay/editor/`;

/**
 * Local runs share one Mac with other sessions and other work, and every worker is a browser.
 * The default (half the cores) opened six browsers per run and exhausted memory, so local runs
 * use two workers unless INLAY_E2E_WORKERS says otherwise. CI keeps Playwright's default.
 */
const localWorkers = Number(process.env.INLAY_E2E_WORKERS) || 2;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  ...(process.env.CI ? {} : { workers: localWorkers }),
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // The report on disk is what CI uploads, with the traces in test-results/.
  reporter: process.env.CI ? [['github'], ['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: `pnpm --filter @inlay-md/read-view run preview -- --port ${port} --strictPort`,
      url: `http://localhost:${port}/__inlay/`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: `pnpm --filter @inlay-md/editor run preview -- --port ${editorPort} --strictPort`,
      url: `http://localhost:${editorPort}/__inlay/editor/`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
