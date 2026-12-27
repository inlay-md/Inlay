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

/** Of the element that holds the shadow root; it has the focus when something in it has. */
export const PREVIEW_CLASS = 'inlay-island-preview';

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

/**
 * The text of a picture that did not load, in its place. Chromium shows it by itself, WebKit a
 * question mark. Only the preview changes: it is made from the source and never read back.
 */
function showText(picture: HTMLImageElement): void {
  const { alt } = picture;
  if (!alt.trim()) return;
  const text = document.createElement('span');
  text.className = picture.className;
  text.style.cssText = picture.style.cssText;
  text.setAttribute('role', 'img');
  text.setAttribute('aria-label', alt);
  text.textContent = alt;
  picture.replaceWith(text);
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
  // Pictures come one by one, and there may be very many: measured once for each frame.
  let due = false;
  const fitSoon = () => {
    if (due) return;
    due = true;
    requestAnimationFrame(() => {
      due = false;
      fit();
    });
  };
  // Tells the first size as well, once the preview is in the page.
  new ResizeObserver(fit).observe(host);
  inner.addEventListener('load', fitSoon, true);
  inner.addEventListener(
    'error',
    (event) => {
      if (event.target instanceof HTMLImageElement) showText(event.target);
      fitSoon();
    },
    true,
  );
}

/** Keys that write nothing by themselves. All others are cancelled, known or not. */
const HARMLESS =
  /^(?:Tab|Escape|Shift|Control|Alt|AltGraph|Meta|CapsLock|Arrow(?:Up|Down|Left|Right)|Home|End|Page(?:Up|Down)|F\d{1,2}|ContextMenu)$/;

/** With Command (or Control): shortcuts of the app, and Copy. What pastes or formats is not here. */
const COMMANDS = /^[cfhmnopqrsw,0-9]$/i;

/** What does something with the key itself. Elsewhere WebKit writes a space or a line instead. */
const USES: Record<string, string> = {
  Enter: 'a[href], button, summary, select, input, textarea',
  ' ': 'button, summary, select, input:not([type=range]), textarea',
};

const isCommand = (event: KeyboardEvent) => event.metaKey || event.ctrlKey;

/**
 * The letter of a shortcut. With Option, or on a Cyrillic or Greek keyboard, the key may have the
 * name of another sign; then its place counts, which is that of the Latin letter.
 */
const letterOf = ({ key, code, altKey }: KeyboardEvent): string =>
  !altKey && /^[!-~]$/.test(key)
    ? key
    : code.replace(/^(?:Key|Digit)(?=.$)/, '').replace('Comma', ',');

/** Undo and Redo are commands of the app and mean the document, wherever the focus is. */
const isUndo = (event: KeyboardEvent) =>
  isCommand(event) && !event.altKey && letterOf(event).toLowerCase() === 'z';

function mayPass(event: KeyboardEvent): boolean {
  const { key } = event;
  if (HARMLESS.test(key)) return true;
  if (isCommand(event)) return COMMANDS.test(letterOf(event));
  const uses = USES[key];
  const [at] = event.composedPath();
  return uses !== undefined && at instanceof Element && at.matches(uses);
}

/** Has a caret of its own, so that nothing is written elsewhere. A date or a time has none. */
const takesText = (el: Element | null) =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement &&
    /^(?:email|number|password|search|tel|text|url)$/.test(el.type));

/**
 * What is written while the focus is in a preview is not for the document around it. A click or Tab
 * does not lead there, but an assistive tool can. The caret is then still in the text, and there
 * the browser writes, with a key or without one: from dictation, the character picker, an input
 * method. So the caret is taken out of the text; the editor puts it back with the focus. WebKit
 * may bring it back by itself, which `refuseUnfocused` in `verify-guard.ts` is for.
 *
 * The keys come second: the editor must not see them, and only those pass that write nothing.
 * Tab leaves, Enter, Space and the arrows work a control that uses them, and the shortcuts of the
 * app and Undo work as everywhere. Nothing is hidden, so that a preview can be read aloud.
 */
function keepInput(host: HTMLElement, root: ShadowRoot): void {
  host.addEventListener('focusin', () => {
    if (takesText(root.activeElement)) return;
    const selection = document.getSelection();
    const editor = host.closest('.ProseMirror');
    if (selection?.anchorNode && editor?.contains(selection.anchorNode))
      selection.removeAllRanges();
  });
  for (const type of ['keydown', 'keypress', 'keyup'] as const)
    host.addEventListener(type, (event) => {
      if (isUndo(event)) return;
      event.stopPropagation();
      if (!mayPass(event)) event.preventDefault();
    });
  // Not `drop`, and these only from a control that has the focus: what is dropped or pasted on a
  // card with the focus in the text is for the document.
  for (const type of ['paste', 'cut'] as const)
    host.addEventListener(type, (event) => {
      if (!root.activeElement) return;
      event.stopPropagation();
      event.preventDefault();
    });
}

/**
 * Links are opened by the host, as everywhere in the editor: the page holds text that may not be
 * saved, and no link may replace it. With the mouse a click opens the source of the card instead.
 */
function keepLinks(root: ShadowRoot, open: (url: string) => void): void {
  for (const type of ['click', 'auxclick'] as const)
    root.addEventListener(type, (event) => {
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      // The right button is for the menu.
      if (!link || (event as MouseEvent).button === 2) return;
      event.preventDefault();
      const address = link.getAttribute('href') ?? link.getAttribute('xlink:href') ?? '';
      if (/^(?:https?|mailto):/i.test(address.trim())) open(address.trim());
    });
}

/** An element that shows `content` and keeps it to itself. `open` is for the links in it. */
export function previewRoot(content: DocumentFragment, open: (url: string) => void): HTMLElement {
  const host = document.createElement('div');
  host.className = PREVIEW_CLASS;
  const root = host.attachShadow({ mode: 'open' });
  root.adoptedStyleSheets = [sheet()];
  const inner = document.createElement('div');
  inner.className = 'inlay-preview';
  inner.append(content);
  root.append(inner);
  fitPositioned(host, inner);
  keepInput(host, root);
  keepLinks(root, open);
  return host;
}
