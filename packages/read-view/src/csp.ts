// SPDX-License-Identifier: Apache-2.0
/**
 * Content-Security-Policy for Read view pages (ADR-0007). Mirrors
 * `MDViewSchemeHandler.contentSecurityPolicy` in apps/macos so the browser dev
 * server and Playwright exercise the same policy the app enforces. The app's files and the
 * document's have different origins (ADR-0046): `mdview://app` and `mdview://<docId>` in the app.
 */
export const CDN_ALLOWLIST = [
  'https://cdnjs.cloudflare.com',
  'https://cdn.jsdelivr.net',
  'https://unpkg.com',
] as const;

export interface CspOptions {
  /** Source expression for the app's own files: the runtime and the bundled libraries. */
  app: string;
  /** Source expression for the document's folder, which is the origin of the page. */
  own: string;
  /** False for quarantined documents that are not trusted yet: no inline scripts. */
  trusted: boolean;
  /** Per-document "Allow network": widens connect/script/style/font to https:. */
  allowNetwork: boolean;
  nonce?: string;
  /** Vite dev server needs its HMR websocket. Never set in preview or in the app. */
  devConnect?: string;
}

export function contentSecurityPolicy(o: CspOptions): string {
  const cdn = CDN_ALLOWLIST.join(' ');
  const wide = o.allowNetwork ? ' https:' : '';
  // One expression when both are the same, as on the dev server.
  const both = o.app === o.own ? o.own : `${o.app} ${o.own}`;
  // Not a script beside a document that is not trusted: only ours.
  const scriptSrc = o.trusted
    ? `'unsafe-inline' ${both} ${cdn}${wide}`
    : `'nonce-${o.nonce ?? 'none'}' ${o.app}`;
  let connect = o.allowNetwork ? 'https:' : "'none'";
  if (o.devConnect) connect = o.allowNetwork ? `https: ${o.devConnect}` : o.devConnect;
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    `style-src 'unsafe-inline' ${both} ${cdn}${wide}`,
    `font-src ${both} data: ${cdn}${wide}`,
    `img-src ${o.own} data: blob: https:`,
    `media-src ${o.own} data: blob:`,
    `connect-src ${connect}`,
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
