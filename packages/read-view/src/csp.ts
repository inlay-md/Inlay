// SPDX-License-Identifier: Apache-2.0
/**
 * Content-Security-Policy for Read view pages (ADR-0007, ADR-0044). Two policies hold together:
 *
 * - `contentSecurityPolicy`, the response header. Mirrors `MDViewSchemeHandler.contentSecurityPolicy`
 *   in apps/macos, so that the preview server and Playwright exercise what the app enforces; both
 *   are compared with `fixtures/golden/csp.json`. The host sends it before anything has read the
 *   document, so it cannot know whether the document has scripts.
 * - `documentPolicy`, which the runtime puts into the page before the document's content. It can
 *   only narrow the header, and it takes away one of two things: remote pictures when the document
 *   has scripts, or scripts when it has none. The page never has both, so a wrong guess about
 *   scripts turns something off and lets nothing out.
 *
 * The app's files and the document's have different origins (ADR-0046): `mdview://app` and
 * `mdview://<docId>` in the app.
 */
export const CDN_ALLOWLIST = [
  'https://cdnjs.cloudflare.com',
  'https://cdn.jsdelivr.net',
  'https://unpkg.com',
] as const;

export interface PolicyOrigins {
  /** Source expression for the app's own files: the runtime and the bundled libraries. */
  app: string;
  /** Source expression for the document's folder, which is the origin of the page. */
  own: string;
}

export interface CspOptions extends PolicyOrigins {
  /** False for quarantined documents that are not trusted yet: no inline scripts, nothing remote. */
  trusted: boolean;
  /** Per-document "Allow network": widens connect/script/style to https:. Needs `trusted`. */
  allowNetwork: boolean;
  nonce?: string;
  /** Vite dev server needs its HMR websocket. Never set in preview or in the app. */
  devConnect?: string;
}

/** One expression when both are the same, as on the dev server. */
const both = (o: PolicyOrigins) => (o.app === o.own ? o.own : `${o.app} ${o.own}`);

export function contentSecurityPolicy(o: CspOptions): string {
  const network = o.trusted && o.allowNetwork;
  const cdn = o.trusted ? ` ${CDN_ALLOWLIST.join(' ')}` : '';
  const wide = network ? ' https:' : '';
  const remote = o.trusted ? ' https:' : '';
  // Not a script beside a document that is not trusted: only ours.
  const scriptSrc = o.trusted
    ? `'unsafe-inline' ${both(o)}${cdn}${wide}`
    : `'nonce-${o.nonce ?? 'none'}' ${o.app}`;
  let connect = network ? 'https:' : "'none'";
  if (o.devConnect) connect = network ? `https: ${o.devConnect}` : o.devConnect;
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    `style-src 'unsafe-inline' ${both(o)}${cdn}${wide}`,
    `font-src ${both(o)} data:${cdn}${remote}`,
    `img-src ${o.own} data: blob:${remote}`,
    `media-src ${o.own} data: blob:${remote}`,
    `connect-src ${connect}`,
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export interface DocumentPolicyOptions extends PolicyOrigins {
  trusted: boolean;
  allowNetwork: boolean;
  runsScripts: boolean;
}

/** What the runtime adds to the header for this document; null when the header says it all. */
export function documentPolicy(o: DocumentPolicyOptions): string | null {
  if (!o.trusted || o.allowNetwork) return null;
  if (!o.runsScripts) return `script-src ${o.app}`;
  return [
    `font-src ${both(o)} data: ${CDN_ALLOWLIST.join(' ')}`,
    `img-src ${o.own} data: blob:`,
    `media-src ${o.own} data: blob:`,
  ].join('; ');
}

const URL_ATTRIBUTE = /^(xlink:)?href$|^(src|action|formaction|to|from|values)$/i;
const SCRIPT_TYPE = /^(|module|importmap|(text|application)\/(x-)?(java|ecma|j)script)$/i;

/**
 * Whether anything in the rendered document would run: script elements, event handlers and
 * `javascript:` addresses. Only decides which of the two limits of `documentPolicy` applies.
 */
export function runsScripts(html: string): boolean {
  // Text that mentions a script is escaped in the rendered HTML, so most documents end here.
  if (!/<script|\bon[a-z]+\s*=|javascript:/i.test(html)) return false;
  const page = new DOMParser().parseFromString(html, 'text/html');
  for (const script of page.querySelectorAll('script'))
    if (SCRIPT_TYPE.test((script.getAttribute('type') ?? '').trim())) return true;
  for (const el of page.querySelectorAll('*'))
    for (const { name, value } of el.attributes)
      if (/^on/i.test(name) || (URL_ATTRIBUTE.test(name) && /^\s*javascript:/i.test(value)))
        return true;
  return false;
}
