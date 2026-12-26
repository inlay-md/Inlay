// SPDX-License-Identifier: Apache-2.0
/**
 * Which declarations of a `style` attribute an island preview keeps (ADR-0053). There is no CSS
 * parser here, and none is needed: only what is plainly one of the properties below, with a value
 * of plain parts, is written out again. Whatever could be read in two ways (escapes, comments,
 * strings and brackets that do not end) is left out, so the browser cannot read more into the
 * result than was looked at here.
 */

/** Text, boxes, tables, flex, grid and SVG. Not here: what reaches beyond the element's own box. */
const PROPERTIES = new RegExp(
  `^(?:--[\\w-]+|${[
    'accent-color',
    'align-(?:content|items|self)',
    'aspect-ratio',
    'background(?:-(?:attachment|blend-mode|clip|color|image|origin|position|repeat|size))?',
    'border(?:-[a-z-]+)?',
    '(?:top|right|bottom|left)',
    'inset(?:-[a-z-]+)?',
    'position',
    'z-index',
    'box-(?:shadow|sizing|decoration-break)',
    '(?:-webkit-)?box-(?:orient|flex|align|pack)',
    'break-(?:after|before|inside)',
    'caption-side',
    'clear',
    'clip-(?:path|rule)',
    'color(?:-scheme|-interpolation(?:-filters)?)?',
    'column(?:s|-[a-z-]+)?',
    'cursor',
    'direction',
    'display',
    'dominant-baseline',
    'alignment-baseline',
    'baseline-shift',
    'empty-cells',
    'fill(?:-opacity|-rule)?',
    'filter',
    'flex(?:-(?:basis|direction|flow|grow|shrink|wrap))?',
    'float',
    'flood-(?:color|opacity)',
    'font(?:-[a-z-]+)?',
    '(?:row-|column-)?gap',
    'grid(?:-[a-z-]+)?',
    '(?:min-|max-)?(?:width|height|inline-size|block-size)',
    'hyphens',
    'image-rendering',
    'isolation',
    'justify-(?:content|items|self)',
    'letter-spacing',
    'line-(?:break|height|clamp)',
    '-webkit-line-clamp',
    'list-style(?:-(?:image|position|type))?',
    'margin(?:-[a-z-]+)?',
    'marker(?:-(?:start|mid|end))?',
    '(?:-webkit-)?mask(?:-[a-z-]+)?',
    'mix-blend-mode',
    'object-(?:fit|position)',
    'opacity',
    'order',
    'orphans',
    'outline(?:-(?:color|offset|style|width))?',
    'overflow(?:-(?:wrap|x|y))?',
    'padding(?:-[a-z-]+)?',
    'paint-order',
    'place-(?:content|items|self)',
    'pointer-events',
    'quotes',
    'rotate',
    'scale',
    'translate',
    'shape-rendering',
    'stop-(?:color|opacity)',
    'stroke(?:-[a-z-]+)?',
    'tab-size',
    'table-layout',
    'text-(?:align|align-last|anchor|decoration|decoration-[a-z-]+|emphasis|indent|justify|orientation|overflow|rendering|shadow|transform|underline-offset|wrap)',
    'transform(?:-(?:box|origin|style))?',
    'unicode-bidi',
    'vector-effect',
    'vertical-align',
    'visibility',
    'white-space',
    'widows',
    'word-(?:break|spacing|wrap)',
    'writing-mode',
  ].join('|')})$`,
);

/** Functions that compute, colour or draw. None of them loads anything, but for `url`. */
const FUNCTIONS = new RegExp(
  `^(?:${[
    'calc|min|max|clamp|var|abs|sign|round|mod|rem|sqrt|pow',
    'rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark',
    '(?:repeating-)?(?:linear|radial|conic)-gradient',
    'matrix(?:3d)?|perspective|(?:rotate|scale|translate)(?:3d|x|y|z)?|skew[xy]?',
    'blur|brightness|contrast|drop-shadow|grayscale|hue-rotate|invert|opacity|saturate|sepia',
    'repeat|minmax|fit-content|circle|ellipse|inset|polygon|path|url',
  ].join('|')})$`,
);

/** The name of a part of the same document, as it stands in `url(#…)`. */
const PART = '[^\\s"\'()[\\]{}<>/:;\\\\]+';
/** A part of the same document, or a picture that is written out in the text. */
const ADDRESS = new RegExp(
  `^url\\(\\s*(["']?)(?:#${PART}|data:image/[a-z0-9.+-]+[;,][^\\s"'()[\\]\\\\]*)\\1\\s*\\)`,
  'i',
);
/** One of the browser's own pointers. A picture would be drawn beside the card as well. */
const POINTER = /^[a-z-]+(?:\s*!important)?$/;
const IN_FLOW = /^(?:static|relative|absolute)(?:\s*!important)?$/;

/** The style with nothing but the declarations a preview may have; null when none is left. */
export function previewStyle(style: string): string | null {
  const parts = declarations(style);
  const kept = parts.filter(isPlain);
  // Unchanged in the ordinary case: byte for byte what was written.
  if (kept.length === parts.length) return style;
  return kept.length > 0 ? kept.map((one) => one.trim()).join('; ') : null;
}

/** Splits at the semicolons that are neither in a string nor in brackets. */
function declarations(style: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote = '';
  let depth = 0;
  for (let i = 0; i <= style.length; i++) {
    const c = style[i];
    if (c === undefined || (c === ';' && !quote && depth === 0)) {
      const one = style.slice(start, i);
      if (one.trim()) out.push(one);
      start = i + 1;
    } else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
  }
  return out;
}

function isPlain(declaration: string): boolean {
  if (/[\\{}<>@]|\/\*|\*\//.test(declaration)) return false;
  const colon = declaration.indexOf(':');
  if (colon < 0) return false;
  const property = declaration.slice(0, colon).trim();
  const name = property.startsWith('--') ? property : property.toLowerCase();
  if (!PROPERTIES.test(name)) return false;
  const value = declaration
    .slice(colon + 1)
    .trim()
    .toLowerCase();
  if (name === 'position') return IN_FLOW.test(value);
  if (name === 'cursor') return POINTER.test(value);
  return isPlainValue(value);
}

function isPlainValue(value: string): boolean {
  const open: string[] = [];
  let i = 0;
  while (i < value.length) {
    const rest = value.slice(i);
    // A string ends on its line; otherwise the browser would end it there.
    const text = /^(?:"[^"\n\r\f]*"|'[^'\n\r\f]*')/.exec(rest);
    const call = /^[\w-]+(?=\()/.exec(rest);
    const word = /^[\w-]+/.exec(rest);
    const c = value[i] ?? '';
    if (text) i += text[0].length;
    else if (call) {
      if (!FUNCTIONS.test(call[0])) return false;
      const address = call[0] === 'url' ? ADDRESS.exec(rest) : null;
      if (call[0] === 'url' && !address) return false;
      if (address) i += address[0].length;
      else i += call[0].length;
    } else if (word) i += word[0].length;
    // A semicolon here would end the declaration for the browser: the brackets misled the split.
    else if (c === '"' || c === "'" || c === ';') return false;
    else {
      if (c === '(') open.push(')');
      else if (c === '[') open.push(']');
      else if ((c === ')' || c === ']') && open.pop() !== c) return false;
      i++;
    }
  }
  return open.length === 0;
}

/** `url(#…)` with another name for the part it refers to. */
export function renameParts(value: string, rename: (id: string) => string): string {
  return value.replace(
    new RegExp(`(url\\(\\s*["']?#)(${PART})`, 'gi'),
    (_all, before: string, id: string) => before + rename(id),
  );
}

/** Whether an SVG attribute such as `fill` paints with parts of the same document only. */
export function paintsWithOwnParts(value: string): boolean {
  if (/[\\]|\/\*/.test(value)) return false;
  const own = new RegExp(`url\\(\\s*(["']?)#${PART}\\1\\s*\\)`, 'gi');
  const rest = value.replace(own, '');
  return !/(?:url|src|image|image-set|element|cross-fade)\s*\(/i.test(rest);
}
