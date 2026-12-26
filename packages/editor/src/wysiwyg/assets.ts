// SPDX-License-Identifier: Apache-2.0
/**
 * Image addresses for display (MH-37). The editor page lives under the reserved runtime prefix
 * (ADR-0002), so a path in the document does not resolve against the document's folder by
 * itself. These functions turn it into the address `Host.resolveAssetURL` gives; the document
 * model and the saved Markdown keep the path as it was written.
 *
 * An address in the page can come back as content: browsers copy elements when they edit the
 * page themselves, and onto the clipboard. So an image carries the path it was written with
 * (`PATH_ATTRIBUTE`), and an address without one is turned back (`documentPath`). The parse
 * rule in `image-view.ts` reads both.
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

/** On an `img`: the path from the document, beside the address in `src`. */
export const PATH_ATTRIBUTE = 'data-inlay-src';

/** The path in the document folder that `url` is the address of; null for any other address. */
export function documentPath(host: Resolver, url: string): string | null {
  // The base is what an address has in front of the name of a file in the folder.
  const base = host.resolveAssetURL('a').slice(0, -1);
  return url.startsWith(base) && url.length > base.length ? url.slice(base.length) : null;
}

/**
 * Resolves the addresses of images and media in a rendered preview, before it is put into the
 * page. Addresses inside CSS are left alone: they resolve against the page, and the editor's CSP
 * lets images load from the document's folder only (and `data:` and `blob:`).
 */
export function resolveMedia(root: ParentNode, host: Resolver): void {
  const rewrite = (selector: string, name: string, resolve: (value: string) => string | null) => {
    for (const el of root.querySelectorAll(selector)) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      if (el.localName === 'img' && name === 'src') el.setAttribute(PATH_ATTRIBUTE, value);
      const url = resolve(value);
      if (url) el.setAttribute(name, url);
      else el.removeAttribute(name);
    }
  };
  const one = (value: string) => displayURL(host, value);
  rewrite('img, video, audio, source', 'src', one);
  rewrite('img, source', 'srcset', (value) => displaySrcset(host, value));
  rewrite('video', 'poster', one);
  rewrite('image', 'href', one);
  rewrite('image', 'xlink:href', one);
}
