// SPDX-License-Identifier: Apache-2.0
/**
 * Block-splice save (ADR-0004, ADR-0052): the live ProseMirror document is turned
 * back into text by aligning its top-level nodes with the blocks loaded from disk.
 * An unchanged node (same object, or structurally equal) contributes its original
 * slice; a changed node is serialized with the style of the block it replaces, and
 * what the edit left alone keeps its bytes there too (`kept-bytes.ts`); a
 * new node gets the document style; deleted blocks vanish. Leading and trailing
 * text (usually nothing and one line ending) are kept as they were.
 *
 * A gap belongs to a pair of neighbours, not to the block after it: the original
 * text between two blocks is written again only when both still stand next to each
 * other as the same kind of block. Every other pair gets a blank line, because a
 * single line ending that separated a heading from a paragraph joins two paragraphs.
 * One part of a gap is not the pair's: its last partial line is the first-line
 * indent of the block after it (remark starts a block after up to three spaces), and
 * a block written from its slice gets that indent back.
 *
 * The result is then checked: every stretch that is not byte for byte the original
 * is parsed again, and each block must come back alone, where it was written, as the
 * type the editor shows; a block written from its slice must also have the inner
 * block structure it had at load. A block that fails is written conservatively
 * (blank lines towards its changed neighbours, then without its first-line indent,
 * then serialized from its node) and checked again; a repair that does not help is
 * taken back, and what still fails is reported in the result, never hidden.
 *
 * Why parsing stretches is enough: a kept block stood at the top level of the
 * original text, so the text before a stretch parses as it did, and once the last
 * block of a stretch comes back whole the text after it does too. The exception is
 * a first line `---`: a later `---` line anywhere closes it as front matter, and
 * without one this parser reads the rest of the text differently. So a rule that
 * comes to stand first is written `***`, and when the original or the new text opens
 * with such a line outside closed front matter, the whole text is parsed after any
 * change. So it is when a drawing that was not closed on disk is closed by a `</svg>`
 * in another block: it takes in all between them (ADR-0078).
 *
 * The check runs on the save path, so it is bounded. Inside a stretch, a boundary
 * that nothing can cross (`sealedAfter`) cuts it into runs that are parsed apart; a
 * run of kept slices with their original gaps is not parsed at all; outlines are
 * remembered between splices; and a run larger than `MAX_STRETCH` is not parsed and
 * is reported as `unchecked`.
 */
import type { Eol } from '@inlay-md/host-api';
import { findDrawings } from '@inlay-md/md-render';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { definitionsOf, keepBytes, labelsIn, MAX_MERGE } from './kept-bytes.ts';
import type { LoadedBlock, LoadedDocument, SpliceOutcome } from './loader.ts';
import { holdsOnlyItsIslands, isDrawing } from './nested-html.ts';
import { RAW_INLINE_ISLAND, RAW_ISLAND } from './schema.ts';
import { type BlockStyle, ownIndent, partialLine } from './style.ts';
import type { BlockRange } from './transformer.ts';

export interface Segment {
  /** Index of the node among the document's top-level children. */
  index: number;
  node: ProseNode;
  /** UTF-16 range of the block's text in the spliced output (gap excluded). */
  from: number;
  to: number;
  /** The loaded block this node continues, if any. */
  original: LoadedBlock | null;
  source: 'original' | 'serialized';
}

export type SpliceCheck = SpliceOutcome['check'];

export interface SpliceResult extends SpliceOutcome {
  text: string;
  segments: Segment[];
  changed: number;
  added: number;
  removed: number;
}

export type Serializer = (node: ProseNode, style: BlockStyle) => string;

/** Window of originals searched for a structurally equal node after identity fails. */
const EQ_WINDOW = 4;

/** Rounds of conservative rewriting before a mismatch is reported as it stands. */
const REPAIR_ROUNDS = 6;

/**
 * Longest stretch (UTF-16 units) the check parses. The splice runs on the save path, where
 * native waits three seconds for the text; a megabyte of list items takes longer than that.
 */
export const MAX_STRETCH = 256 * 1024;

/** Characters of stretch text whose outlines are remembered per loaded document. */
const CACHE_CHARS = 1024 * 1024;

/** mdast type a serialized node must parse back to; a node not listed is checked by range only. */
const MDAST_TYPE: Record<string, string> = {
  paragraph: 'paragraph',
  heading: 'heading',
  blockquote: 'blockquote',
  code_block: 'code',
  hr: 'thematicBreak',
  bullet_list: 'list',
  ordered_list: 'list',
  table: 'table',
  math_block: 'math',
  definition: 'definition',
};

/** Types a blank line always ends: nothing written after one can become part of such a block. */
const ENDS_AT_BLANK_LINE = new Set([
  'paragraph',
  'heading',
  'thematicBreak',
  'table',
  'definition',
  'blockquote',
  'yaml',
]);

/** Two line breaks; a lone CR is one only when no LF follows, or one CRLF would count as two. */
const BLANK_LINE = /(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))/;
/** A first line that opens front matter, and a later line that closes it. */
const FENCE_FIRST = /^---[ \t]*(?:\r\n|\n|\r|$)/;
const FENCE_LATER = /(?:\r\n|\n|\r)---[ \t]*(?:\r\n|\n|\r|$)/;
const FENCED_CODE = /^(?:`{3,}|~{3,})/;
/** A line that is a list item when a list stands before it, whatever it was where it stood. */
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r|\n|$)/;

/** A node that will be written, before gaps are chosen. */
interface Piece {
  index: number;
  node: ProseNode;
  original: LoadedBlock | null;
  /** Index of `original` among the loaded blocks; -1 for a new block. */
  slot: number;
  /**
   * The node is the loaded one (identity, wherever it stands now, or structural equality in its
   * place): its bytes are the slice.
   */
  kept: boolean;
  /** Text of a changed or new node. */
  serialized: string | null;
  /** The same as the editor writes it, without the bytes it kept from disk: for a repair. */
  plain: string | null;
  /** mdast type the piece must parse back to; undefined when only its range is checked. */
  type: string | undefined;
  /** Island source the user wrote: any number of blocks, as long as none reaches outside it. */
  free: boolean;
  /**
   * 0: as planned; 1: blank lines towards changed neighbours; 2: a kept block also without
   * its first-line indent (same bytes; the structure check says whether it still means the
   * same); 3: a kept block serialized from its node.
   */
  repair: 0 | 1 | 2 | 3;
}

interface Assembly {
  text: string;
  /** Per piece: the gap written before it, its text and the text's range in `text`. */
  gaps: string[];
  texts: string[];
  from: number[];
  to: number[];
  /** Length of the last partial line of each gap: the indent in front of the piece. */
  indent: number[];
  /** Whether each piece is its original slice, with the gap or indent that goes with it. */
  verbatim: boolean[];
  /** Whether each piece has the bytes of its original slice, however it came to be written. */
  same: boolean[];
  /** Whether the gap before each piece is the original one (for the first piece, the leading text). */
  tight: boolean[];
}

/** Pieces `start` to `end` of an assembly: suspects with a kept neighbour on each side. */
interface Stretch {
  start: number;
  end: number;
  bad: number;
}

interface Verdict {
  /** Pieces that do not come back as written. */
  bad: number[];
  stretches: Stretch[];
  /** Stretches that were not parsed: too large, or the parser threw. */
  unchecked: number;
}

interface OutlineCache {
  map: Map<string, BlockRange[]>;
  chars: number;
}
const caches = new WeakMap<LoadedDocument, OutlineCache>();

/** `loaded.outline(text)`, remembered: most stretches are the same from one splice to the next. */
function outlineOf(loaded: LoadedDocument, text: string): BlockRange[] {
  let cache = caches.get(loaded);
  if (!cache) {
    cache = { map: new Map(), chars: 0 };
    caches.set(loaded, cache);
  }
  const hit = cache.map.get(text);
  if (hit) {
    cache.map.delete(text);
    cache.map.set(text, hit);
    return hit;
  }
  const blocks = loaded.outline(text);
  cache.map.set(text, blocks);
  cache.chars += text.length;
  for (const key of cache.map.keys()) {
    if (cache.chars <= CACHE_CHARS || cache.map.size === 1) break;
    cache.map.delete(key);
    cache.chars -= key.length;
  }
  return blocks;
}

/**
 * Gives the further lines of a serialized block the indent its first line gets from the gap.
 * Only where it means something: a list measures its items from the marker, and a fence takes
 * its own indent off every line of the code. Elsewhere the lines stay as they were serialized.
 */
function indentLines(text: string, type: string | undefined, indent: string): string {
  if (!/^ {1,3}$/.test(indent)) return text;
  const measured =
    type === 'list' ||
    type === 'footnoteDefinition' ||
    type === 'math' ||
    (type === 'code' && FENCED_CODE.test(text));
  return measured ? text.replace(/(?:\r\n|\n|\r(?!\n))(?=[^\r\n])/g, `$&${indent}`) : text;
}

/**
 * Whether the block's own bytes can be merged into its text. Not a table, which keeps its rows and
 * its look in its own way (`table-rows.ts`); not where lines carry an indent that is no part of
 * the block's text: indented code, and what `indentLines` is for.
 */
function mergeable({ type, slice, gapBefore }: LoadedBlock, text: string): boolean {
  if (type === 'table' || (type === 'code' && !FENCED_CODE.test(slice))) return false;
  return indentLines(text, type, partialLine(gapBefore)) === text;
}

/** Marks the longest strictly increasing run of the numbers in `values` (null: not part of it). */
export function longestRun(values: readonly (number | null)[]): boolean[] {
  /** `tails[n]`: index of the smallest value that ends a run of n + 1. */
  const tails: number[] = [];
  const previous: number[] = new Array(values.length).fill(-1);
  for (const [i, value] of values.entries()) {
    if (value === null) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((values[tails[middle] ?? 0] ?? 0) < value) low = middle + 1;
      else high = middle;
    }
    previous[i] = low > 0 ? (tails[low - 1] ?? -1) : -1;
    tails[low] = i;
  }
  const run: boolean[] = new Array(values.length).fill(false);
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i] ?? -1) run[i] = true;
  return run;
}

/**
 * What `keepBytes` made of a node. The loaded text stays the base for as long as the document is
 * open, so every block edited since then comes again with each splice; nodes never change.
 */
const merged = new WeakMap<ProseNode, { original: LoadedBlock; context: string; text: string }>();

export function spliceDocument(
  doc: ProseNode,
  loaded: LoadedDocument,
  serialize: Serializer,
  eol: Eol = loaded.eol,
): SpliceResult {
  const originals = loaded.blocks;
  const identity = new Map<ProseNode, number>();
  originals.forEach((b, i) => {
    identity.set(b.node, i);
    // A block verification has just made an island may still be its old node in `doc`.
    if (b.replaced) identity.set(b.replaced, i);
  });
  const currents: ProseNode[] = [];
  doc.forEach((child) => {
    currents.push(child);
  });

  // Pass 1: a loaded node is its block wherever it stands now. Those still in their original
  // order (the longest such run) are the frame: a node between two of them can only continue a
  // block that stood between the same two. A moved or inserted block displaces no other.
  const home = currents.map((node) => identity.get(node) ?? null);
  const taken = new Set<number>(home.filter((k) => k !== null));
  const frame = longestRun(home);
  /** Per node: the originals a changed or equal node may continue, `from` included, `to` not. */
  const between: { from: number; to: number }[] = new Array(currents.length);
  let bound = originals.length;
  for (let i = currents.length - 1; i >= 0; i--) {
    between[i] = { from: 0, to: bound };
    if (frame[i]) bound = home[i] ?? bound;
  }
  bound = 0;
  for (const [i, node] of currents.entries()) {
    const range = between[i];
    if (!range) continue;
    range.from = bound;
    if (home[i] === null) {
      // Changed and changed back, or loaded again: an equal block in the same place.
      const end = Math.min(range.to, bound + EQ_WINDOW);
      for (let k = bound; k < end; k++) {
        const candidate = originals[k];
        // Equal in the editor's form only: what a block not verified yet holds beyond that is
        // not in a node the user made.
        if (taken.has(k) || candidate?.status === 'pending' || !candidate?.node.eq(node)) continue;
        home[i] = k;
        taken.add(k);
        bound = k + 1;
        break;
      }
    } else if (frame[i]) bound = (home[i] ?? 0) + 1;
  }

  // Pass 2: decide what each node continues and serialize the changed and new ones.
  const pieces: Piece[] = [];
  /** Per changed or new node: the next unclaimed original before the next claimed one, if any. */
  const continued: (number | null)[] = home.map(() => null);
  let nextOriginal = 0;
  for (const [i] of currents.entries()) {
    if (home[i] !== null) continue;
    const { from, to } = between[i] ?? { from: 0, to: 0 };
    let r = Math.max(from, nextOriginal);
    while (r < to && taken.has(r)) r++;
    if (r >= to) continue;
    continued[i] = r;
    nextOriginal = r + 1;
  }
  const claimed = new Set<number | null>([...taken, ...continued]);
  const gone = originals.flatMap((block, k) => (claimed.has(k) ? [] : [{ block, k }]));
  /**
   * A block edited and moved over its neighbour continues nothing where it stands. It is written
   * in the style of the nearest block of its kind that is gone from its place.
   */
  const displaced = (i: number, node: ProseNode): LoadedBlock | undefined => {
    const kind = MDAST_TYPE[node.type.name];
    const distance = (k: number) => Math.abs(k - (between[i]?.from ?? 0));
    return gone
      .filter(({ block }) => block.type === kind)
      .reduce<{ block: LoadedBlock; k: number } | null>(
        (best, one) => (best && distance(best.k) <= distance(one.k) ? best : one),
        null,
      )?.block;
  };
  let changed = 0;
  let added = 0;
  for (const [i, node] of currents.entries()) {
    const j = home[i] ?? null;
    if (j !== null) {
      const original = originals[j] ?? null;
      pieces.push({
        index: i,
        node,
        original,
        slot: j,
        kept: true,
        serialized: null,
        plain: null,
        type: original?.type,
        free: false,
        repair: 0,
      });
      continue;
    }
    const slot = continued[i] ?? -1;
    const original = originals[slot] ?? null;
    const gone = original ? null : displaced(i, node);
    // Its look, not the empty lines it had.
    const style = original?.style ?? (gone ? { ...gone.style, emptyLines: 0 } : loaded.docStyle);
    let text = serializeNode(node, style, serialize);
    const isCard = node.type.name === RAW_ISLAND;
    // The source of a card starts behind the indent its first line had, which the other lines
    // still count on. A gap that is taken over may bring one of its own.
    if (isCard && !(original && ownIndent(original.gapBefore)))
      text = String(node.attrs.indent ?? '') + text;
    if (text.length === 0) continue; // an empty paragraph leaves no trace
    if (original) changed++;
    else added++;
    // Island source that is not a loaded block's is the user's: checked by range only.
    const free = isCard;
    pieces.push({
      index: i,
      node,
      original,
      slot,
      kept: false,
      serialized: text,
      plain: text,
      type: free ? undefined : MDAST_TYPE[node.type.name],
      free,
      repair: 0,
    });
  }

  // What an edit left alone keeps its bytes. After all is written, because a definition that came
  // with the same edit counts too.
  let definitions: string | null = null;
  let budget = MAX_MERGE;
  for (const p of pieces) {
    // The source of a card is written as it is.
    if (p.plain === null || p.free || p.original?.status !== 'restyled') continue;
    const { plain, original } = p;
    if (!mergeable(original, plain)) continue;
    let context = '';
    if (original.slice.includes('[') || plain.includes('[')) {
      definitions ??= definitionsOf([
        ...loaded.labels,
        ...pieces.flatMap((other) => (other.plain === null ? [] : labelsIn(other.plain))),
      ]);
      context = definitions;
    }
    const known = merged.get(p.node);
    if (known?.original === original && known.context === context) {
      p.serialized = known.text;
      continue;
    }
    // What does not fit is written as the editor writes it, and is looked at in the next splice. The
    // editor makes one with the next change, not with a save alone (`layoutFor` in `editor.ts`). A new
    // definition changes the context, so every edited block with a `[` comes here again.
    const cost = Math.max(original.slice.length, plain.length) + context.length;
    if (cost > budget) continue;
    budget -= cost;
    try {
      const before = serialize(original.node, original.style);
      const text = keepBytes(original.slice, before, plain, (a, b) =>
        loaded.meansTheSame(context + a, context + b),
      );
      merged.set(p.node, { original, context, text });
      p.serialized = text;
    } catch {
      // The parser and the serializer throw on a few forms neither expects. No save stops for it.
      merged.set(p.node, { original, context, text: plain });
    }
  }

  if (pieces.length === 0) {
    return {
      text: originals.length === 0 ? loaded.text : '',
      segments: [],
      changed,
      added,
      removed: originals.length,
      check: 'clean',
      repaired: 0,
      mismatches: 0,
      unchecked: 0,
    };
  }

  const n = pieces.length;
  const defaultGap = eol + eol;
  /** The text opens with a line `---` that is a rule, not front matter. */
  const opensWithRule = FENCE_FIRST.test(loaded.text) && originals[0]?.type !== 'yaml';
  // Leading text without its last partial line, which is the original first block's indent.
  const leadingLines = loaded.leading.slice(
    0,
    loaded.leading.length - partialLine(loaded.leading).length,
  );

  /** The node is the kind of block its original was (kept, or changed in place). */
  const sameKind = (p: Piece): boolean =>
    p.original !== null && (p.kept || p.node.type === p.original.node.type);

  /** A kept block the loader has verified can be written from its node instead of its slice. */
  const canonical = (p: Piece): string | null => {
    if (!p.kept || p.repair < 3 || !p.original || p.node.type.name === RAW_ISLAND) return null;
    if (p.original.status !== 'exact' && p.original.status !== 'restyled') return null;
    p.serialized ??= serialize(p.node, p.original.style);
    return p.serialized.length > 0 ? p.serialized : null;
  };

  const assemble = (): Assembly => {
    const parts: string[] = [];
    const a: Assembly = {
      text: '',
      gaps: [],
      texts: [],
      from: [],
      to: [],
      indent: [],
      verbatim: [],
      same: [],
      tight: [],
    };
    let length = 0;
    let previous: Piece | null = null;
    let previousVerbatim = false;
    for (const p of pieces) {
      const rewritten = p.kept ? canonical(p) : p.repair > 0 && p.plain ? p.plain : p.serialized;
      let verbatim = rewritten === null;
      let text = rewritten ?? p.original?.slice ?? '';
      // The gap of a pair is reused only between the two blocks it separated on disk: both
      // written from their slices, or both still the same kind of block and not under repair.
      const tight: boolean = previous
        ? p.slot === previous.slot + 1 &&
          ((verbatim && previousVerbatim) ||
            (sameKind(p) && sameKind(previous) && p.repair === 0 && previous.repair === 0))
        : p.slot === 0 && (verbatim || (sameKind(p) && p.repair === 0));
      let gap: string;
      if (tight) gap = p.original?.gapBefore ?? '';
      else {
        gap = previous ? defaultGap : leadingLines;
        // The indent a slice was cut from goes with it wherever it is written, unless a repair
        // found it in the way (two spaces put a paragraph inside the list item typed above it).
        // A list takes in what is indented further than its marker, so one that replaces an
        // indented block stands where that block stood.
        const keepsIndent = verbatim || p.type === 'list';
        if (keepsIndent && p.original && p.repair < 2) gap += ownIndent(p.original.gapBefore);
      }
      if (!p.kept) text = indentLines(text, p.type, partialLine(gap));
      // Below a first line `---`, another one would make all between them front matter.
      if (opensWithRule && !p.kept && p.type === 'thematicBreak' && FENCE_FIRST.test(text)) {
        text = '***';
      }
      // A rule on the first line would open front matter unless it stood there on disk.
      if (
        !previous &&
        gap === '' &&
        !(p.slot === 0 && verbatim) &&
        p.node.type.name === 'hr' &&
        FENCE_FIRST.test(text)
      ) {
        text = '***';
        verbatim = false;
      }
      parts.push(gap, text);
      length += gap.length;
      a.gaps.push(gap);
      a.texts.push(text);
      a.indent.push(partialLine(gap).length);
      a.from.push(length);
      length += text.length;
      a.to.push(length);
      a.verbatim.push(verbatim);
      a.same.push(p.kept && text === p.original?.slice);
      a.tight.push(tight);
      previous = p;
      previousVerbatim = verbatim;
    }
    parts.push(loaded.trailing);
    a.text = parts.join('');
    // A last block that ran to the end of the file (an unclosed fence) held the final line
    // ending in its slice; written another way, or followed by a new block, the file keeps one.
    if (endsWithBreak(loaded.text) && !endsWithBreak(a.text)) a.text += eol;
    return a;
  };

  /**
   * A list or footnote whose last block a blank line does not end: a fence or an HTML block
   * left open in the last item takes in the blank lines after it.
   */
  const openEnded = (a: Assembly, i: number): boolean => {
    const p = pieces[i];
    if (!p || (p.type !== 'list' && p.type !== 'footnoteDefinition')) return false;
    if (a.verbatim[i]) return !ENDS_AT_BLANK_LINE.has(p.original?.tail ?? '');
    // Written by the serializer, which closes fences; raw HTML it can only pass on.
    let leaf = p.node;
    while (leaf.lastChild) leaf = leaf.lastChild;
    return leaf.type.name === RAW_INLINE_ISLAND || leaf.type.name === RAW_ISLAND;
  };

  /**
   * Nothing written after piece `i` and the gap that follows it can become part of it, and
   * the next piece starts a block of its own whatever stands before: the two can be parsed
   * apart, and a block kept from its slice on such a boundary need not be parsed at all.
   */
  const sealedAfter = (a: Assembly, i: number): boolean => {
    const p = pieces[i];
    const next = pieces[i + 1];
    if (!p || !next || p.free || p.type === undefined) return false;
    if (!BLANK_LINE.test(a.gaps[i + 1] ?? '')) return false;
    if (ENDS_AT_BLANK_LINE.has(p.type)) return true;
    const text = a.texts[i] ?? '';
    if (p.type === 'math' || p.type === 'html' || (p.type === 'code' && FENCED_CODE.test(text))) {
      // Closed for certain when another block followed it on disk, or when the serializer
      // wrote it; an island written from its node may be the unclosed last block, moved.
      return a.verbatim[i] ? p.slot !== originals.length - 1 : p.node.type.name !== RAW_ISLAND;
    }
    if (p.type === 'list' || p.type === 'code' || p.type === 'footnoteDefinition') {
      // These take in indented text after a blank line, and a list takes in another list.
      if (p.type !== 'code' && openEnded(a, i)) return false;
      const after = a.texts[i + 1] ?? '';
      return (
        next.type !== undefined &&
        next.type !== 'list' &&
        a.indent[i + 1] === 0 &&
        !/^[ \t]/.test(after) &&
        !LIST_MARKER.test(after)
      );
    }
    return false;
  };

  /** Whether a drawing begins in one piece, at the start of a line, and ends in another. */
  const drawnAcross = (a: Assembly): boolean => {
    let i = 0;
    for (const [start, { end, alone }] of [...findDrawings(a.text)].sort(([x], [y]) => x - y)) {
      while (i < n - 1 && (a.to[i] ?? 0) <= start) i++;
      if (!alone || end <= (a.to[i] ?? 0)) continue;
      let line = start;
      while (a.text[line - 1] === ' ') line--;
      if (line === 0 || /[\r\n]/.test(a.text[line - 1] ?? '')) return true;
    }
    return false;
  };

  /**
   * Parses every stretch of `a.text` that is not the original text and collects the pieces
   * that do not come back as one block in their own range (an edited island: as blocks inside
   * its range); `null` when the whole text is the original and there is nothing to parse.
   */
  const check = (a: Assembly): Verdict | null => {
    const suspect: boolean[] = new Array(n).fill(false);
    for (let i = 0; i < n; i++) {
      if (!a.verbatim[i]) suspect[i] = true;
      if (!a.tight[i]) {
        suspect[i] = true;
        if (i > 0) suspect[i - 1] = true;
      }
    }
    // The trailing text now follows another block than it did.
    if (pieces[n - 1]?.slot !== originals.length - 1) suspect[n - 1] = true;
    if (!suspect.includes(true)) return null;

    const verdict: Verdict = { bad: [], stretches: [], unchecked: 0 };
    // A first line `---` reaches as far as the next `---` line, or to the end of the text.
    // It is enough that anything changed: a new block below such a line is read in its light.
    const reachesFar =
      opensWithRule ||
      (FENCE_FIRST.test(a.text) && !FENCE_LATER.test(a.texts[0] ?? '')) ||
      drawnAcross(a);
    if (reachesFar) {
      const before = verdict.bad.length;
      matchRun(a, 0, n - 1, verdict, true);
      verdict.stretches.push({ start: 0, end: n - 1, bad: verdict.bad.length - before });
      return verdict;
    }
    let i = 0;
    while (i < n) {
      if (!suspect[i]) {
        i++;
        continue;
      }
      let end = i;
      // Take in the kept neighbour after the run, and the next run if it starts right there.
      while (end + 1 < n && (suspect[end + 1] || suspect[end + 2])) end++;
      if (end + 1 < n) end++;
      const start = Math.max(0, i - 1);
      const before = verdict.bad.length;
      // Parse the stretch in the runs its sealed boundaries cut it into.
      let runStart = start;
      for (let k = start; k <= end; k++) {
        if (k < end && !sealedAfter(a, k)) continue;
        matchRun(a, runStart, k, verdict);
        runStart = k + 1;
      }
      verdict.stretches.push({ start, end, bad: verdict.bad.length - before });
      i = end + 1;
    }
    return verdict;
  };

  /**
   * A run of kept slices with their original gaps between them parses as it did on disk,
   * provided its first block did not lean on the block before it there: it still follows
   * that block, or a blank line (or the start of the text) stood before it, and that block
   * was not indented code.
   */
  const asOnDisk = (a: Assembly, start: number, end: number): boolean => {
    const first = pieces[start];
    if (!a.tight[start] && first) {
      const gapBefore = first.original?.gapBefore ?? '';
      if (first.slot !== 0 && !BLANK_LINE.test(gapBefore)) return false;
      // Written without the indent it had (a repair step), it may read differently.
      if (a.indent[start] !== partialLine(gapBefore).length) return false;
      // Indented code takes in indented code below it, blank line or not.
      const before = originals[first.slot - 1];
      if (before?.type === 'code' && !FENCED_CODE.test(before.slice)) return false;
    }
    for (let i = start; i <= end; i++) {
      if (!a.verbatim[i] || (i > start && !a.tight[i])) return false;
      // Front matter is front matter on the first line only.
      if (pieces[i]?.type === 'yaml' && !(i === 0 && a.tight[0])) return false;
    }
    if (end < n - 1) return true;
    // The trailing text: blank lines, which an open-ended last block would take in.
    const last = pieces[end];
    return (
      loaded.trailing.trim() === '' && (last?.slot === originals.length - 1 || !openEnded(a, end))
    );
  };

  const matchRun = (a: Assembly, start: number, end: number, verdict: Verdict, always = false) => {
    if (!always && asOnDisk(a, start, end)) return;
    // The run starts at the beginning of its first block's line, indent included.
    const textFrom = start === 0 ? 0 : (a.from[start] ?? 0) - (a.indent[start] ?? 0);
    const textTo = end === n - 1 ? a.text.length : (a.to[end] ?? a.text.length);
    if (textTo - textFrom > MAX_STRETCH) {
      verdict.unchecked++;
      return;
    }
    // Front matter exists only on the first line of a file; a blank line keeps a run from
    // the middle of the text from being read as one.
    const pad = start === 0 ? '' : '\n';
    const base = textFrom - pad.length;
    let blocks: BlockRange[];
    try {
      blocks = outlineOf(loaded, pad + a.text.slice(textFrom, textTo));
    } catch {
      // Saving must not depend on the check: a run the parser gives up on is reported.
      verdict.unchecked++;
      return;
    }
    let q = 0;
    let lastBad = false;
    for (let i = start; i <= end; i++) {
      const p = pieces[i];
      if (!p) continue;
      const from = (a.from[i] ?? 0) - base;
      const to = (a.to[i] ?? 0) - base;
      const block = blocks[q];
      let ok: boolean;
      if (p.free) {
        // Front matter is front matter on the first line only; a copy of its card is not.
        ok = i === 0 || p.node.attrs.kind !== 'frontmatter';
        for (let b = blocks[q]; b && b.start < to; b = blocks[++q]) {
          if (b.start < from || b.end > to) ok = false;
        }
      } else {
        // A paragraph with nothing in it but a drawing becomes a block of HTML when the text beside
        // or below it goes: the same drawing, and a card when the file is opened again.
        const drawing =
          p.type === 'paragraph' && block?.type === 'html' && isDrawing(a.texts[i] ?? '');
        // A piece written `***` instead of its slice is still the rule it was.
        ok =
          block !== undefined &&
          block.start === from &&
          block.end === to &&
          (drawing ||
            ((p.type === undefined || block.type === p.type) &&
              (a.verbatim[i] || holdsOnlyItsIslands(p.node, block.html)) &&
              // The same bytes must also be the same blocks inside.
              (!a.same[i] || block.shape === p.original?.shape)));
        while (q < blocks.length && (blocks[q]?.start ?? to) < to) q++;
      }
      if (!ok) verdict.bad.push(i);
      lastBad = !ok;
    }
    // Blocks after the last piece (in the trailing text) belong to nothing the editor shows.
    if (q < blocks.length && !lastBad) verdict.bad.push(end);
  };

  /** Takes a kept block one repair step further; false when no step is left that changes it. */
  const escalate = (p: Piece | undefined): boolean => {
    if (!p?.kept || !p.original) return false;
    if (p.repair < 2) {
      p.repair = 2;
      if (ownIndent(p.original.gapBefore) !== '') return true;
    }
    if (p.repair < 3) {
      p.repair = 3;
      return canonical(p) !== null;
    }
    return false;
  };

  let assembly = assemble();
  let verdict = check(assembly);
  for (let round = 1; verdict && verdict.bad.length > 0 && round <= REPAIR_ROUNDS; round++) {
    let moved = false;
    let k = 0;
    for (const stretch of verdict.stretches) {
      const bad = verdict.bad.slice(k, k + stretch.bad);
      k += stretch.bad;
      if (round === 1) {
        for (const i of bad) {
          const p = pieces[i];
          if (p && p.repair < 1) {
            p.repair = 1;
            moved = true;
          }
        }
        continue;
      }
      // One block of a stretch at a time, the first that a further step can change: what
      // takes blocks in stands before them, and the blocks after it are often whole again.
      if (bad.some((i) => escalate(pieces[i]))) moved = true;
    }
    if (!moved) break;
    assembly = assemble();
    verdict = check(assembly);
  }
  if (verdict && verdict.bad.length > 0 && pieces.some((p) => p.repair > 0)) {
    // A repair that did not help is taken back: where the result still does not parse to the
    // live blocks, it is at least what the pair rule wrote, with no untouched block rewritten.
    for (const stretch of verdict.stretches) {
      if (stretch.bad === 0) continue;
      for (let i = stretch.start; i <= stretch.end; i++) {
        const p = pieces[i];
        if (!p) continue;
        p.repair = 0;
        // Nor with the bytes kept from disk, which may be what is wrong.
        p.serialized = p.plain;
      }
    }
    assembly = assemble();
    verdict = check(assembly);
  }

  const repaired = pieces.filter((p) => p.repair > 0).length;
  const mismatches = verdict?.bad.length ?? 0;
  const unchecked = verdict?.unchecked ?? 0;
  const outcome: SpliceCheck =
    verdict === null
      ? 'clean'
      : mismatches > 0
        ? 'mismatch'
        : unchecked > 0
          ? 'unchecked'
          : repaired > 0
            ? 'repaired'
            : 'verified';
  const final = assembly;
  const segments: Segment[] = pieces.map((p, i) => ({
    index: p.index,
    node: p.node,
    from: final.from[i] ?? 0,
    to: final.to[i] ?? 0,
    original: p.original,
    source: final.verbatim[i] ? 'original' : 'serialized',
  }));
  const removed =
    originals.length - new Set(pieces.filter((p) => p.original).map((p) => p.slot)).size;
  return {
    text: final.text,
    segments,
    changed,
    added,
    removed,
    check: outcome,
    repaired,
    mismatches,
    unchecked,
  };
}

function endsWithBreak(text: string): boolean {
  const c = text.charCodeAt(text.length - 1);
  return c === 10 || c === 13;
}

function serializeNode(node: ProseNode, style: BlockStyle, serialize: Serializer): string {
  if (node.type.name === RAW_ISLAND) return String(node.attrs.source ?? '');
  return serialize(node, style);
}

/** 1-based line (remark numbering) of a UTF-16 offset in `text`. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) line++;
    else if (c === 13) {
      line++;
      if (text.charCodeAt(i + 1) === 10) i++;
    }
  }
  return line;
}

/** UTF-16 offset of the start of a 1-based source line (clamped to the text). */
export function offsetOfLine(text: string, line: number): number {
  if (line <= 1) return 0;
  let current = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      current++;
      if (current === line) return i + 1;
    }
  }
  return text.length;
}
