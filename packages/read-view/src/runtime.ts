// SPDX-License-Identifier: Apache-2.0
/**
 * Read view runtime (ADR-0001): takes the embedded document source, renders it
 * with md-render and replaces the shell page with the rendered document via
 * document.open/write/close, so the document's own <style> and <script> run at
 * page level exactly as on a navigated page and relative URLs resolve against
 * the document folder (the page URL is the document base URL).
 *
 * Nothing here touches `window.webkit` or hardcodes a scheme: the document's base URL and
 * the one of the runtime assets both come from the host payload. They are different origins
 * (ADR-0046); the page has the document's.
 */
import { type Host, MockHost, originOf } from '@inlay-md/host-api';
import { MD_RENDER_VERSION, type RenderOptions, render } from '@inlay-md/md-render';
import { documentPolicy, runsScripts } from './csp.ts';
import { upgradeCodeBlocks } from './highlight-lazy.ts';
import { renderMermaid } from './mermaid-lazy.ts';
import { composePage, devBarHtml } from './page.ts';
import {
  getPosition,
  loadPosition,
  restorePosition,
  savePosition,
  scrollToSourceLine,
} from './scroll.ts';
import type { EmbeddedSource, ReadViewApi } from './types.ts';

/** Why they are off, and what to do about it, is the window's to say: there is more than one reason. */
export const QUARANTINE_PLACEHOLDER = 'Interactive content (scripts are off)';

export function hostFromEmbedded(source: EmbeddedSource): Host {
  return new MockHost({
    docId: source.docId,
    text: source.text,
    baseURL: source.baseURL,
    runtimeBaseURL: source.runtimeBaseURL,
    path: source.path ?? null,
    bom: source.bom ?? false,
    quarantined: source.quarantined ?? false,
  });
}

function whenParsed(callback: () => void): void {
  if (document.readyState !== 'loading') callback();
  else document.addEventListener('DOMContentLoaded', callback, { once: true });
}

export async function boot(
  source: EmbeddedSource,
  host: Host = hostFromEmbedded(source),
): Promise<ReadViewApi> {
  const doc = await host.openDocument();
  const theme = source.theme ?? 'system';
  const runtimeBase = doc.runtimeBaseURL;
  const options: RenderOptions = doc.quarantined
    ? {
        mode: 'static',
        scriptPlaceholder: QUARANTINE_PLACEHOLDER,
        vendorBaseURL: `${runtimeBase}vendor/`,
      }
    : { mode: 'full', vendorBaseURL: `${runtimeBase}vendor/` };

  const started = performance.now();
  const { html, meta } = render(doc.text, options);
  const renderMs = performance.now() - started;

  const page = composePage({
    docId: doc.docId,
    baseURL: doc.baseURL,
    title: meta.title,
    theme,
    bodyHtml: html,
    meta,
    runtimeBaseURL: runtimeBase,
    quarantined: doc.quarantined,
    policy: documentPolicy({
      app: originOf(runtimeBase),
      own: originOf(doc.baseURL),
      trusted: !doc.quarantined,
      allowNetwork: source.allowNetwork === true,
      runsScripts: runsScripts(html),
    }),
    ...(source.dev ? { devBarHtml: devBarHtml(source.dev.fixtures, source.dev.current) } : {}),
  });

  // Replace the shell with the rendered page. The Window (and this module) survive; the
  // old document's listeners are dropped, so everything below attaches to the new document.
  document.open();
  document.write(page);
  document.close();

  let resolveReady: () => void = () => {};
  let explicitScroll = false;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const rerenderMermaid = () => {
    if (!meta.hasMermaid || doc.quarantined) return;
    void renderMermaid(document, runtimeBase).then((n) => {
      api.stats.mermaid = n;
    });
  };
  const api: ReadViewApi = {
    version: MD_RENDER_VERSION,
    docId: doc.docId,
    stats: { renderMs, lineCount: meta.lineCount, highlighted: 0, mermaid: 0 },
    ready,
    refresh() {
      savePosition(doc.docId, { line: getPosition().line, scrollY: window.scrollY });
      location.reload();
    },
    getPosition: () => getPosition(),
    scrollToSourceLine: (line) => {
      // An explicit request (Split sync, mode switch) beats the saved position of a refresh.
      explicitScroll = true;
      return scrollToSourceLine(line);
    },
    setTheme(next) {
      if (next === 'system') delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = next;
      rerenderMermaid();
    },
  };
  window.inlayReadView = api;

  await new Promise<void>((resolve) => whenParsed(resolve));

  // Lazy work after first paint: grammars for the languages used, then Mermaid.
  const lazy = (async () => {
    try {
      api.stats.highlighted = await upgradeCodeBlocks(document, meta.codeLanguages);
    } catch (error) {
      console.warn('inlay: highlighting failed', error);
    }
    if (meta.hasMermaid && !doc.quarantined) {
      try {
        api.stats.mermaid = await renderMermaid(document, runtimeBase);
      } catch (error) {
        console.warn('inlay: mermaid failed', error);
      }
    }
  })();
  void lazy.finally(resolveReady);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!document.documentElement.dataset.theme) rerenderMermaid();
  });

  // Native may have asked for a line before this runtime existed (a refresh mid-sync): honour it,
  // otherwise restore the position saved before the refresh, unless an explicit request came first.
  const pending = window.inlayPendingSourceLine;
  if (typeof pending === 'number') {
    delete window.inlayPendingSourceLine;
    api.scrollToSourceLine(pending);
  } else if (!explicitScroll) {
    const saved = loadPosition(doc.docId);
    if (saved) restorePosition(saved);
  }
  let scheduled = false;
  window.addEventListener(
    'scroll',
    () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        savePosition(doc.docId, { line: getPosition().line, scrollY: window.scrollY });
      });
    },
    { passive: true },
  );
  window.addEventListener('pagehide', () => {
    savePosition(doc.docId, { line: getPosition().line, scrollY: window.scrollY });
  });

  if (source.dev) installDevBar(api);
  return api;
}

function installDevBar(api: ReadViewApi): void {
  const picker = document.getElementById('inlay-fixture-picker') as HTMLSelectElement | null;
  const status = document.getElementById('inlay-dev-status');
  if (status) {
    status.textContent = `${api.stats.lineCount} lines · rendered in ${api.stats.renderMs.toFixed(1)} ms`;
  }
  picker?.addEventListener('change', () => {
    // Same folder as the current view URL, so relative assets keep resolving.
    location.href = new URL(encodeURIComponent(picker.value) + location.search, location.href).href;
  });
}
