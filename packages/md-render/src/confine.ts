// SPDX-License-Identifier: Apache-2.0
/**
 * What the sanitize schema cannot say (S11, ADR-0053): it judges an attribute by its name, not by
 * the element it is on, and it does not follow references. Runs right after the sanitizer.
 */
import type { Element, Root } from 'hast';
import { visit } from 'unist-util-visit';
import { isDocumentRelative } from './assets.ts';
import { paintsWithOwnParts, previewStyle, renameParts } from './style-attribute.ts';

const PAINTS = [
  'fill',
  'stroke',
  'filter',
  'mask',
  'clipPath',
  'markerStart',
  'markerMid',
  'markerEnd',
];
/** Attributes whose value is the id of another element, or several. */
const REFERENCES = ['htmlFor', 'headers', 'ariaLabelledBy', 'ariaDescribedBy'];
const ADDRESSES = ['href', 'xLinkHref'];

/** As the browser reads an address: without line ends and outer spaces, and `\\` is `/`. */
const readAddress = (value: unknown): string =>
  String(value)
    .replace(/[\t\n\r]/g, '')
    .replaceAll('\\', '/')
    .trim();

/** Both sanitizing modes: an SVG refers to its own document and shows pictures beside it. */
export function rehypeOwnParts() {
  return (tree: Root) => {
    visit(tree, 'element', (node) => {
      const { properties } = node;
      if (node.tagName === 'use' || node.tagName === 'image') {
        const allowed = (address: string) =>
          node.tagName === 'use'
            ? address.startsWith('#')
            : isDocumentRelative(address) || /^data:image\//i.test(address);
        for (const name of ADDRESSES)
          if (name in properties && !allowed(readAddress(properties[name])))
            delete properties[name];
      }
      for (const name of PAINTS)
        if (name in properties && !paintsWithOwnParts(String(properties[name])))
          delete properties[name];
    });
  };
}

/**
 * In front of every `id` and `name` in a preview, and of what refers to them. The browser makes
 * them properties of `window` and `document`, where they can take the place of functions the page
 * calls. A preview is in a shadow root, where that does not happen; this is the second wall.
 */
const PREFIX = 'user-content-';
/** Made by the renderer for footnotes. With their dash they are nobody's property. */
const FOOTNOTE = /^(?:fn(?:ref)?-|footnote-label$)/;
const rename = (id: string) => (FOOTNOTE.test(id) ? id : PREFIX + id);

/** Island previews only: names nobody else has, and styles that stay in their box. */
export function rehypeConfine() {
  return (tree: Root) => {
    visit(tree, 'element', (node: Element) => {
      const { properties } = node;
      for (const name of ['id', 'name'])
        if (properties[name] !== undefined) properties[name] = rename(String(properties[name]));
      for (const name of REFERENCES) {
        const value = properties[name];
        if (value === undefined || value === null) continue;
        const ids = Array.isArray(value) ? value.map(String) : String(value).split(/\s+/);
        properties[name] = ids.filter(Boolean).map(rename);
      }
      for (const name of ADDRESSES) {
        const value = properties[name];
        if (typeof value === 'string' && /^#./.test(value))
          properties[name] = `#${rename(value.slice(1))}`;
      }
      for (const name of PAINTS) {
        const value = properties[name];
        if (typeof value === 'string') properties[name] = renameParts(value, rename);
      }
      if (properties.style !== undefined) {
        const style = previewStyle(String(properties.style));
        if (style === null) delete properties.style;
        else properties.style = renameParts(style, rename);
      }
    });
  };
}
