// SPDX-License-Identifier: Apache-2.0
/**
 * Shiki adapter. The browser (read-view) builds a core highlighter and loads
 * grammars lazily; the JavaScriptCore bundle uses `createHighlighterCoreSync`
 * over a curated grammar set (see highlight-bundled.ts). Both go through the
 * JavaScript regex engine with a conservative target (ADR-0006).
 */
import { createHighlighterCoreSync, type HighlighterCore, hastToHtml } from '@shikijs/core';
import {
  createJavaScriptRegexEngine,
  defaultJavaScriptRegexConstructor,
} from '@shikijs/engine-javascript';
import type { LanguageRegistration, ThemeRegistrationAny } from '@shikijs/types';
import type { Element, Root } from 'hast';
import { toString as hastText } from 'hast-util-to-string';
import { visit } from 'unist-util-visit';
import type { CodeHighlighter, Stop } from './types.ts';

export type { CodeHighlighter };

export const SHIKI_THEMES = { light: 'github-light', dark: 'github-dark' } as const;

const TARGET = 'ES2018';

/**
 * Expressions of Shiki's grammars that can match the same text in many ways, and try them all when
 * the match fails in the end: the time doubles with every character or two, so 60 characters are
 * enough to stop the page for good. No limit on the length helps. Each is written here so that
 * there is one way left; it matches the same.
 */
const REPAIRS: readonly (readonly [RegExp, string])[] = [
  // C++, between any two words: comments, spaces, or nothing where a word begins or ends, which
  // is spelled in six ways (`x &&&&…`). The tokenizer writes U+FFFF for the A of `\A` below the
  // first line.
  [
    /\(\?<=\\W\)\|\(\?=\\W\)\|\^\|\\n\?\$\|\\([A\uffff])\|\\Z\)/g,
    '(?=(?<=\\W)|(?=\\W)|^|$$|\\$1|\\Z)|\\n$$)',
  ],
  // CSS and SCSS: an escape takes up to six hex digits, which are also letters of the name. Not
  // where it stands alone in a lookbehind, which would no longer be a valid one.
  [/(?<!\\\*\/\|)\\\\\(\?:\\h\{1,6\}\|\.\)/g, '\\\\(?:\\h{6}|\\h{1,5}(?!\\h)|[^\\h\\n])'],
  // CSS and SCSS: `[\w[^\x00-\x7F]]` becomes two alternatives in JavaScript, and a letter that
  // is not ASCII is in both. A Chinese name is enough.
  [/\\w(?=[^[\]]*\[\^\\x00-\\x7F\]\])/g, '0-9A-Z_a-z'],
  // Go, the fields of a struct on one line: all that is optional here is covered by the last part.
  [
    /\(\(\?:\\s\*\(\?:\(\?:\\w\+,\\s\*\)\+(?:\{0,1\}|\?)\\w\+\\s\+\)\?.{0,80}?\)\+(?:\{0,1\}|\?)\[\^"\/`\\s\]\+;\?\)\+\)/g,
    '([^"/`]*[^"/`\\s])',
  ],
  // C#, the name of a type: in each part a space can belong to what is before it or after it.
  // `int * * *`, `a[ , , ]`:
  [/\(\?:\\s\*(\\\*|,)\\s\*\)\*/g, '(?:\\s*(?:$1\\s*)+)?'],
  // `int [] []`, with the brackets as the line above leaves them:
  [
    /\(\?:\\s\*\\\[(\(\?:\\s\*\(\?:,\\s\*\)\+\)\?)]\\s\*\\\?\?\\s\*\)\*/g,
    '(?:\\s*(?:\\[$1](?:\\s*\\?)?\\s*)+)?',
  ],
  // Parentheses and angle brackets inside each other. JavaScript has no recursion, so the engine
  // writes a few levels out and leaves an empty alternative in the last one. As "one or more" that
  // is a second way for each `(a)` there; "any number, but not closed at once" has one.
  [/\\\((\((?:\?:)?\[\^\(\)\]\|\\g<tuple>\))\+\\\)/g, '\\((?!\\))$1*\\)'],
  [/<(\((?:\?:)?\[\^<>\]\|\\g<type_\w+>\))\+>/g, '<(?!>)$1*>'],
  // `((a, b) c, (d, e))`:
  [/\[\^\(\)\]\|\\g<tuple>/g, '[^()\\s]|\\s(?!\\s*\\()|\\g<tuple>'],
  // `A<B<c> , D<e> >`:
  [/\[\^<>\]\|\\g<(type_\w+)>/g, '[^<>\\s]|\\s(?!\\s*<)|\\g<$1>(?!\\s)'],
  // `a . b . c`, where a name takes the spaces behind it, and `a <b>`:
  [
    /\)\?\)\(\?:\\s\*\\\.\\s\*\\g<name_and_type_args>\)\*/g,
    ')?)(?:\\.\\s*\\g<name_and_type_args>)*',
  ],
  [/\\s\*\(\?<type_args>\\s\*<(.*?)>\\s\*\)\?/g, '(?:(?<type_args>\\s*<$1>\\s*)|\\s*)'],
];
export const repaired = (pattern: string): string =>
  REPAIRS.reduce((text, [expression, by]) => text.replace(expression, by), pattern);

/** The block being coloured. Colouring is synchronous, so there is never more than one. */
let current: { stop: Stop; stopped: boolean } | null = null;

/**
 * Asks before each match whether to stop. If so, nothing matches any more and the tokenizer runs
 * through the rest of the block. Throwing would not do: the engine takes an error for an
 * expression it cannot handle and goes on with the next one.
 */
function stoppable(expression: RegExp): RegExp {
  const { exec } = expression;
  expression.exec = function (this: RegExp, text: string) {
    if (current) {
      current.stopped ||= current.stop();
      if (current.stopped) return null;
    }
    return exec.call(this, text);
  };
  return expression;
}

/** Oniguruma → JavaScript regex translation, shared by every build so output is identical. */
export const ENGINE_OPTIONS = {
  target: TARGET,
  forgiving: true,
  regexConstructor: (pattern: string) =>
    stoppable(defaultJavaScriptRegexConstructor(repaired(pattern), { target: TARGET })),
} as const;

/**
 * Milliseconds for the code of a document, in the Read view and in the bundle (ADR-0070). Ordinary
 * code that fills the limits below takes up to 2.2 s in JavaScriptCore. Without JIT, as we expect
 * in Quick Look, it takes up to ten times as long: the end of very long code stays plain there, and
 * on a slow or busy Mac that of a document of 10,000 lines.
 */
export const HIGHLIGHT_MS = 5_000;

/** A stop by the clock. The time starts with the first question, so with the first block. */
export function timeLimit(ms: number): Stop {
  let end: number | null = null;
  return () => {
    const now = Date.now();
    end ??= now + ms;
    return now > end;
  };
}

/**
 * These limits depend on the text and not on the clock (ADR-0068), so what they leave plain is the
 * same everywhere. The clock comes in only at `HIGHLIGHT_MS`, for very long or hostile code.
 * Shiki's own guard gives up on a line after 500 ms: on a busy machine it hits ordinary lines, so a
 * document comes out in other colours, and inside a single match it does not help at all.
 *
 * Many grammars have expressions whose time grows with the square of a line's length or faster.
 * The slowest line of 300 characters we know takes 5 s in JavaScriptCore, in both themes together,
 * and about 30 s without JIT (JavaScript, `a = ({x}`, then spaces); ordinary code of that length
 * takes a few milliseconds.
 */
export const MAX_LINE = 300;
/** The work of a line is the square of its length. A block with more than this stays plain. */
export const MAX_BLOCK_WORK = 10_000_000;
/** And so do the block that would take a document over this and all after it. */
export const MAX_DOCUMENT_WORK = 20_000_000;

/** Counts the work of a document. Every place that colours one asks it, block by block, in order. */
export interface HighlightBudget {
  /** Whether a block in a language the highlighter knows is still coloured. */
  take(code: string): boolean;
  /** For `highlight`. */
  readonly stop: Stop | undefined;
}

export function highlightBudget(stop?: Stop): HighlightBudget {
  let work = 0;
  return {
    stop,
    take(code) {
      if (stop?.()) return false;
      const cost = highlightWork(code);
      // Plain in any case, so it costs nothing.
      if (cost > MAX_BLOCK_WORK) return false;
      work += cost;
      return work <= MAX_DOCUMENT_WORK;
    },
  };
}

/** An estimate of the work to colour `code`; lines that stay plain are free. */
export function highlightWork(code: string): number {
  let work = 0;
  for (const line of code.split(/\r?\n/)) if (line.length <= MAX_LINE) work += line.length ** 2;
  return work;
}

/** Aliases Shiki's grammars do not declare themselves. */
export const EXTRA_ALIASES: Readonly<Record<string, string>> = {
  golang: 'go',
  'c++': 'cpp',
  h: 'c',
  hpp: 'cpp',
  cc: 'cpp',
  mjs: 'javascript',
  cjs: 'javascript',
  mts: 'typescript',
  cts: 'typescript',
  node: 'javascript',
  yml: 'yaml',
  console: 'shellscript',
  shell: 'shellscript',
  'shell-script': 'shellscript',
  text: 'txt',
  plaintext: 'txt',
  plain: 'txt',
};

export function resolveLanguageId(lang: string, loaded: readonly string[]): string | null {
  const id = lang.toLowerCase();
  if (loaded.includes(id)) return id;
  const alias = EXTRA_ALIASES[id];
  if (alias && loaded.includes(alias)) return alias;
  return null;
}

/** Wraps a Shiki core highlighter as md-render's `CodeHighlighter`. */
export function shikiHighlighter(core: HighlighterCore): CodeHighlighter {
  const resolve = (lang: string) => resolveLanguageId(lang, core.getLoadedLanguages());
  return {
    supports: (lang) => resolve(lang) !== null,
    highlight: (code, lang, stop) => {
      const id = resolve(lang);
      if (!id || highlightWork(code) > MAX_BLOCK_WORK) return null;
      const block = stop ? { stop, stopped: false } : null;
      current = block;
      try {
        const root = core.codeToHast(code, {
          lang: id,
          themes: SHIKI_THEMES,
          defaultColor: false,
          cssVariablePrefix: '--shiki-',
          tokenizeTimeLimit: 0,
          tokenizeMaxLineLength: MAX_LINE + 1,
        }) as Root;
        // Coloured in part it would look as if its end were one long string or comment.
        return block?.stopped ? null : root;
      } finally {
        current = null;
      }
    },
  };
}

export function createSyncHighlighter(
  langs: LanguageRegistration[][],
  themes: ThemeRegistrationAny[],
): CodeHighlighter {
  const core = createHighlighterCoreSync({
    themes,
    langs,
    engine: createJavaScriptRegexEngine(ENGINE_OPTIONS),
  });
  return shikiHighlighter(core);
}

function languageOf(code: Element): string | null {
  const cls = code.properties.className;
  const classes = Array.isArray(cls) ? cls.map(String) : [];
  for (const c of classes) {
    if (c.startsWith('language-')) {
      const lang = c.slice('language-'.length);
      if (lang && lang !== 'math' && lang !== 'mermaid') return lang;
    }
  }
  return null;
}

/** Shiki's `<pre>` for a code string, or null when the language is not loaded. */
export function highlightedPre(
  highlighter: CodeHighlighter,
  code: string,
  lang: string,
  stop?: Stop,
): Element | null {
  const root = highlighter.highlight(code, lang, stop);
  const pre = root?.children.find((c): c is Element => c.type === 'element' && c.tagName === 'pre');
  if (!pre) return null;
  pre.properties.dataLang = lang;
  return pre;
}

/** HTML string variant used by read-view to upgrade already-painted code blocks in place. */
export function highlightToHtml(
  highlighter: CodeHighlighter,
  code: string,
  lang: string,
  stop?: Stop,
): string | null {
  const pre = highlightedPre(highlighter, code, lang, stop);
  return pre ? hastToHtml(pre) : null;
}

/** rehype plugin: replaces `<pre><code class="language-x">` with Shiki output for loaded languages. */
export function rehypeHighlight(highlighter: CodeHighlighter | undefined, stop?: Stop) {
  return (tree: Root) => {
    if (!highlighter) return;
    const budget = highlightBudget(stop);
    visit(tree, 'element', (node, index, parent) => {
      if (!parent || index === undefined || node.tagName !== 'pre' || node.children.length !== 1)
        return;
      const code = node.children[0];
      if (code?.type !== 'element' || code.tagName !== 'code') return;
      const lang = languageOf(code);
      if (!lang || !highlighter.supports(lang)) return;
      const text = hastText(code).replace(/\n$/, '');
      if (!budget.take(text)) return;
      const pre = highlightedPre(highlighter, text, lang, budget.stop);
      if (!pre) return;
      const range = node.properties.dataSourceLine;
      if (range !== undefined) pre.properties.dataSourceLine = range;
      parent.children[index] = pre;
    });
  };
}
