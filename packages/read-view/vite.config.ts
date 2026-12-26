// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vite';
import { fixturesPlugin } from './fixtures-plugin.ts';

export default defineConfig({
  plugins: [fixturesPlugin()],
  // Runtime assets live under the reserved /__inlay/ prefix (ADR-0002), both in the app and on the dev server.
  base: '/__inlay/',
  // The page has another origin than its runtime (ADR-0046): lazy chunks are found beside the module
  // that asks for them, not from the page.
  experimental: {
    renderBuiltUrl: (_file, { hostType }) => (hostType === 'js' ? { relative: true } : undefined),
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true, target: 'es2022' },
  server: { port: 5173, strictPort: true },
  // IPv4 only, so that `localhost` and `127.0.0.1` both reach it: the plugin makes them two origins.
  preview: { host: '127.0.0.1', port: 4173, strictPort: true, cors: false },
});
