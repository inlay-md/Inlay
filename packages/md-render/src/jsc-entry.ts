// SPDX-License-Identifier: Apache-2.0
// Entry for the JavaScriptCore IIFE. Everything exported here becomes a
// property of the global `InlayRender`. No DOM APIs may be used at render time.
// Code is highlighted synchronously with the bundled grammar set (ADR-0006).
import { HIGHLIGHT_MS, timeLimit } from './highlight.ts';
import { createBundledHighlighter } from './highlight-bundled.ts';
import { render as baseRender, MD_RENDER_VERSION } from './index.ts';
import type { RenderOptions, RenderResult } from './types.ts';

export const version = MD_RENDER_VERSION;
export { BUNDLED_LANGUAGE_IDS as languages } from './highlight-bundled.ts';
export { THEME_CSS as themeCSS } from './theme.ts';

export interface BundleOptions extends RenderOptions {
  /** Milliseconds for colouring code, 0 for no limit. Default: `HIGHLIGHT_MS`. */
  highlightMs?: number;
}

export function render(markdown: string, options: BundleOptions = {}): RenderResult {
  const { highlightMs = HIGHLIGHT_MS, ...rest } = options;
  rest.highlighter ??= createBundledHighlighter();
  if (highlightMs > 0) rest.stopHighlighting ??= timeLimit(highlightMs);
  return baseRender(markdown, rest);
}
