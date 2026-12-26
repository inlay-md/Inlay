// SPDX-License-Identifier: Apache-2.0
// Vite plugin (dev + preview) that plays the native side for the browser build:
//   /__fixtures/manifest.json      the fixture manifest (for the index page)
//   /__fixtures/md/<path>          raw fixture files
//   /__fixtures/view/<file>.md     the Read view shell with that fixture embedded as JSON
//                                  (what MDViewSchemeHandler serves at mdview://<docId>/),
//                                  with the app's Content-Security-Policy
//   /__fixtures/view/<other path>  files inside the fixture folder (document assets),
//                                  with the same traversal guard as the app
// In preview (Playwright) the app's files and the documents have two origins, as in the app
// (ADR-0046): 127.0.0.1 serves the runtime under /__inlay/ and nothing else, localhost the
// documents and no runtime. The dev server keeps one origin; Vite's own client needs it.
// Query parameters on the view route: ?quarantined=1, ?allowNetwork=1, ?theme=dark|light, and ?text=…
// for a document that is no file
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';
import { contentSecurityPolicy } from './src/csp.ts';
import type { EmbeddedSource } from './src/types.ts';

const require = createRequire(import.meta.url);
const fixturesRoot = dirname(require.resolve('@inlay-md/fixtures/package.json'));
const documentFolder = join(fixturesRoot, 'md');
const packageRoot = dirname(require.resolve('./package.json'));

const MIME: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.html': 'text/html; charset=utf-8',
};

/** Resolves a relative path to a file inside `root`, or null on traversal. */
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

/** Resolves a URL path under /__fixtures/ to a file inside the fixtures root, or null on traversal. */
export function resolveFixturePath(urlPath: string): string | null {
  return resolveInside(fixturesRoot, urlPath.replace(/^\/__fixtures\/?/, ''));
}

/** What the native handler gives a page from the document's folder: what it shows or runs, not hidden. */
/** The types this server gives a page from the folder, by extension without the dot. */
export function servedTypes(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(MIME)
      .filter(([ext]) => isServed(`a${ext}`))
      .map(([ext, type]) => [ext.slice(1), type]),
  );
}

function isServed(rel: string): boolean {
  const parts = decodeURIComponent(rel).split('/');
  return (
    !parts.some((part) => /^\.(?!\.?$)/.test(part)) &&
    /^(image|video|audio|font)\/|^text\/(css|javascript)/.test(
      MIME[extname(rel).toLowerCase()] ?? '',
    )
  );
}

export function renderableFixtures(): string[] {
  const manifest = JSON.parse(readFileSync(join(fixturesRoot, 'manifest.json'), 'utf8')) as {
    fixtures: Array<{ file: string; render?: boolean; utf8?: boolean }>;
  };
  return manifest.fixtures.filter((f) => f.render !== false && f.utf8 !== false).map((f) => f.file);
}

/**
 * Embeds the payload the way the native handler does: JSON in <body>, every `<` escaped.
 * Escaping only `</` is not enough: `<!--` followed by `<script` puts the HTML tokenizer into
 * the double-escaped state, where the element's own `</script>` no longer closes it. In JSON
 * a `<` can only occur inside a string, so `\u003c` parses back to the same text.
 */
export function embedding(payload: EmbeddedSource): string {
  // Keys in order, so that this and the native handler give the same text (fixtures/golden).
  const sorted = Object.fromEntries(Object.entries(payload).sort(([a], [b]) => (a < b ? -1 : 1)));
  const json = JSON.stringify(sorted).replace(/</g, '\\u003c');
  return `<script type="application/json" id="inlay-source">${json}</script>`;
}

export function embedSource(template: string, payload: EmbeddedSource): string {
  const embed = embedding(payload);
  // A replacer function: a replacement *string* would interpret `$$`, `` $` `` and `$'` inside the JSON.
  return template.includes('<body>')
    ? template.replace('<body>', () => `<body>${embed}`)
    : embed + template;
}

function sendFile(res: ServerResponse, abs: string, cache = 'no-cache'): void {
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    res.statusCode = 404;
    res.end('not found');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream');
  res.setHeader('Cache-Control', cache);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(readFileSync(abs));
}

const RUNTIME_PREFIX = '/__inlay/';

/** The two origins of a preview server, whichever of them was asked. */
function previewOrigins(req: IncomingMessage): { app: string; documents: string; isApp: boolean } {
  const [name, port] = (req.headers.host ?? 'localhost').split(':');
  const suffix = port ? `:${port}` : '';
  return {
    app: `http://127.0.0.1${suffix}`,
    documents: `http://localhost${suffix}`,
    isApp: name === '127.0.0.1',
  };
}

function notFound(res: ServerResponse): void {
  res.statusCode = 404;
  res.end('not found');
}

export function fixturesPlugin(): Plugin {
  let devServer: ViteDevServer | null = null;

  async function shellTemplate(url: string, runtimeBase: string): Promise<string> {
    const template = readFileSync(join(packageRoot, 'index.html'), 'utf8');
    if (devServer) return devServer.transformIndexHtml(url, template);
    // Built for one origin; the page takes the runtime from the app's.
    return readFileSync(join(packageRoot, 'dist', 'index.html'), 'utf8').replaceAll(
      `="${RUNTIME_PREFIX}`,
      `="${runtimeBase}`,
    );
  }

  const handler = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = req.url ?? '';
    const origins = previewOrigins(req);
    const own = devServer ? `http://${req.headers.host ?? 'localhost'}` : origins.documents;
    const runtimeBase = `${devServer ? own : origins.app}${RUNTIME_PREFIX}`;
    if (!devServer) {
      const path = url.split('?')[0] ?? '';
      if (origins.isApp) {
        if (path === RUNTIME_PREFIX) {
          // The address Vite prints; the list of fixtures is a page of the other origin.
          res.statusCode = 302;
          res.setHeader('Location', origins.documents + url);
          res.end();
          return;
        }
        if (!path.startsWith(RUNTIME_PREFIX) || /(\/|\.html)$/.test(path)) return notFound(res);
        res.setHeader('Access-Control-Allow-Origin', origins.documents);
        return next();
      }
      if (path === RUNTIME_PREFIX) {
        // The list of fixtures, a page for browser development.
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(await shellTemplate(url, runtimeBase));
        return;
      }
      if (path.startsWith(RUNTIME_PREFIX)) return notFound(res);
    }
    if (!url.startsWith('/__fixtures/')) return next();
    const [rawPath, query = ''] = url.split('?', 2) as [string, string?];
    const params = new URLSearchParams(query);
    if (rawPath === '/__fixtures/manifest.json') {
      sendFile(res, join(fixturesRoot, 'manifest.json'), 'no-store');
      return;
    }
    if (rawPath.startsWith('/__fixtures/view/')) {
      const rel = rawPath.slice('/__fixtures/view/'.length);
      const abs = resolveInside(documentFolder, rel);
      if (!abs) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      // Preview only: on the dev server any website could send the developer to a script on Vite's origin.
      const given = devServer ? null : params.get('text');
      if (!/\.(md|markdown)$/i.test(abs) || (given === null && !existsSync(abs))) {
        if (!isServed(rel)) return notFound(res);
        sendFile(res, abs);
        return;
      }
      const bytes = given === null ? readFileSync(abs) : Buffer.from(given);
      const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bom ? bytes.subarray(3) : bytes);
      } catch {
        res.statusCode = 415;
        res.end('not valid UTF-8');
        return;
      }
      const file = decodeURIComponent(rel);
      const quarantined = params.get('quarantined') === '1';
      const allowNetwork = params.get('allowNetwork') === '1';
      const theme = params.get('theme');
      const payload: EmbeddedSource = {
        docId: file.replace(/\.(md|markdown)$/i, ''),
        text,
        baseURL: `${own}/__fixtures/view/`,
        runtimeBaseURL: runtimeBase,
        path: abs,
        bom,
        quarantined,
        allowNetwork,
        dev: { fixtures: renderableFixtures(), current: file },
      };
      if (theme === 'dark' || theme === 'light') payload.theme = theme;
      const html = embedSource(await shellTemplate(url, runtimeBase), payload);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        contentSecurityPolicy({
          app: devServer ? "'self'" : origins.app,
          own: devServer ? "'self'" : origins.documents,
          trusted: !quarantined,
          allowNetwork,
          nonce: 'dev',
          ...(devServer ? { devConnect: "'self' ws: wss:" } : {}),
        }),
      );
      res.end(html);
      return;
    }
    const abs = resolveFixturePath(rawPath);
    if (!abs) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    sendFile(res, abs, 'no-store');
  };

  return {
    name: 'inlay-fixtures',
    configureServer(server) {
      devServer = server;
      server.middlewares.use((req, res, next) => void handler(req, res, next));
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => void handler(req, res, next));
    },
  };
}

export const fixturesManifestPath = join(fixturesRoot, 'manifest.json');
