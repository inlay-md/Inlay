// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

/**
 * Local runs share one Mac with other sessions; a worker per core times several sessions
 * exhausted memory. Local runs use four workers unless INLAY_UNIT_WORKERS says otherwise.
 * CI keeps Vitest's default.
 */
const localWorkers = Number(process.env.INLAY_UNIT_WORKERS) || 4;

export default defineConfig({
  test: {
    ...(process.env.CI ? {} : { maxWorkers: localWorkers }),
    include: ['packages/*/src/**/*.test.ts', 'fixtures/**/*.test.ts', 'scripts/**/*.test.mjs'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    environment: 'node',
    // Many tests work through all fixtures, one of them 10,000 lines long. That takes up to 5 s, the
    // default, on a slow CI runner; a test that hangs is still stopped.
    testTimeout: 30_000,
  },
});
