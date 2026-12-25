// SPDX-License-Identifier: Apache-2.0
/**
 * Backspace and Delete next to an island (finding C13, ADR-0064). ProseMirror's own commands
 * remove an atom before or after the caret at once, and with it source the user may not even
 * see. The first key selects the card instead, as it does for anything that cannot be merged
 * into text; the next one removes what is then visibly selected.
 */
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { NodeSelection, Plugin, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { RAW_ISLAND } from './schema.ts';

/** Position of the island right before (-1) or after (1) the text block with the caret at its edge. */
function islandBeside(doc: ProseNode, caret: number, side: -1 | 1): number | null {
  const $from = doc.resolve(caret);
  const { parent } = $from;
  if (!parent.isTextblock || $from.parentOffset !== (side < 0 ? 0 : parent.content.size))
    return null;
  // An empty paragraph is removed first; ProseMirror then selects the island by itself.
  if (parent.content.size === 0) return null;
  const pos = side < 0 ? $from.before() : $from.after();
  const $pos = doc.resolve(pos);
  const node = side < 0 ? $pos.nodeBefore : $pos.nodeAfter;
  if (node?.type.name !== RAW_ISLAND) return null;
  return side < 0 ? pos - node.nodeSize : pos;
}

/**
 * Where the caret is; null when something is selected. The page is asked, not the state: right
 * after an arrow key the state may be a moment behind, and the browser would then take the
 * card out itself.
 */
function caretOf(view: EditorView): number | null {
  if (!(view.state.selection instanceof TextSelection)) return null;
  const selection = view.dom.ownerDocument.getSelection();
  const node = selection?.focusNode;
  if (!selection || !node || !view.dom.contains(node)) {
    return view.state.selection.empty ? view.state.selection.head : null;
  }
  return selection.isCollapsed ? view.posAtDOM(node, selection.focusOffset) : null;
}

const SIDES: Record<string, -1 | 1> = { Backspace: -1, Delete: 1 };

export const islandKeys = () =>
  new Plugin({
    props: {
      handleKeyDown(view, event) {
        const side = SIDES[event.key];
        const caret = side ? caretOf(view) : null;
        if (!side || caret === null) return false;
        const { doc, tr } = view.state;
        const pos = islandBeside(doc, caret, side);
        if (pos === null) return false;
        view.dispatch(tr.setSelection(NodeSelection.create(doc, pos)).scrollIntoView());
        return true;
      },
    },
  });
