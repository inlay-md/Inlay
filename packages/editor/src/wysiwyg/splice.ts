// SPDX-License-Identifier: Apache-2.0
/**
 * Block-splice save (ADR-0004, ADR-0052): the live ProseMirror document is turned
 * back into text by aligning its top-level nodes with the blocks loaded from disk.
 * An unchanged node (same object, or structurally equal) contributes its original
 * slice; a changed node is serialized with the style of the block it replaces; a
 * new node gets the document style; deleted blocks vanish. Leading and trailing
 * text (usually nothing and one line ending) are kept as they were.
 *
 * A gap belongs to a pair of neighbours, not to the block after it: the original
 * text between two blocks is written again only when both still stand next to each
 * other as the same kind of block. Every other pair gets a blank line, because a
 * single line ending that separated a heading from a paragraph joins two paragraphs.
 *
 * The result is then checked: every stretch that is not byte for byte the original
 * is parsed again, and each block must come back alone, where it was written, as the
 * kind the editor shows. A block that does not is written conservatively (blank
 * lines on both sides, then serialized from its node) and checked again; what still
 * fails is reported in the result, never hidden.
 */
import type { Eol } from '@inlay-md/host-api';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { LoadedBlock, LoadedDocument, SpliceOutcome } from './loader.ts';
import { RAW_ISLAND } from './schema.ts';
import type { BlockStyle } from './style.ts';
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
const REPAIR_ROUNDS = 3;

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

/** A node that will be written, before gaps are chosen. */
interface Piece {
  index: number;
  node: ProseNode;
  original: LoadedBlock | null;
  /** Index of `original` among the loaded blocks; -1 for a new block. */
  slot: number;
  /** The node is the loaded one (identity or structural equality): its bytes are the slice. */
  kept: boolean;
  /** Serialized text of a changed or new node. */
  serialized: string | null;
  /** 0: as planned; 1: blank lines on both sides; 2: also serialized from the node. */
  repair: 0 | 1 | 2;
}

interface Assembly {
  text: string;
  /** Range of each piece's text in `text` (gap excluded). */
  from: number[];
  to: number[];
  /** Whether each piece is its original slice. */
  verbatim: boolean[];
  /** Whether the gap before each piece is the original one (for the first piece, the leading text). */
  tight: boolean[];
}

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

  // Pass 1: claim unchanged originals (identity, then structural equality), monotonically.
  const claimed: (number | null)[] = new Array(currents.length).fill(null);
  const claimedSet = new Set<number>();
  let last = -1;
  const claim = (i: number, k: number) => {
    claimed[i] = k;
    claimedSet.add(k);
    last = k;
  };
  for (const [i, node] of currents.entries()) {
    const byIdentity = identity.get(node);
    if (byIdentity !== undefined && byIdentity > last) {
      claim(i, byIdentity);
      continue;
    }
    for (let k = last + 1; k < Math.min(originals.length, last + 1 + EQ_WINDOW); k++) {
      const candidate = originals[k];
      if (candidate && !claimedSet.has(k) && node.eq(candidate.node)) {
        claim(i, k);
        break;
      }
    }
  }

  // Pass 2: decide what each node continues and serialize the changed and new ones.
  const pieces: Piece[] = [];
  let nextOriginal = 0;
  let changed = 0;
  let added = 0;
  for (const [i, node] of currents.entries()) {
    const j = claimed[i] ?? null;
    if (j !== null) {
      nextOriginal = j + 1;
      const original = originals[j] ?? null;
      pieces.push({ index: i, node, original, slot: j, kept: true, serialized: null, repair: 0 });
      continue;
    }
    // Replace the next unclaimed original (if one is left before the next claimed one).
    let original: LoadedBlock | null = null;
    let slot = -1;
    let r = nextOriginal;
    while (r < originals.length && claimedSet.has(r)) r++;
    const nextClaimed = claimed.slice(i + 1).find((c) => c !== null) ?? originals.length;
    if (r < originals.length && r < nextClaimed) {
      original = originals[r] ?? null;
      slot = r;
      nextOriginal = r + 1;
    }
    const text = serializeNode(node, original?.style ?? loaded.docStyle, serialize);
    if (text.length === 0) continue; // an empty paragraph leaves no trace
    if (original) changed++;
    else added++;
    pieces.push({ index: i, node, original, slot, kept: false, serialized: text, repair: 0 });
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
    };
  }

  const defaultGap = eol + eol;
  // Leading text without a last partial line: an indent meant for the original first block.
  const leadingLines = loaded.leading.slice(
    0,
    Math.max(loaded.leading.lastIndexOf('\n'), loaded.leading.lastIndexOf('\r')) + 1,
  );

  /** The piece stands where its original stood, as the same kind of block. */
  const continues = (p: Piece): boolean =>
    p.repair === 0 && p.original !== null && (p.kept || p.node.type === p.original.node.type);

  /** A kept block the loader has verified can be written from its node instead of its slice. */
  const canonical = (p: Piece): string | null => {
    if (!p.kept || p.repair < 2 || !p.original || p.node.type.name === RAW_ISLAND) return null;
    if (p.original.status !== 'exact' && p.original.status !== 'restyled') return null;
    p.serialized ??= serialize(p.node, p.original.style);
    return p.serialized.length > 0 ? p.serialized : null;
  };

  const assemble = (): Assembly => {
    const parts: string[] = [];
    const a: Assembly = { text: '', from: [], to: [], verbatim: [], tight: [] };
    let length = 0;
    let previous: Piece | null = null;
    for (const p of pieces) {
      let gap: string;
      let tight: boolean;
      if (!previous) {
        tight = p.slot === 0 && continues(p);
        gap = tight ? loaded.leading : leadingLines;
      } else {
        // The gap of a pair: reused only between the two blocks it separated on disk.
        tight = p.slot === previous.slot + 1 && continues(previous) && continues(p);
        gap = tight && p.original ? p.original.gapBefore : defaultGap;
      }
      const rewritten = p.kept ? canonical(p) : p.serialized;
      const text = rewritten ?? p.original?.slice ?? '';
      parts.push(gap, text);
      length += gap.length;
      a.from.push(length);
      length += text.length;
      a.to.push(length);
      a.verbatim.push(rewritten === null);
      a.tight.push(tight);
      previous = p;
    }
    parts.push(loaded.trailing);
    a.text = parts.join('');
    // A last block that ran to the end of the file (an unclosed fence) held the final line
    // ending in its slice; written another way, or followed by a new block, the file keeps one.
    if (endsWithBreak(loaded.text) && !endsWithBreak(a.text)) a.text += eol;
    return a;
  };

  /** Stretches of the latest check that the parser threw on: counted as mismatches, not repaired. */
  let unparsed = 0;

  /**
   * Parses every stretch of `a.text` that is not the original text and returns the pieces
   * that do not come back as one block in their own range (an edited island: as blocks inside
   * its range); `null` when the whole text is the original and there is nothing to parse.
   *
   * A stretch runs from the kept block before a change to the kept block after it. Both stood
   * at the top level of the original text, so the text before the stretch parses as it did,
   * and once the last block of the stretch comes back whole the text after it does too.
   */
  const check = (a: Assembly): number[] | null => {
    unparsed = 0;
    const n = pieces.length;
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

    const bad: number[] = [];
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
      matchStretch(a, start, end, bad);
      i = end + 1;
    }
    return bad;
  };

  const matchStretch = (a: Assembly, start: number, end: number, bad: number[]) => {
    const textFrom = start === 0 ? 0 : (a.from[start] ?? 0);
    const textTo = end === pieces.length - 1 ? a.text.length : (a.to[end] ?? a.text.length);
    // Front matter exists only on the first line of a file; a blank line keeps a stretch from
    // the middle of the text from being read as one.
    const pad = start === 0 ? '' : '\n';
    const base = textFrom - pad.length;
    let blocks: BlockRange[];
    try {
      blocks = loaded.outline(pad + a.text.slice(textFrom, textTo));
    } catch {
      // Saving must not depend on the check: a stretch the parser gives up on is reported.
      unparsed++;
      return;
    }
    let q = 0;
    for (let i = start; i <= end; i++) {
      const p = pieces[i];
      if (!p) continue;
      const from = (a.from[i] ?? 0) - base;
      const to = (a.to[i] ?? 0) - base;
      const block = blocks[q];
      let ok: boolean;
      if (!a.verbatim[i] && p.node.type.name === RAW_ISLAND) {
        // Source the user wrote: any number of blocks, as long as none reaches outside it.
        ok = true;
        for (let b = blocks[q]; b && b.start < to; b = blocks[++q]) {
          if (b.start < from || b.end > to) ok = false;
        }
      } else {
        const type = a.verbatim[i] ? p.original?.type : MDAST_TYPE[p.node.type.name];
        ok =
          block !== undefined &&
          block.start === from &&
          block.end === to &&
          (type === undefined || block.type === type);
        while (q < blocks.length && (blocks[q]?.start ?? to) < to) q++;
      }
      if (!ok) bad.push(i);
    }
    // Blocks after the last piece (in the trailing text) belong to nothing the editor shows.
    if (q < blocks.length && !bad.includes(end)) bad.push(end);
  };

  let assembly = assemble();
  let bad = check(assembly);
  let verdict: SpliceCheck = bad === null ? 'clean' : bad.length === 0 ? 'verified' : 'mismatch';
  if (unparsed > 0) verdict = 'mismatch';
  for (let round = 1; bad && bad.length > 0 && round <= REPAIR_ROUNDS; round++) {
    let moved = false;
    for (const i of bad) {
      const p = pieces[i];
      const level = round === 1 ? 1 : 2;
      if (p && p.repair < level) {
        p.repair = level;
        moved = true;
      }
    }
    if (!moved) break;
    assembly = assemble();
    bad = check(assembly) ?? [];
    if (bad.length === 0 && unparsed === 0) verdict = 'repaired';
  }

  const segments: Segment[] = pieces.map((p, i) => ({
    index: p.index,
    node: p.node,
    from: assembly.from[i] ?? 0,
    to: assembly.to[i] ?? 0,
    original: p.original,
    source: assembly.verbatim[i] ? 'original' : 'serialized',
  }));
  const removed = originals.length - pieces.filter((p) => p.original).length;
  return {
    text: assembly.text,
    segments,
    changed,
    added,
    removed,
    check: verdict,
    repaired: pieces.filter((p) => p.repair > 0).length,
    mismatches: (bad?.length ?? 0) + unparsed,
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
