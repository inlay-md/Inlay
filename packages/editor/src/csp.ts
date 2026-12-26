// SPDX-License-Identifier: Apache-2.0
/**
 * Content-Security-Policy of the editor page (ADR-0029, ADR-0046). Mirrors
 * `MDViewSchemeHandler.editorContentSecurityPolicy` in apps/macos, so that Playwright drives the
 * editor under the policy the app enforces. Scripts, styles and fonts come from the app's origin
 * only; the document's folder may give images and nothing else.
 */
export interface EditorCspOptions {
  /** Origin of the app's own files, which is the origin of the page. */
  app: string;
  /** Origin of the document's folder. */
  documents: string;
  /** The browser build fetches the fixture's text itself. Never set in the app. */
  devConnect?: string;
}

export function editorContentSecurityPolicy(o: EditorCspOptions): string {
  return [
    "default-src 'none'",
    `script-src ${o.app}`,
    `style-src 'unsafe-inline' ${o.app}`,
    `font-src ${o.app} data:`,
    `img-src ${o.documents} data: blob:`,
    `connect-src ${o.devConnect ?? "'none'"}`,
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
