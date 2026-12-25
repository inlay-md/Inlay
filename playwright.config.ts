// SPDX-License-Identifier: Apache-2.0
import { defineConfig, devices } from '@playwright/test';

const port = 4173;
/** The editor page's preview server (packages/editor); specs address it absolutely. */
export const editorPort = 4174;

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
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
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
