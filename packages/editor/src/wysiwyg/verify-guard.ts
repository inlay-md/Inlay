// SPDX-License-Identifier: Apache-2.0
/**
 * A block pending verification is verified before its first edit (finding C10,
 * ADR-0052). The page shows a document before its blocks are verified (ADR-0032)
 * and verifies them in idle slices; a block the editor cannot hold faithfully
 * becomes an island when its turn comes. Edited before that, it would be saved
 * from its editor form, losing what that form does not hold.
 *
 * This plugin looks at every transaction that changes the document before it is
 * applied, finds the top-level blocks it touches and has the loader verify the
 * pending ones on the spot. If all are faithful the transaction goes through. If
 * one is not, the transaction is refused and the block is swapped for its island
 * in the same dispatch: the user sees the card the idle pass would have shown a
 * moment later, and edits its source instead.
 */
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, type Transaction } from '@milkdown/kit/prose/state';
import { ReplaceStep } from '@milkdown/kit/prose/transform';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { IslandSwap, LoadedDocument } from './loader.ts';

/** Transaction meta that marks an island swap: it is not an edit and is never checked. */
export const ISLAND_SWAP = 'inlayIslandSwap';

export interface VerifyGuardOptions {
  /** The document the view currently shows (it changes when the file is reloaded). */
  loaded(): LoadedDocument | null;
  /** Puts the islands into the live document (and whatever else holds the old nodes). */
  apply(view: EditorView, swaps: IslandSwap[]): void;
}

/**
 * Replaces each rejected block with its island in the live document, outside the undo
 * history. Returns whether the document changed (a block already gone is skipped).
 */
export function applyIslandSwaps(view: EditorView, swaps: readonly IslandSwap[]): boolean {
  if (swaps.length === 0) return false;
  // One walk with a map: the same block may have been refused more than once by now.
  const islands = new Map(swaps.map((swap) => [swap.from, swap.to]));
  let tr = view.state.tr;
  view.state.doc.forEach((child, offset) => {
    const to = islands.get(child);
    if (!to) return;
    tr = tr.replaceWith(tr.mapping.map(offset), tr.mapping.map(offset + child.nodeSize), to);
  });
  if (!tr.docChanged) return false;
  view.dispatch(tr.setMeta(ISLAND_SWAP, true).setMeta('addToHistory', false));
  return true;
}

/** The range a step works on in the document it applies to; the whole document when unknown. */
function stepRange(step: unknown, size: number): [number, number] {
  const s = step as { from?: unknown; to?: unknown; pos?: unknown };
  if (typeof s.from === 'number' && typeof s.to === 'number') return [s.from, s.to];
  if (typeof s.pos === 'number') return [s.pos, s.pos + 1];
  return [0, size];
}

/**
 * The top-level blocks a transaction changes, as the node objects of the documents its
 * steps apply to: a block no earlier step touched is still the loaded node, and that is
 * how the loader recognizes it. An insertion between two blocks touches neither. A block
 * that a transaction made only of deletions removes whole is left out: nothing of it is
 * written afterwards, so there is nothing to verify. A cut is not such a deletion: what it
 * removes goes to the clipboard in the editor's form and may be pasted back.
 */
export function touchedBlocks(tr: Transaction): Set<ProseNode> {
  const out = new Set<ProseNode>();
  const deletesOnly =
    tr.getMeta('uiEvent') !== 'cut' &&
    tr.steps.every((s) => s instanceof ReplaceStep && s.slice.size === 0);
  tr.steps.forEach((step, i) => {
    const doc = tr.docs[i];
    if (!doc) return;
    const [from, to] = stepRange(step, doc.content.size);
    let start = 0;
    for (let k = 0; k < doc.childCount && start <= to; k++) {
      const child = doc.child(k);
      const end = start + child.nodeSize;
      const overlaps = from < end && to > start;
      const inside = from === to && start < from && from < end;
      const removedWhole = deletesOnly && from <= start && end <= to;
      if ((overlaps || inside) && !removedWhole) out.add(child);
      start = end;
    }
  });
  return out;
}

export function verifyBeforeEdit(o: VerifyGuardOptions): Plugin {
  let refused: IslandSwap[] = [];
  let view: EditorView | null = null;
  const flush = () => {
    if (refused.length === 0 || !view) return;
    const swaps = refused;
    refused = [];
    o.apply(view, swaps);
  };
  return new Plugin({
    filterTransaction(tr) {
      if (!tr.docChanged || tr.getMeta(ISLAND_SWAP)) return true;
      const swaps = o.loaded()?.verifyNodes(() => touchedBlocks(tr)) ?? [];
      if (swaps.length === 0) return true;
      refused.push(...swaps);
      // The view update that follows a refused dispatch applies the swaps (below). A
      // transaction that was only tried with `state.apply` has no such update, and the
      // loader already counts the block as an island: the microtask covers that case.
      queueMicrotask(flush);
      return false;
    },
    view: (editorView) => {
      view = editorView;
      return {
        update: flush,
        destroy: () => {
          view = null;
        },
      };
    },
  });
}
