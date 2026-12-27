// SPDX-License-Identifier: Apache-2.0
/**
 * Loads a document into WYSIWYG blocks (ADR-0004, ADR-0032). Every top-level block
 * becomes a ProseMirror node right away; its round trip mdast → ProseMirror →
 * Markdown is then verified with its sniffed style, eagerly or in idle chunks:
 *
 * - `exact`: the serialization reproduces the slice byte for byte;
 * - `restyled`: the bytes differ (padding, escapes, autolink brackets) but the
 *   plain parser produces the same mdast, so the block is lossless in structure
 *   and is edited in place; saving an *unchanged* block still writes its original
 *   slice, only an edited one takes the canonical form;
 * - `island`: raw HTML, front matter, directives, or anything that fails both
 *   checks — a `raw_island` atom holding the exact slice.
 *
 * Byte identity never depends on verification (an unchanged block always saves
 * as its slice), which is what lets a 10k-line document open before its blocks
 * are verified; only a `mismatch` island arrives late, as a node swap.
 */
import type { Eol } from '@inlay-md/host-api';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { type IslandKind, islandKind, RAW_INLINE_ISLAND, RAW_ISLAND } from './schema.ts';
import {
  type BlockStyle,
  documentStyle,
  ownIndent,
  sniffBlockStyle,
  styleVariants,
} from './style.ts';
import {
  type BlockRange,
  type BlockTransformer,
  mdastEqual,
  type RawBlock,
} from './transformer.ts';

export type BlockStatus = 'pending' | 'exact' | 'restyled' | 'island';

export interface LoadedBlock {
  node: ProseNode;
  /** mdast type the parser gave the block (`paragraph`, `html`, `yaml`, …). */
  type: string;
  /** mdast type of the block's last leaf (a list ending in a fence has `code`). */
  tail: string;
  /** Fingerprint of the block's inner block structure as parsed at load (`blockShape`). */
  shape: number;
  slice: string;
  start: number;
  end: number;
  line: number;
  /** Text between the previous block (or the document start) and this one. */
  gapBefore: string;
  style: BlockStyle;
  status: BlockStatus;
  kind: IslandKind | null;
  /**
   * The node this block had before verification made it an island. Until the live document
   * has taken the swap it still holds this node, and the splice must write the slice for it.
   */
  replaced?: ProseNode;
}

/**
 * How the latest splice stood up to the parser (ADR-0052): `clean` is the original text
 * (nothing to parse), `verified` parsed to the live blocks at once, `repaired` did after
 * some blocks were written conservatively, `unchecked` has a stretch that was not parsed
 * (too large, or the parser failed), `mismatch` does not parse to the live blocks.
 */
export interface SpliceOutcome {
  check: 'clean' | 'verified' | 'repaired' | 'unchecked' | 'mismatch';
  /** Blocks written conservatively because the first result did not parse to the live blocks. */
  repaired: number;
  /** Blocks that still do not parse the way the editor shows them. */
  mismatches: number;
  /** Stretches of the text that were not parsed. */
  unchecked: number;
}

export interface LoadStats {
  blocks: number;
  exact: number;
  restyled: number;
  islands: number;
  inlineIslands: number;
  /** Blocks whose round trip has not been verified yet. */
  pending: number;
  /** islands / blocks, 0 for an empty document. */
  islandRatio: number;
  loadMs: number;
  verifyMs: number;
  /** Outcome of the latest splice of this document; `clean` until one differs from the text. */
  splice: SpliceOutcome;
}

/** A block whose verification failed after load: the page swaps `from` for `to` in the live document. */
export interface IslandSwap {
  index: number;
  from: ProseNode;
  to: ProseNode;
}

export interface LoadedDocument {
  text: string;
  eol: Eol;
  doc: ProseNode;
  blocks: LoadedBlock[];
  /** Text before the first block (usually empty) and after the last (usually one line ending). */
  leading: string;
  trailing: string;
  docStyle: BlockStyle;
  /** Labels of all links and footnotes the text defines; a footnote's begins with `^`. */
  labels: readonly string[];
  stats: LoadStats;
  /**
   * Verifies pending blocks in order until `budgetMs` is spent (all of them when omitted).
   * Returns the swaps the caller must apply to the live document.
   */
  verify(budgetMs?: number): IslandSwap[];
  /**
   * Verifies, out of turn, those of `nodes` that are loaded blocks still pending: a block is
   * verified before its first edit (C10). Returns the swaps the caller must apply, also for a
   * node rejected earlier that is still in the document or has come back into it (an undo).
   * `nodes` is only called while there is something to check.
   */
  verifyNodes(nodes: () => Iterable<ProseNode>): IslandSwap[];
  /** Top-level blocks of another text, by the parser that produced `blocks` (ADR-0052). */
  outline(text: string): BlockRange[];
  /** Whether two texts of a block are the same for the parser. */
  meansTheSame(a: string, b: string): boolean;
}

export interface LoadOptions {
  /** `eager` verifies every block before returning; `deferred` leaves it to `verify()`. */
  verify?: 'eager' | 'deferred';
}

const DIRECTIVE = /^[ \t]{0,3}::/;

function forcedIsland(block: RawBlock, slice: string): IslandKind | null {
  if (block.type === 'yaml') return 'frontmatter';
  if (block.type === 'html') return islandKind(slice);
  if (block.type === 'paragraph' && DIRECTIVE.test(slice)) return 'directive';
  return null;
}

function countInlineIslands(node: ProseNode): number {
  let n = 0;
  node.descendants((child) => {
    // Inline HTML, and block HTML inside a quote or an item.
    if (child.type.name === RAW_INLINE_ISLAND || child.type.name === RAW_ISLAND) n++;
    return true;
  });
  return n;
}

export function loadDocument(
  transformer: BlockTransformer,
  text: string,
  eol: Eol,
  options: LoadOptions = {},
): LoadedDocument {
  const started = performance.now();
  const schema = transformer.schema;
  const islandType = schema.nodes[RAW_ISLAND];
  if (!islandType) throw new Error('raw_island missing from the schema');
  const docStyle = documentStyle(text, eol);
  const raw = transformer.parse(text);
  const blocks: LoadedBlock[] = [];
  const stats: LoadStats = {
    blocks: raw.length,
    exact: 0,
    restyled: 0,
    islands: 0,
    inlineIslands: 0,
    pending: 0,
    islandRatio: 0,
    loadMs: 0,
    verifyMs: 0,
    splice: { check: 'clean', repaired: 0, mismatches: 0, unchecked: 0 },
  };
  let cursor = 0;

  for (const block of raw) {
    const slice = text.slice(block.start, block.end);
    const gapBefore = text.slice(cursor, block.start);
    cursor = block.end;
    const style = sniffBlockStyle(slice, docStyle, eol);
    const base = {
      type: block.type,
      tail: block.tail,
      shape: block.shape,
      slice,
      start: block.start,
      end: block.end,
      line: block.line,
      gapBefore,
      style,
    };
    const island = (kind: IslandKind): LoadedBlock => {
      stats.islands++;
      return {
        ...base,
        node: islandType.create({ source: slice, kind, indent: ownIndent(gapBefore) }),
        status: 'island',
        kind,
      };
    };
    const forced = forcedIsland(block, slice);
    if (forced) {
      blocks.push(island(forced));
      continue;
    }
    try {
      const node = transformer.toNode(block.node);
      stats.inlineIslands += countInlineIslands(node);
      stats.pending++;
      const own = { ...style, emptyLines: transformer.emptyLines(node) };
      blocks.push({ ...base, style: own, node, status: 'pending', kind: null });
    } catch {
      blocks.push(island('unsupported'));
    }
  }

  const nodes = blocks.map((b) => b.node);
  const doc =
    nodes.length > 0
      ? schema.topNodeType.create(null, nodes)
      : (schema.topNodeType.createAndFill() as ProseNode);
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  stats.islandRatio = blocks.length === 0 ? 0 : stats.islands / blocks.length;

  /**
   * Whether the editor form of a block holds all of it; null when it does not. The parser and
   * the serializer can throw on a form neither expects (an assertion on a task item whose first
   * line is empty): a block that cannot be judged has not been shown to be faithful, and it must
   * not end the verification of the blocks after it.
   */
  const judge = (block: LoadedBlock): 'exact' | 'restyled' | null => {
    try {
      for (const style of styleVariants(block.style, block.slice)) {
        if (transformer.serialize(block.node, style, false) === block.slice) {
          block.style = style;
          return 'exact';
        }
      }
      const canonical = transformer.serialize(block.node, block.style, false);
      const same = mdastEqual(
        transformer.parsePlain(block.slice),
        transformer.parsePlain(canonical),
      );
      return same ? 'restyled' : null;
    } catch {
      return null;
    }
  };

  /** Blocks that verification made islands: their old nodes must not be edited any more. */
  let rejected = 0;

  /** Verifies one block if it is still pending; the swap when it turns out to be an island. */
  const verifyAt = (index: number): IslandSwap | null => {
    const block = blocks[index];
    if (block?.status !== 'pending') return null;
    stats.pending--;
    const verdict = judge(block);
    if (verdict) {
      block.status = verdict;
      stats[verdict]++;
      return null;
    }
    const from = block.node;
    stats.inlineIslands -= countInlineIslands(from);
    block.replaced = from;
    const indent = ownIndent(block.gapBefore);
    block.node = islandType.create({ source: block.slice, kind: 'mismatch', indent });
    block.status = 'island';
    block.kind = 'mismatch';
    rejected++;
    stats.islands++;
    stats.islandRatio = stats.islands / blocks.length;
    return { index, from, to: block.node };
  };

  let next = 0;
  const verify = (budgetMs?: number): IslandSwap[] => {
    const begin = performance.now();
    const swaps: IslandSwap[] = [];
    while (next < blocks.length) {
      const swap = verifyAt(next++);
      if (swap) swaps.push(swap);
      // Checked after the block, so that every slice makes progress.
      if (budgetMs !== undefined && performance.now() - begin > budgetMs) break;
    }
    stats.verifyMs += performance.now() - begin;
    return swaps;
  };

  let indexOfNode: Map<ProseNode, number> | null = null;
  const verifyNodes = (nodes: () => Iterable<ProseNode>): IslandSwap[] => {
    if (stats.pending === 0 && rejected === 0) return [];
    const begin = performance.now();
    indexOfNode ??= new Map(blocks.map((b, i) => [b.replaced ?? b.node, i]));
    const swaps: IslandSwap[] = [];
    for (const node of nodes()) {
      const index = indexOfNode.get(node);
      const block = index === undefined ? undefined : blocks[index];
      if (index === undefined || !block) continue;
      // Rejected earlier, and still (or again, after an undo) in the document as it was.
      if (block.replaced === node) swaps.push({ index, from: node, to: block.node });
      else {
        const swap = verifyAt(index);
        if (swap) swaps.push(swap);
      }
    }
    stats.verifyMs += performance.now() - begin;
    return swaps;
  };

  const loaded: LoadedDocument = {
    text,
    eol,
    doc,
    blocks,
    leading: first ? text.slice(0, first.start) : text,
    trailing: last ? text.slice(last.end) : '',
    docStyle,
    labels: raw.flatMap((block) => block.labels),
    stats,
    verify,
    verifyNodes,
    outline: (other) => transformer.outline(other),
    meansTheSame: (a, b) => mdastEqual(transformer.parsePlain(a), transformer.parsePlain(b)),
  };
  if ((options.verify ?? 'eager') === 'eager') {
    const swaps = verify();
    if (swaps.length > 0) {
      loaded.doc = schema.topNodeType.create(
        null,
        blocks.map((b) => b.node),
      );
    }
  }
  stats.loadMs = performance.now() - started;
  return loaded;
}
