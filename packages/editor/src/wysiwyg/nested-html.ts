// SPDX-License-Identifier: Apache-2.0
/**
 * Block HTML inside a quote, a list item or a footnote (finding C13, ADR-0064). It becomes a
 * `raw_island` where it stands, so the text around it stays editable.
 *
 * Its `source` is the HTML without the container's prefix. The lines as they were written, with
 * the prefix each of them has, travel along as `origin`: a container is written as a whole when
 * something in it changed, and the serializer only knows one way to write a prefix. They are
 * put back when they still mean the same in the result, which they do not after the HTML was
 * edited, or the item indented, or the quote put into a list.
 */
import { findDrawings } from '@inlay-md/md-render';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { Root as MdastRoot } from 'mdast';
import { ISLAND_MDAST_TYPE, islandKind, RAW_INLINE_ISLAND, RAW_ISLAND } from './schema.ts';

export interface IslandOrigin {
  /** What stands on the first line in front of the HTML: quote marks, indents, a list marker. */
  before: string;
  /** From the HTML's first character to its last, prefixes of the further lines included. */
  text: string;
  /** The `source` these lines stand for. */
  source: string;
}

interface Tree {
  type: string;
  value?: string | undefined;
  children?: Tree[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  source?: string;
  kind?: string;
  origin?: IslandOrigin | null;
  /** Written in place of `value` (the `html` handler in style.ts); the value still decides on
   * the blank lines around it. */
  mark?: string;
}

const CONTAINERS = new Set(['blockquote', 'listItem', 'footnoteDefinition']);
/** How the editor keeps an empty paragraph; Milkdown turns it back into one. */
export const EMPTY_PARAGRAPH = /^<br\s*\/?>$/i;

/** Turns nested block HTML into islands, before Milkdown would make paragraphs of it. */
export function islandsInContainers(tree: MdastRoot, text: string): void {
  const walk = (node: Tree) => {
    for (const child of node.children ?? []) {
      if (child.type !== 'html' || !CONTAINERS.has(node.type)) {
        walk(child);
        continue;
      }
      const source = child.value ?? '';
      if (EMPTY_PARAGRAPH.test(source.trim())) continue;
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      child.type = ISLAND_MDAST_TYPE;
      child.source = source;
      child.kind = islandKind(source);
      child.origin = null;
      if (start != null && end != null) {
        const line = Math.max(text.lastIndexOf('\n', start - 1), text.lastIndexOf('\r', start - 1));
        child.origin = {
          before: text.slice(line + 1, start),
          text: text.slice(start, end),
          source,
        };
      }
    }
  };
  walk(tree as unknown as Tree);
}

/** Stands for one island while the text around it is written. */
const mark = (i: number) => `<inlay-island-${i}>`;

/** The islands of `tree` whose lines are known and whose source nobody changed. */
function unchanged(tree: Tree): Tree[] {
  const out: Tree[] = [];
  const walk = (node: Tree) => {
    if (node.type === 'html' && node.origin && node.origin.source === node.value) out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return out;
}

const withoutSpace = (text: string) => text.replace(/[ \t]/g, '');

/**
 * Writes `tree` with `write`, the islands in it on their original lines. `same` decides whether
 * two texts mean the same; the plain form is the fallback.
 */
export function writeWithOrigins(
  tree: MdastRoot,
  write: (tree: MdastRoot) => string,
  same: (a: string, b: string) => boolean,
): string {
  const islands = unchanged(tree as unknown as Tree);
  const plain = write(tree);
  if (islands.length === 0) return plain;
  islands.forEach((island, i) => {
    island.mark = mark(i);
  });
  let text = write(tree);
  // The same tree may be written again.
  for (const island of islands) delete island.mark;
  for (const [i, { origin }] of islands.entries()) {
    const at = text.indexOf(mark(i));
    if (at < 0 || !origin) return plain;
    const line = Math.max(text.lastIndexOf('\n', at - 1), text.lastIndexOf('\r', at - 1)) + 1;
    const prefix = text.slice(line, at);
    // The same marks with other spacing: the original's.
    const before = withoutSpace(origin.before) === withoutSpace(prefix) ? origin.before : prefix;
    text = text.slice(0, line) + before + origin.text + text.slice(at + mark(i).length);
  }
  return same(text, plain) ? text : plain;
}

const plainText = (html: string) => html.replace(/\r\n?/g, '\n').trimEnd();

/** The block HTML inside the containers of a parsed block. */
export function htmlInContainers(block: Tree): string[] {
  const out: string[] = [];
  const walk = (node: Tree) => {
    for (const child of node.children ?? []) {
      if (child.type !== 'html' || !CONTAINERS.has(node.type)) walk(child);
      else if (!EMPTY_PARAGRAPH.test((child.value ?? '').trim())) out.push(child.value ?? '');
    }
  };
  walk(block);
  return out;
}

/** Whether `html` is one drawing from its first character to its last (ADR-0078). */
export const isDrawing = (html: string): boolean => findDrawings(html).get(0)?.end === html.length;

/** The tags in a paragraph and the text between them, as they are written. */
const inlineSource = (paragraph: ProseNode): string =>
  paragraph.textBetween(0, paragraph.content.size, '', (leaf) =>
    leaf.type.name === RAW_INLINE_ISLAND ? String(leaf.attrs.source) : '\n',
  );

/**
 * Whether the HTML found inside a block that was written anew is all from the islands in its
 * node. HTML that never closes takes in what follows it in the container: that text is then in
 * no island. (HTML the user edited may well come back in several pieces.) A paragraph with nothing
 * left in it but a drawing is a block of HTML too, and holds all of it.
 */
export function holdsOnlyItsIslands(node: ProseNode, html: readonly string[]): boolean {
  if (html.length === 0 || node.type.name === RAW_ISLAND) return true;
  const sources: string[] = [];
  const paragraphs: string[] = [];
  node.descendants((child) => {
    if (child.type.name === RAW_ISLAND) sources.push(plainText(String(child.attrs.source)));
    if (child.type.name === 'paragraph') paragraphs.push(inlineSource(child));
    return true;
  });
  return html
    .map(plainText)
    .every(
      (value) =>
        sources.some((source) => source.includes(value)) ||
        (isDrawing(value) && paragraphs.includes(value)),
    );
}
