// SPDX-License-Identifier: Apache-2.0
/**
 * Editor page entry. In the app the page is served at `<base>/__inlay/editor/`
 * and talks to native through the WebKit Host adapter; in the browser (dev server,
 * Playwright) a MockHost loads a fixture named by `?fixture=<file>` from the dev
 * route `/__fixtures/md/<file>`, or starts with an empty document; `?mode=wysiwyg`
 * starts in WYSIWYG (native asks for the mode through `DocumentInfo.mode`).
 */
import {
  createWebKitHost,
  DEFAULT_SETTINGS,
  detectEol,
  type Host,
  MockHost,
} from '@inlay-md/host-api';
import { decodeDocument } from './document.ts';
import { createEditorPage, safetyNetFor } from './page.ts';
import { PAGE_CSS } from './theme.ts';

async function browserHost(): Promise<Host> {
  const params = new URLSearchParams(location.search);
  // The preview server gives documents an origin of their own, as the app does (ADR-0046).
  const documents =
    document.querySelector<HTMLMetaElement>('meta[name="inlay-dev-documents"]')?.content ??
    new URL('/__fixtures/md/', location.href).href;
  const fixture = params.get('fixture');
  let text = params.get('text') ?? '';
  let bom = false;
  let readOnly = false;
  if (fixture) {
    const bytes = new Uint8Array(
      await (await fetch(documents + encodeURIComponent(fixture))).arrayBuffer(),
    );
    const decoded = decodeDocument(bytes);
    text = decoded.text;
    bom = decoded.bom;
    readOnly = !decoded.decodable;
  }
  const mode = params.get('mode');
  // `?safetyLines=` lowers the large-document limit through the setting, as a user would.
  const safetyLines = Number(params.get('safetyLines'));
  const host = new MockHost({
    ...(safetyLines > 0
      ? { settings: { editor: { largeDocumentSourceFallbackLines: safetyLines } } }
      : {}),
    docId: fixture ?? 'untitled',
    path: fixture ? `/fixtures/md/${fixture}` : null,
    text,
    bom,
    eol: detectEol(text),
    readOnly,
    baseURL: documents,
    runtimeBaseURL: new URL('/__inlay/', location.href).href,
    ...(mode === 'wysiwyg' || mode === 'source' ? { mode } : {}),
  });
  // Browser-only probe so tests can look at what the editor told the host.
  (window as unknown as { inlayMockHost?: MockHost }).inlayMockHost = host;
  return host;
}

async function boot(): Promise<void> {
  const style = document.createElement('style');
  style.id = 'inlay-editor-theme';
  style.textContent = PAGE_CSS;
  document.head.append(style);
  const host = createWebKitHost() ?? (await browserHost());
  // Settings that cannot be read must not keep the document from opening.
  const [doc, settings] = await Promise.all([
    host.openDocument(),
    host.getSettings().catch(() => DEFAULT_SETTINGS),
  ]);
  const params = new URLSearchParams(location.search);
  const theme = params.get('theme');
  const parent = document.getElementById('inlay-editor');
  if (!parent) throw new Error('editor mount point missing');
  const api = await createEditorPage({
    parent,
    host,
    doc,
    theme: theme === 'dark' || theme === 'light' ? theme : 'system',
    safetyNet: safetyNetFor(settings),
  });
  api.focus();
}

void boot();
