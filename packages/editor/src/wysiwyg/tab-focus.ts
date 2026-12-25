// SPDX-License-Identifier: Apache-2.0
/**
 * Tab and Shift+Tab stay in the editor (MH-39). ProseMirror handles them where they mean
 * something (list levels, table cells, an indent); where they do not, the browser would move the
 * focus away, and what is typed next would reach nothing.
 *
 * The way out for those who work with the keyboard is the one CodeMirror has in Source mode:
 * Escape, then Tab or Shift+Tab within two seconds, moves the focus like anywhere else. Only an
 * Escape that did nothing else: one that closed a menu or an island's source, or cancelled a
 * composition, was not meant for that.
 */
import type { EditorView } from '@milkdown/kit/prose/view';

const LEAVE_MS = 2000;

/** `container` holds the editor. Returns a function that removes the listeners. */
export function keepTabInside(container: HTMLElement, view: EditorView): () => void {
  let leaveUntil = 0;
  /** Keys in an editor inside a block, or on one of its buttons, are not the document's. */
  const isTab = (event: KeyboardEvent) =>
    event.key === 'Tab' && event.target === view.dom && !event.ctrlKey && !event.metaKey;
  const before = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      const free =
        // Not from an editor inside a block, which closes with it.
        event.target === view.dom &&
        // The block menu listens on the window and has already taken it. (Afterwards says
        // nothing: ProseMirror prevents the default of every Escape.)
        !event.defaultPrevented &&
        // 229: a key of an input method, in WebKit also right after the composition ended.
        !event.isComposing &&
        event.keyCode !== 229;
      leaveUntil = free ? event.timeStamp + LEAVE_MS : 0;
    } else if (isTab(event) && event.timeStamp < leaveUntil) event.stopPropagation();
    else if (event.key !== 'Shift') leaveUntil = 0;
  };
  // Runs after ProseMirror, which prevents the default when it has done something.
  const after = (event: KeyboardEvent) => {
    if (isTab(event) && view.editable) event.preventDefault();
  };
  container.addEventListener('keydown', before, true);
  container.addEventListener('keydown', after);
  return () => {
    container.removeEventListener('keydown', before, true);
    container.removeEventListener('keydown', after);
  };
}
