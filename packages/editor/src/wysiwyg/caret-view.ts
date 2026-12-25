// SPDX-License-Identifier: Apache-2.0
/**
 * Keeps the caret on the screen after the editor has placed it (MH-39). Scrolling to it once is
 * not enough: code editors and previews near the viewport mount a moment later and push it down
 * by hundreds of pixels. So the pane follows the caret while the layout settles, until the user
 * does anything.
 */
import { EditorView as CodeMirror } from '@codemirror/view';
import type { EditorView } from '@milkdown/kit/prose/view';

/** How long the layout may take to settle; blocks mount within a few frames. */
const SETTLE_MS = 1000;
/** Room kept between the caret and the edge of the pane. */
const MARGIN = 24;

/** Top and bottom of the caret in the viewport; in a code block, of its line in the code. */
function caretBox(view: EditorView): { top: number; bottom: number } {
  const { $head } = view.state.selection;
  if ($head.parent.type.name === 'code_block') {
    const dom = view.nodeDOM($head.before()) as HTMLElement | null;
    const editor = dom?.querySelector<HTMLElement>('.cm-editor');
    const code = editor ? CodeMirror.findFromDOM(editor) : null;
    if (code) {
      // The line may be outside what CodeMirror has rendered: its height map knows it anyway.
      const line = code.lineBlockAt(Math.min($head.parentOffset, code.state.doc.length));
      const top = code.documentTop + line.top;
      return { top, bottom: top + line.height };
    }
  }
  return view.coordsAtPos(view.state.selection.from);
}

export interface CaretFollower {
  /** Scrolls the caret into the pane now, and again while the layout around it changes. */
  follow(): void;
  stop(): void;
}

export function caretFollower(view: EditorView, pane: () => HTMLElement): CaretFollower {
  let end: (() => void) | null = null;
  const reveal = () => {
    const scroller = pane();
    if (scroller.clientHeight === 0) return; // not shown
    const box = scroller.getBoundingClientRect();
    const caret = caretBox(view);
    const margin = Math.min(MARGIN, box.height / 4);
    if (caret.bottom > box.bottom - margin)
      scroller.scrollTop += caret.bottom - box.bottom + margin;
    else if (caret.top < box.top + margin) scroller.scrollTop -= box.top + margin - caret.top;
  };
  const stop = () => {
    end?.();
    end = null;
  };
  return {
    stop,
    follow() {
      stop();
      reveal();
      const observer = new ResizeObserver(reveal);
      observer.observe(view.dom);
      const timer = setTimeout(stop, SETTLE_MS);
      const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
      for (const type of inputs)
        window.addEventListener(type, stop, { capture: true, passive: true });
      end = () => {
        observer.disconnect();
        clearTimeout(timer);
        for (const type of inputs) window.removeEventListener(type, stop, { capture: true });
      };
    },
  };
}
