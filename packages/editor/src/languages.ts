// SPDX-License-Identifier: Apache-2.0
/**
 * The languages CodeMirror colours, in Source, in cards and in code blocks, made safe against text
 * that is nested thousands of levels deep (ADR-0073). Lezer calls itself for each level and runs
 * out of stack in Chromium, while a key or a paste is handled as well: what was typed was then lost
 * or landed in the wrong place. Such text is shown without colours instead.
 */
import { html } from '@codemirror/lang-html';
import {
  Language,
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
} from '@codemirror/language';
import { languages as languageData } from '@codemirror/language-data';
import {
  type Input,
  NodeType,
  Parser,
  type PartialParse,
  Tree,
  type TreeFragment,
} from '@lezer/common';

/**
 * Tags nested deeper than this get no colours. Chromium was seen to fail from 3,000 levels on and
 * never at 2,500; the engines themselves nest elements 512 deep at most.
 */
export const MAX_NESTING = 500;

/** A comment, or how a tag starts. */
const TAG = /<!--[\s\S]*?(?:-->|$)|<(\/?)([-.:A-Z_a-z\u00a1-\uffff][^\s"'<>/]*)/g;
/**
 * A piece of the rest of a tag. Read one by one: an expression that repeats a group runs out of
 * stack itself on a tag with millions of pieces.
 */
const REST = /"[^"]*"|'[^']*'|[^"'<>]+/y;
/** Tags that have no end or may do without: a long table or list of them is not deep. */
const OPEN_ENDED = new Set(
  (
    'area base br col command dd dt embed frame hr img input keygen li link menuitem meta ' +
    'optgroup option p param rp rt source tbody td tfoot th thead tr track wbr'
  ).split(' '),
);

/** Whether the tags in `text` are nested deeper than `limit`. */
export function tagsTooDeep(text: string, limit = MAX_NESTING): boolean {
  // The shortest way to write a level is `<b>`.
  if (text.length <= limit * 3) return false;
  const open: string[] = [];
  TAG.lastIndex = 0;
  for (let tag = TAG.exec(text); tag; tag = TAG.exec(text)) {
    const name = tag[2]?.toLowerCase();
    if (!name) continue;
    let last = '';
    REST.lastIndex = TAG.lastIndex;
    for (let piece = REST.exec(text); piece; piece = REST.exec(text)) {
      last = piece[0];
      TAG.lastIndex = REST.lastIndex;
    }
    if (OPEN_ENDED.has(name)) continue;
    if (tag[1]) {
      // Ends what was left open inside it too; an end without a start means nothing.
      const start = open.lastIndexOf(name);
      if (start >= 0) open.length = start;
    } else if (!last.endsWith('/') && open.push(name) > limit) return true;
  }
  return false;
}

/** The parse of a text that gets no structure, and so no colours. */
function plain(from: number, to: number): PartialParse {
  return {
    parsedPos: from,
    stoppedAt: null,
    stopAt() {},
    advance: () => new Tree(NodeType.none, [], [], to - from),
  };
}

const outOfStack = (error: unknown) =>
  error instanceof RangeError && error.message.includes('call stack');

/** A parser that gives a text without structure where `inner` would run out of stack. */
class SafeParser extends Parser {
  constructor(
    private readonly inner: Parser,
    /** For languages made of tags: the count decides, not how much stack happens to be left. */
    private readonly countTags: boolean,
  ) {
    super();
  }

  createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    const from = ranges[0]?.from ?? 0;
    const to = ranges.at(-1)?.to ?? from;
    if (this.countTags && tagsTooDeep(ranges.map((r) => input.read(r.from, r.to)).join(''))) {
      return plain(from, to);
    }
    let parse = this.inner.startParse(input, fragments, ranges);
    return {
      get parsedPos() {
        return parse.parsedPos;
      },
      get stoppedAt() {
        return parse.stoppedAt;
      },
      stopAt: (pos) => parse.stopAt(pos),
      advance() {
        try {
          return parse.advance();
        } catch (error) {
          if (!outOfStack(error)) throw error;
          parse = plain(from, to);
          return parse.advance();
        }
      },
    };
  }
}

/**
 * The same language with a safe parser; keys, completion and the like stay as they are. Only what
 * folds Markdown by its headings is left behind, and Inlay does not fold.
 */
export function safe({ language, support }: LanguageSupport, countTags = false): LanguageSupport {
  const parser = new SafeParser(language.parser, countTags);
  return new LanguageSupport(new Language(language.data, parser, [], language.name), support);
}

/** HTML inside Markdown, as `markdown()` has it by default. */
export const htmlInMarkdown = safe(html({ matchClosingTags: false }), true);

const MADE_OF_TAGS = new Set(['HTML', 'XML', 'Vue', 'Angular Template']);

/** What code blocks can be written in; each language is loaded when it is first needed. */
export const languages: LanguageDescription[] = languageData.map((description) => {
  const { name, alias, extensions, filename } = description;
  return LanguageDescription.of({
    name,
    alias,
    extensions,
    ...(filename ? { filename } : {}),
    load: async () => {
      const loaded = await description.load();
      // The older modes read line by line and do not nest.
      if (loaded.language instanceof StreamLanguage) return loaded;
      return safe(loaded, MADE_OF_TAGS.has(name));
    },
  });
});
