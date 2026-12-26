// SPDX-License-Identifier: Apache-2.0
/**
 * Where an island preview is shown (S11, ADR-0053). The editor page holds the native bridge, so
 * the markup of a document must not reach the page around its card:
 *
 * - **Names.** The browser makes elements with an `id` or `name` properties of `window` and
 *   `document`, in front of the functions that are there. It does not do so in a shadow root.
 * - **Styles.** The page's rules do not apply inside, nor would rules inside apply to the page.
 * - **Places.** Containment makes the element the frame for everything in it, `position: fixed`
 *   included, and nothing is painted beyond its edges.
 *
 * The root is open: a closed one hides the preview from tests and from developer tools, and from
 * nobody else. No script of a document runs here, and one that did could reach the page itself.
 */
import { CONTENT_CSS } from '@inlay-md/md-render';

const PREVIEW_CSS = `
:host {
  display: block;
  position: relative;
  contain: layout paint style;
  overflow: auto;
  /* The editor sets these for text that is typed; in a preview they would show the source's lines. */
  white-space: normal;
  font-variant-ligatures: normal;
  font-feature-settings: normal;
  --inlay-fg: var(--inlay-ed-fg);
  --inlay-bg: var(--inlay-ed-bg);
  --inlay-muted: var(--inlay-ed-muted);
  --inlay-border: var(--inlay-ed-border);
  --inlay-link: var(--inlay-ed-verdigris);
  --inlay-code-bg: var(--inlay-ed-code-bg);
  --inlay-quote: var(--inlay-ed-muted);
  --inlay-mark: var(--inlay-ed-match);
  --inlay-mono: "SF Mono", ui-monospace, Menlo, Monaco, monospace;
}
${CONTENT_CSS}
.inlay-preview > :first-child { margin-top: 0; }
.inlay-preview > :last-child { margin-bottom: 0; }
/* KaTeX's own styles are not in here; the MathML beside its HTML shows the same formula. */
.katex-html { display: none; }
`;

let shared: CSSStyleSheet | null = null;
function sheet(): CSSStyleSheet {
  if (!shared) {
    shared = new CSSStyleSheet();
    shared.replaceSync(PREVIEW_CSS);
  }
  return shared;
}

/** So that a card made of one very tall picture does not push the text far away. */
const MAX_OWN_HEIGHT = 400;

/**
 * A preview whose content is all positioned (a ribbon, a badge) has no height of its own, and as
 * nothing is painted outside its frame it would look empty. It gets the height its content covers,
 * with its distance to the edge it hangs on; again when a picture has loaded, which has no size
 * before, or could not be, when its text stands in.
 */
function fitPositioned(host: HTMLElement, inner: HTMLElement): void {
  const measure = () => {
    host.style.minHeight = '';
    if (host.clientHeight > 0) return;
    const boxes = [...inner.querySelectorAll('*')]
      .map((el) => el.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0);
    if (boxes.length === 0) return;
    // Without a height the upper and the lower edge are in one place.
    const edge = host.getBoundingClientRect().top;
    const top = Math.min(edge, ...boxes.map((box) => box.top));
    const bottom = Math.max(edge, ...boxes.map((box) => box.bottom));
    host.style.minHeight = `${Math.min(Math.ceil(bottom - top), MAX_OWN_HEIGHT)}px`;
  };
  const fit = () => {
    // The page is shorter while it is measured, and at its end WebKit moves the view and leaves it.
    const scroller = host.closest('.inlay-wysiwyg');
    const at = scroller?.scrollTop ?? 0;
    measure();
    if (scroller && scroller.scrollTop !== at) scroller.scrollTop = at;
  };
  // Tells the first size as well, once the preview is in the page.
  new ResizeObserver(fit).observe(host);
  inner.addEventListener('load', fit, true);
  inner.addEventListener('error', fit, true);
}

/** An element that shows `content` and keeps it to itself. */
export function previewRoot(content: DocumentFragment): HTMLElement {
  const host = document.createElement('div');
  host.className = 'inlay-island-preview';
  const root = host.attachShadow({ mode: 'open' });
  root.adoptedStyleSheets = [sheet()];
  const inner = document.createElement('div');
  inner.className = 'inlay-preview';
  inner.append(content);
  root.append(inner);
  fitPositioned(host, inner);
  return host;
}
