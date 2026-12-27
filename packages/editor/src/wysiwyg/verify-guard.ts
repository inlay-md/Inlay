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
import { NodeSelection, Plugin, type Transaction } from '@milkdown/kit/prose/state';
import { ReplaceStep } from '@milkdown/kit/prose/transform';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { IslandSwap, LoadedDocument } from './loader.ts';
import { PREVIEW_CLASS } from './preview-root.ts';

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
 *
 * When that takes a block the selection is in, further keys must change nothing: whoever
 * types a word sends the next key a moment later. Left alone, ProseMirror maps the caret into
 * the next paragraph, or selects the island, which the next key replaces. So the island is
 * selected, to show where the text was meant for, and the editor gives up the focus. That also
 * ends a composition. A click, or opening the island's source, is what continues the edit.
 */
export function applyIslandSwaps(view: EditorView, swaps: readonly IslandSwap[]): boolean {
  if (swaps.length === 0) return false;
  // One walk with a map: the same block may have been refused more than once by now.
  const islands = new Map(swaps.map((swap) => [swap.from, swap.to]));
  const { from, to } = view.state.selection;
  const focused = focusInside(view);
  let selected = -1;
  let tr = view.state.tr;
  view.state.doc.forEach((child, offset) => {
    const island = islands.get(child);
    if (!island) return;
    const start = tr.mapping.map(offset);
    tr = tr.replaceWith(start, tr.mapping.map(offset + child.nodeSize), island);
    if (selected < 0 && from < offset + child.nodeSize && to > offset) selected = start;
  });
  if (!tr.docChanged) return false;
  const interrupts = focused !== null && selected >= 0;
  if (interrupts) tr = tr.setSelection(NodeSelection.create(tr.doc, selected));
  view.dispatch(tr.setMeta(ISLAND_SWAP, true).setMeta('addToHistory', false));
  if (interrupts) releaseInput(view);
  return true;
}

/**
 * Takes the keyboard away from the editor. Giving up the focus is not enough: browsers insert
 * typed and composed text at the DOM selection as long as that is in editable content.
 */
function releaseInput(view: EditorView): void {
  // The element that had the focus may be gone with the block (the CodeMirror in a code block).
  focusInside(view)?.blur();
  releaseCaret(view);
}

function releaseCaret(view: EditorView): void {
  const selection = view.dom.ownerDocument.getSelection();
  if (selection?.anchorNode && view.dom.contains(selection.anchorNode)) selection.removeAllRanges();
}

/** The focused element when it is the editor or something in it. */
function focusInside(view: EditorView): HTMLElement | null {
  const active = view.root.activeElement;
  return active instanceof HTMLElement && view.dom.contains(active) ? active : null;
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
      // Dictation and the character picker insert without a key press, and WebKit may put its
      // text cursor back into the editor after `releaseInput`: without the focus nothing is
      // typed here. (A composition cannot be cancelled; giving up the focus ends it.)
      // The same holds while a control in a preview has it (`preview-root.ts`), which keeps it.
      const refuseUnfocused = (event: InputEvent) => {
        const focused = focusInside(editorView);
        const inPreview = focused?.classList.contains(PREVIEW_CLASS) ?? false;
        if (focused && !inPreview) return;
        // Undo from the menu is sent to what has the focus, and means the document.
        if (inPreview && event.inputType.startsWith('history')) return;
        event.preventDefault();
        if (inPreview) releaseCaret(editorView);
        else releaseInput(editorView);
      };
      editorView.dom.addEventListener('beforeinput', refuseUnfocused, true);
      return {
        update: flush,
        destroy: () => {
          editorView.dom.removeEventListener('beforeinput', refuseUnfocused, true);
          view = null;
        },
      };
    },
  });
}
