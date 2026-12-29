// SPDX-License-Identifier: Apache-2.0
/**
 * Bridges mdast and ProseMirror per block (ADR-0004). Parsing uses the editor's own
 * remark processor (remark-parse + GFM + math + front matter, the same packages and
 * versions md-render uses, plus Milkdown's tree transforms), so the editor and the
 * Read view agree on where every block starts and ends. Serialization goes through
 * Milkdown's `SerializerState` to mdast and then through a remark-stringify processor
 * built for the block's sniffed style; processors are cached per distinct option set
 * because `remarkStringifyOptionsCtx` is read once per editor.
 */

import { remarkBlocks } from '@inlay-md/md-render';
import { remarkCtx, remarkStringifyOptionsCtx, schemaCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { Fragment, type Node as ProseNode, type Schema } from '@milkdown/kit/prose/model';
import { ParserState, SerializerState } from '@milkdown/kit/transformer';
import type { Root as MdastRoot, RootContent } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import remarkStringify, { type Options as StringifyOptions } from 'remark-stringify';
import { type Processor, unified } from 'unified';
import { htmlInContainers, islandsInContainers, writeWithOrigins } from './nested-html.ts';
import { type BlockStyle, stringifyOptions, styleKey } from './style.ts';
import { keepCells, markTables } from './table-rows.ts';
import type { StyledTable } from './table-style.ts';

/** A top-level block as parsed, before Milkdown's transforms touched it. */
export interface RawBlock {
  node: RootContent;
  /** mdast type at parse time (`html`, `yaml`, `paragraph`, …). */
  type: string;
  /** UTF-16 offsets into the document text. */
  start: number;
  end: number;
  /** 1-based source line of the block's first character. */
  line: number;
  /** mdast type of the block's last leaf: what the end of a list or quote is made of. */
  tail: string;
  /** Fingerprint of the block's inner block structure (`blockShape`). */
  shape: number;
  /** Labels of the links and footnotes defined in it, however deep; a footnote's begins with `^`. */
  labels: string[];
}

/** Where a top-level block sits in a text and what the parser called it. */
export interface BlockRange {
  type: string;
  start: number;
  end: number;
  /** Fingerprint of the block's inner block structure (`blockShape`). */
  shape: number;
  /** Block HTML in the containers of the block. */
  html: readonly string[];
}

type MdProcessor = Processor<MdastRoot, undefined, undefined, undefined, undefined>;
type Handlers = NonNullable<StringifyOptions['handlers']>;

/** The parser md-render uses, without Milkdown's transforms: the yardstick for mdast equality. */
export function plainParser(): MdProcessor {
  return unified()
    .use(remarkParse)
    .use(remarkBlocks)
    .use(remarkGfm)
    .use(remarkMath) as unknown as MdProcessor;
}

const NODE_CONTAINERS = new Set(['list_item', 'blockquote', 'footnote_definition']);
const isContainer = (node: ProseNode | null): boolean =>
  node !== null && NODE_CONTAINERS.has(node.type.name);
const isEmptyParagraph = (node: ProseNode): boolean =>
  node.type.name === 'paragraph' && node.content.size === 0;

export class BlockTransformer {
  /** Empty paragraphs that stand in a file, as `<br />`. Nodes keep their identity in edits. */
  private readonly written = new WeakSet<ProseNode>();
  /** Those of them that are not the first thing in their container. */
  private readonly between = new WeakSet<ProseNode>();
  readonly schema: Schema;
  private readonly remark: ReturnType<Ctx['get']> & {
    parse(text: string): MdastRoot;
    runSync(tree: MdastRoot, file?: string): MdastRoot;
  };
  private readonly handlers: Handlers;
  private readonly plain = plainParser();
  private readonly processors = new Map<string, MdProcessor>();

  constructor(ctx: Ctx) {
    this.schema = ctx.get(schemaCtx);
    this.remark = ctx.get(remarkCtx) as unknown as typeof this.remark;
    this.handlers = (ctx.get(remarkStringifyOptionsCtx).handlers ?? {}) as Handlers;
  }

  /** Parses the whole document; records each top-level block before Milkdown's transforms run. */
  parse(text: string): RawBlock[] {
    const tree = this.remark.parse(text);
    const blocks: RawBlock[] = separateBlocks(tree.children, text).map((node) => ({
      node,
      type: node.type,
      start: node.position?.start.offset ?? 0,
      end: node.position?.end.offset ?? 0,
      line: node.position?.start.line ?? 1,
      tail: lastLeaf(node),
      shape: blockShape(node),
      labels: definedLabels(node),
    }));
    markTables(tree, text);
    islandsInContainers(tree, text);
    this.remark.runSync(tree, text);
    return blocks;
  }

  /**
   * The top-level blocks of `text` as `parse` finds them, without the tree transforms: the
   * splice checks its result against this (ADR-0052), so it must be the loader's own parser.
   */
  outline(text: string): BlockRange[] {
    return separateBlocks(this.remark.parse(text).children, text).map((node) => ({
      type: node.type,
      start: node.position?.start.offset ?? 0,
      end: node.position?.end.offset ?? 0,
      shape: blockShape(node),
      html: htmlInContainers(node as Parameters<typeof htmlInContainers>[0]),
    }));
  }

  /** mdast with the plain parser, positions stripped, for structural comparison. */
  parsePlain(text: string): unknown {
    return strip(this.plain.parse(text));
  }

  /** Converts one (transformed) mdast block into a ProseMirror block node. Throws on unknown nodes. */
  toNode(block: RootContent): ProseNode {
    const state = new ParserState(this.schema);
    state.openNode(this.schema.topNodeType);
    state.next(block as never);
    const doc = state.build();
    const node = doc.firstChild;
    if (!node || doc.childCount !== 1) throw new Error(`block produced ${doc.childCount} nodes`);
    node.descendants((child, _pos, parent, index) => {
      if (!isEmptyParagraph(child) || !isContainer(parent)) return;
      this.written.add(child);
      if (index > 0) this.between.add(child);
    });
    keepCells(node);
    return node;
  }

  /** Serializes one block node with the given style; no trailing line ending. */
  /**
   * `keepRows`: the rows of a table nobody touched are written on their own lines. Not to be
   * used to judge whether the editor holds a block: those lines say nothing about it.
   */
  serialize(node: ProseNode, style: BlockStyle, keepRows = true): string {
    const state = new SerializerState(this.schema);
    state.run(
      this.schema.topNodeType.create(null, [
        this.tidied(node, { left: style.emptyLines - this.emptyLines(node) }),
      ]),
    );
    const tree = state.build() as MdastRoot;
    const same = (a: string, b: string) => mdastEqual(this.parsePlain(a), this.parsePlain(b));
    const write = (root: MdastRoot) => {
      let out = String(this.processor(style).stringify(root));
      if (out.endsWith('\n')) out = out.slice(0, -1);
      // Only the line endings remark-stringify produced change; a CRLF already inside a value stays.
      return style.eol === '\n'
        ? out
        : out.replace(/\r\n|\n/g, (m) => (m === '\n' ? style.eol : m));
    };
    // Cards in containers on their own lines, whichever way the tables beside them are written.
    const writeBlock = (keep: boolean) => {
      styleTables(tree, style, keep);
      return writeWithOrigins(tree, write, same);
    };
    if (!keepRows || !hasTable(tree)) return writeBlock(false);
    const [kept, plain] = [writeBlock(true), writeBlock(false)];
    return same(kept, plain) ? kept : plain;
  }

  /**
   * How many empty paragraphs from the file are in `node` that stood between other blocks there.
   * One that is the first thing in its item or quote is written in any case and does not count.
   */
  emptyLines(node: ProseNode): number {
    let count = 0;
    node.descendants((child) => {
      if (this.between.has(child)) count++;
    });
    return count;
  }

  /**
   * The block as it is to be written. An empty paragraph has no form in Markdown; Milkdown writes
   * `<br />`. That is right for one from the file, and for one that is all there is in an item,
   * but one the user left between other blocks goes, as it does at the top level. And a task has
   * its checkbox in front of a paragraph or not at all.
   */
  private tidied(node: ProseNode, spare: { left: number }): ProseNode {
    if (node.isLeaf || node.isTextblock) return node;
    const container = isContainer(node);
    const children: ProseNode[] = [];
    let changed = false;
    node.forEach((child, _offset, index) => {
      if (container && index > 0 && isEmptyParagraph(child) && !this.written.has(child)) {
        // Undo makes a new node of one from the file: as many as are missing may stay.
        if (spare.left <= 0) {
          changed = true;
          return;
        }
        spare.left--;
      }
      const tidy = this.tidied(child, spare);
      if (tidy !== child) changed = true;
      children.push(tidy);
    });
    const isTask = node.type.name === 'list_item' && node.attrs.checked != null;
    const paragraph = this.schema.nodes.paragraph;
    if (isTask && paragraph && children[0]?.type !== paragraph) {
      changed = true;
      children.unshift(paragraph.create());
    }
    return changed ? node.copy(Fragment.from(children)) : node;
  }

  private processor(style: BlockStyle): MdProcessor {
    const key = styleKey(style);
    let p = this.processors.get(key);
    if (!p) {
      p = unified()
        .use(remarkParse)
        .use(remarkBlocks)
        .use(remarkGfm)
        .use(remarkMath)
        .use(remarkStringify, stringifyOptions(style, this.handlers)) as unknown as MdProcessor;
      p.freeze();
      this.processors.set(key, p);
    }
    return p;
  }
}

/**
 * Makes top-level blocks stand apart: each starts where the one before it ends, or later.
 * The parser does not promise that. micromark starts a Setext heading where its content
 * starts, and that takes in the link definitions directly above it, so the heading's range
 * covers theirs. A block written from such a range writes the definitions a second time
 * (MH-31). A block that starts too early is moved to the first text after its predecessor;
 * one with no text of its own left is dropped, because its predecessor already holds it.
 * Positions are corrected in the nodes, so that slices, gaps, lines and shapes all agree.
 */
export function separateBlocks(nodes: RootContent[], text: string): RootContent[] {
  let end = 0;
  return nodes.filter((node) => {
    const position = node.position;
    if (position?.start.offset == null || position.end.offset == null) return true;
    if (position.start.offset < end) {
      const start = end + text.slice(end).search(/[^ \t\r\n]|$/);
      if (start >= position.end.offset) return false;
      const before = text.slice(position.start.offset, start).split(/\r\n|\r|\n/);
      position.start = {
        line: position.start.line + before.length - 1,
        column: (before.length === 1 ? position.start.column : 1) + (before.at(-1)?.length ?? 0),
        offset: start,
      };
    }
    end = position.end.offset;
    return true;
  });
}

const CONTAINERS = new Set(['list', 'listItem', 'blockquote', 'footnoteDefinition']);

/** Type of the last block inside a container block, however deep; the block's own type otherwise. */
function lastLeaf(node: RootContent): string {
  let current: { type: string; children?: unknown[] } = node;
  while (CONTAINERS.has(current.type) && current.children && current.children.length > 0) {
    current = current.children[current.children.length - 1] as typeof current;
  }
  return current.type;
}

function definedLabels(node: { type: string; children?: unknown[] }): string[] {
  const { identifier } = node as { identifier?: string };
  const own =
    node.type === 'definition'
      ? [identifier ?? '']
      : node.type === 'footnoteDefinition'
        ? [`^${identifier ?? ''}`]
        : [];
  if (!CONTAINERS.has(node.type)) return own;
  return own.concat((node.children ?? []).flatMap((child) => definedLabels(child as typeof node)));
}

/** Blocks that hold blocks; `table` and `tableRow` so that rows and cells count as structure. */
const BLOCK_PARENTS = new Set([...CONTAINERS, 'table', 'tableRow']);

/**
 * A fingerprint of what a block is made of below its top: the nested blocks with their
 * ranges relative to the block's start, and the values of code, HTML, math and front
 * matter. The same bytes can parse to another structure in another place (a list item
 * that nests once the list has lost its indent, a fence whose content keeps two spaces);
 * the type and the range of the top-level block do not show that, this does. Inline content
 * is left out: whether `[a]` is a link depends on definitions anywhere in the text.
 */
export function blockShape(node: RootContent): number {
  const base = node.position?.start.offset ?? 0;
  let hash = 2166136261;
  const mix = (n: number) => {
    hash = Math.imul(hash ^ n, 16777619);
  };
  const text = (value: string) => {
    for (let i = 0; i < value.length; i++) mix(value.charCodeAt(i));
    mix(-1);
  };
  const walk = (current: { type: string; children?: unknown[]; value?: unknown }) => {
    text(current.type);
    const position = (current as RootContent).position;
    mix((position?.start.offset ?? base) - base);
    mix((position?.end.offset ?? base) - base);
    if (typeof current.value === 'string') text(current.value);
    if (BLOCK_PARENTS.has(current.type)) {
      for (const child of current.children ?? []) walk(child as typeof current);
    }
  };
  walk(node);
  return hash >>> 0;
}

/** Hands the block's table style to its tables; the processors are shared between blocks. */
function styleTables(
  node: { type: string; children?: unknown[] },
  style: BlockStyle,
  keepRows: boolean,
): void {
  if (node.type === 'table') {
    const table = node as unknown as StyledTable;
    // Two tables in one quote each have their own.
    table.style = (keepRows && table.origin?.style) || style.table;
    table.keepRows = keepRows;
  } else
    for (const child of node.children ?? []) styleTables(child as typeof node, style, keepRows);
}

const hasTable = (node: { type: string; children?: unknown[] }): boolean =>
  node.type === 'table' || (node.children ?? []).some((child) => hasTable(child as typeof node));

/** Deep copy without `position`, with line endings in values normalized to `\n`. */
export function strip(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n');
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'position') continue;
      out[k] = strip(v);
    }
    return out;
  }
  return value;
}

export function mdastEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
