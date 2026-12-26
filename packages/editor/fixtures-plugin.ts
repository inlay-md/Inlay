// SPDX-License-Identifier: Apache-2.0
// Vite plugin (dev + preview): serves the fixture manifest and raw fixture files so the
// browser build of the editor can open them through MockHost (`?fixture=<file>`).
// In preview (Playwright) the app's files and the documents have two origins, as in the app
// (ADR-0046): 127.0.0.1 serves the editor, with the app's policy, and nothing else; localhost
// the fixtures. The dev server keeps one origin; Vite's own client needs it.
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { editorContentSecurityPolicy } from './src/csp.ts';

const require = createRequire(import.meta.url);
const fixturesRoot = dirname(require.resolve('@inlay-md/fixtures/package.json'));

const packageRoot = dirname(require.resolve('./package.json'));
const EDITOR_PREFIX = '/__inlay/editor/';

/** Images need their type: with `nosniff` an SVG served as bytes does not load. */
const MIME: Record<string, string> = {
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

export function resolveInside(root: string, rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const abs = resolve(root, normalize(decoded));
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  return abs;
}

/** Preview only: what each of the two origins serves. True when the request was answered. */
function answerByOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  const [name, port] = (req.headers.host ?? 'localhost').split(':');
  const suffix = port ? `:${port}` : '';
  const app = `http://127.0.0.1${suffix}`;
  const documents = `http://localhost${suffix}`;
  const url = req.url ?? '';
  const path = url.split('?')[0] ?? '';
  const refuse = () => {
    res.statusCode = 404;
    res.end('not found');
    return true;
  };
  if (name !== '127.0.0.1') {
    if (path === EDITOR_PREFIX) {
      // So that a test may ask either name for the editor.
      res.statusCode = 302;
      res.setHeader('Location', app + url);
      res.end();
      return true;
    }
    if (!path.startsWith('/__fixtures/')) return refuse();
    // The text only: the page plays the native side and fetches it.
    if (path.endsWith('.md')) res.setHeader('Access-Control-Allow-Origin', app);
    return false;
  }
  if (!path.startsWith(EDITOR_PREFIX)) return refuse();
  if (path !== EDITOR_PREFIX && path !== `${EDITOR_PREFIX}index.html`) {
    // Vite answers an unknown path with the page, which would then have no policy.
    const file = resolveInside(join(packageRoot, 'dist'), path.slice(EDITOR_PREFIX.length));
    return file && !file.endsWith('.html') && existsSync(file) && statSync(file).isFile()
      ? false
      : refuse();
  }
  const base = `<meta name="inlay-dev-documents" content="${documents}/__fixtures/md/">`;
  const html = readFileSync(join(packageRoot, 'dist', 'index.html'), 'utf8');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    editorContentSecurityPolicy({ app, documents, devConnect: documents }),
  );
  res.end(html.replace('<head>', () => `<head>${base}`));
  return true;
}

export function fixtureFilesPlugin(): Plugin {
  const handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = (req.url ?? '').split('?')[0] ?? '';
    if (!url.startsWith('/__fixtures/')) return next();
    const abs = resolveInside(fixturesRoot, url.slice('/__fixtures/'.length));
    if (!abs) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[extname(abs)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(readFileSync(abs));
  };
  return {
    name: 'inlay-fixture-files',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!answerByOrigin(req, res)) handler(req, res, next);
      });
    },
  };
}
