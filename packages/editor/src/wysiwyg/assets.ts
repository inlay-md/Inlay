// SPDX-License-Identifier: Apache-2.0
/**
 * Image addresses for display (MH-37). The editor page lives under the reserved runtime prefix
 * (ADR-0002), so a path in the document does not resolve against the document's folder by
 * itself. These functions turn it into the address `Host.resolveAssetURL` gives; the document
 * model and the saved Markdown keep the path as it was written.
 */
import type { Host } from '@inlay-md/host-api';

type Resolver = Pick<Host, 'resolveAssetURL'>;

/** Has a scheme, names a host, or only a fragment: nothing to resolve against the document. */
const NOT_RELATIVE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

/**
 * The address to load `src` from; null when it leaves the document folder or cannot be read.
 * Paths in documents are percent-encoded and the host encodes what it is given, so each
 * segment is decoded first. A segment that decodes to a separator is refused: it would be
 * split again after the check for `..`.
 */
export function displayURL(host: Resolver, src: string): string | null {
  const url = src.trim();
  if (url === '' || NOT_RELATIVE.test(url)) return url;
  const pathLength = url.search(/[?#]|$/);
  const path: string[] = [];
  for (const raw of url.slice(0, pathLength).split('/')) {
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      // A stray `%`: the name is taken as it stands.
    }
    if (/[/\\\0]/.test(segment)) return null;
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') path.push(segment);
    else if (path.pop() === undefined) return null;
  }
  if (path.length === 0) return null;
  try {
    return host.resolveAssetURL(path.join('/')) + url.slice(pathLength);
  } catch {
    return null;
  }
}

/** `srcset` with every address resolved; candidates that cannot be are left out. */
export function displaySrcset(host: Resolver, srcset: string): string {
  const out: string[] = [];
  // An address ends at white space; a comma belongs to it unless it is the last character.
  for (const m of srcset.matchAll(/([^\s,](?:\S*[^\s,])?)(\s+[^,]*)?/g)) {
    const url = displayURL(host, m[1] ?? '');
    if (url) out.push(`${url}${(m[2] ?? '').trimEnd()}`);
  }
  return out.join(', ');
}

/** Resolves the image addresses in a rendered preview, before it is put into the page. */
export function resolveImages(root: ParentNode, host: Resolver): void {
  const rewrite = (selector: string, name: string, resolve: (value: string) => string | null) => {
    for (const el of root.querySelectorAll(selector)) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      const url = resolve(value);
      if (url) el.setAttribute(name, url);
      else el.removeAttribute(name);
    }
  };
  const one = (value: string) => displayURL(host, value);
  rewrite('img', 'src', one);
  rewrite('img, source', 'srcset', (value) => displaySrcset(host, value));
  rewrite('video', 'poster', one);
  rewrite('image', 'href', one);
  rewrite('image', 'xlink:href', one);
}
