// SPDX-License-Identifier: Apache-2.0
/**
 * Tab and Shift+Tab stay in the editor (MH-39). ProseMirror handles them where they mean
 * something (list levels, table cells, an indent); where they do not, the browser would move the
 * focus away, and what is typed next would reach nothing.
 *
 * The way out for those who work with the keyboard is the one CodeMirror has in Source mode:
 * Escape, then Tab or Shift+Tab within two seconds, moves the focus like anywhere else.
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
    if (event.key === 'Escape') leaveUntil = event.timeStamp + LEAVE_MS;
    else if (isTab(event) && event.timeStamp < leaveUntil) event.stopPropagation();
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
