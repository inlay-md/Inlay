// SPDX-License-Identifier: Apache-2.0
/**
 * What every surface adds to remark-parse. So that blocks are read as CommonMark says (MH-34,
 * ADR-0069): front matter, and two places where micromark decides about a line before it knows
 * what stands above it. And one rule that CommonMark does not have: a drawing that stands by
 * itself is a block (ADR-0078). The editor uses the same plugin for all its parsers.
 */
import type { Root } from 'mdast';
import type { Code, Construct, Extension, Resolver, State, Tokenizer } from 'micromark-util-types';
import remarkFrontmatter from 'remark-frontmatter';
import type { Processor } from 'unified';

const INDENT = 4;
/** micromark's codes: a line ending is below -2; a tab is -2 and then -1 up to the next stop. */
const isEnding = (code: Code): boolean => code !== null && code < -2;
const isSpace = (code: Code): boolean => code === -2 || code === -1 || code === 32;

/** Takes the four columns of white space that indented code starts with. */
const indent: Tokenizer = (effects, ok, nok) => {
  let columns = 0;
  const inside: State = (code) => {
    if (columns < INDENT && isSpace(code)) {
      columns++;
      effects.consume(code);
      return inside;
    }
    effects.exit('linePrefix');
    return columns === INDENT ? ok(code) : nok(code);
  };
  return (code) => {
    if (!isSpace(code)) return nok(code);
    effects.enter('linePrefix');
    return inside(code);
  };
};

/** Over line endings and blank lines to the next line of the code. */
const nextLine: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const { parser } = this;
    const line = () => this.now().line;
    const ending: State = (code) => {
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return start;
    };
    /**
     * Asked about the line that follows, not about the one the code stands on: the first line
     * after a list still counts as a lazy one while it is read, although it has ended the list.
     */
    const start: State = (code) => {
      if (parser.lazy[line()]) return nok(code);
      if (isEnding(code)) return ending(code);
      return effects.attempt({ partial: true, tokenize: indent }, ok, blank)(code);
    };
    const blank: State = (code) => {
      if (!isSpace(code)) return isEnding(code) ? ending(code) : nok(code);
      effects.enter('linePrefix');
      return space(code);
    };
    const space: State = (code) => {
      if (isSpace(code)) {
        effects.consume(code);
        return space;
      }
      effects.exit('linePrefix');
      return isEnding(code) ? ending(code) : nok(code);
    };
    return ending;
  },
};

/**
 * Indented code, as micromark reads it with one difference: `partial`. Only a construct that is
 * not partial counts as open when the next line starts, and a list below an open one has to
 * start at 1, as if it interrupted a paragraph. Nothing is interrupted here.
 */
const codeIndented: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const atBreak: State = (code) => {
      if (code === null) return after(code);
      if (isEnding(code)) return effects.attempt(nextLine, atBreak, after)(code);
      effects.enter('codeFlowValue');
      return inside(code);
    };
    const inside: State = (code) => {
      if (code === null || isEnding(code)) {
        effects.exit('codeFlowValue');
        return atBreak(code);
      }
      effects.consume(code);
      return inside;
    };
    const after: State = (code) => {
      effects.exit('codeIndented');
      return ok(code);
    };
    return (code) => {
      effects.enter('codeIndented');
      return effects.attempt({ partial: true, tokenize: indent }, atBreak, nok)(code);
    };
  },
};

/** Tried before micromark's own, which then fails on the same lines. */
const blocks: Extension = {
  flowInitial: { [-2]: codeIndented, [-1]: codeIndented, 32: codeIndented },
};

/** An opening tag, as far as the next `<` or `>`, or a closing one; not behind a backslash. */
const SVG_TAG = /\\?<(?:svg(?=[\s/>])[^<>]*>?|\/svg\s*>)/gi;
/** The rest of a line on which nothing follows. */
const EMPTY_REST = /[ \t]*(?:\r\n?|\n|$)/y;

interface Drawing {
  /** Offset behind its `</svg>`. */
  end: number;
  /** The next line of the text is blank, or there is none. */
  alone: boolean;
}

/**
 * Every `<svg` in `text` whose own `</svg>` is the last thing on a line, by its offset. One pass,
 * however many are never closed. What stands in code or in a comment counts as well.
 */
export function findDrawings(text: string): Map<number, Drawing> {
  const drawings = new Map<number, Drawing>();
  const open: number[] = [];
  for (const { 0: tag, index } of text.matchAll(SVG_TAG)) {
    if (tag.startsWith('\\')) continue;
    if (!tag.startsWith('</')) {
      if (!tag.endsWith('/>')) open.push(index);
      continue;
    }
    const start = open.pop();
    if (start === undefined) continue;
    const end = index + tag.length;
    EMPTY_REST.lastIndex = end;
    // The second time from where the first one ended: the line after it.
    if (EMPTY_REST.test(text)) drawings.set(start, { end, alone: EMPTY_REST.test(text) });
  }
  return drawings;
}

/** To the next line of a drawing. Not to a lazy one: the quote or item it stands in has ended. */
const nextDrawingLine: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const { parser } = this;
    const line = () => this.now().line;
    return (code) => {
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return (next) => (next === null || parser.lazy[line()] ? nok(next) : ok(next));
    };
  },
};

/** At the end of a line: a blank one follows, or none in this quote or item. */
const nothingNext: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const space: State = (code) => {
      if (isSpace(code)) {
        effects.consume(code);
        return space;
      }
      effects.exit('linePrefix');
      return code === null || isEnding(code) ? ok(code) : nok(code);
    };
    return (code) => {
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return (next) => {
        if (!isSpace(next)) return next === null || isEnding(next) ? ok(next) : nok(next);
        effects.enter('linePrefix');
        return space(next);
      };
    };
  },
};

/** The indent of the first line belongs to the block, as in every block of HTML. */
const withIndent: Resolver = (events) => {
  let at = events.length - 1;
  while (at > 0 && !(events[at]?.[0] === 'enter' && events[at]?.[1].type === 'htmlFlow')) at--;
  const indent = events[at - 2]?.[1];
  const [block, line] = [events[at]?.[1], events[at + 1]?.[1]];
  if (indent?.type === 'linePrefix' && block && line) {
    block.start = indent.start;
    line.start = indent.start;
    events.splice(at - 2, 2);
  }
  return events;
};

/**
 * A drawing as one block of HTML, blank lines and drawings in it included (ADR-0078). What it
 * needs to know of the text is found before the parser starts, by `read`.
 */
function drawingBlocks() {
  let drawings = new Map<number, Drawing>();
  /** Offsets in micromark do not count a BOM. */
  let shift = 0;
  /** How far a drawing was followed that turned out to be none. */
  let failedAt = -1;

  const drawing: Construct = {
    // No list and no quote opens inside.
    concrete: true,
    resolveTo: withIndent,
    tokenize(effects, ok, nok) {
      const offset = () => this.now().offset + shift;
      const start = offset();
      const found = drawings.get(start);
      const before = this.events[this.events.length - 1]?.[1];
      const { column } = before?.type === 'linePrefix' ? before.start : this.now();
      // In a quote or an item a line of the text says little about what comes next there.
      const possible = found && (found.alone || column > 1);
      // Those inside one that failed are not tried: with many in each other that takes too long.
      if (!possible || this.interrupt || start < failedAt) return nok;

      const inside: State = (code) => {
        if (code !== null && !isEnding(code)) {
          effects.consume(code);
          return inside;
        }
        effects.exit('htmlFlowData');
        return offset() < found.end ? atEnding(code) : atLast(code);
      };
      const atEnding: State = (code) =>
        code === null ? fail(code) : effects.attempt(nextDrawingLine, line, fail)(code);
      const line: State = (code) => {
        if (isEnding(code)) return atEnding(code);
        effects.enter('htmlFlowData');
        return inside(code);
      };
      const atLast: State = (code) =>
        code === null ? done(code) : effects.check(nothingNext, done, fail)(code);
      const done: State = (code) => {
        effects.exit('htmlFlow');
        return ok(code);
      };
      const fail: State = (code) => {
        failedAt = offset();
        drawings.delete(start);
        return nok(code);
      };
      return (code) => {
        effects.enter('htmlFlow');
        effects.enter('htmlFlowData');
        return inside(code);
      };
    },
  };

  // 60 is `<`. Tried before micromark's own block of HTML.
  const extension: Extension = { flow: { 60: drawing } };
  return {
    extension,
    /**
     * Calls `parse` for `text`, and once more when a drawing in a quote or an item was none:
     * while it was followed, no list and no quote could open.
     */
    read<T>(text: string, parse: () => T): T {
      drawings = findDrawings(text);
      shift = text.startsWith('\uFEFF') ? 1 : 0;
      failedAt = -1;
      const tree = parse();
      if (failedAt < 0) return tree;
      failedAt = -1;
      return parse();
    },
  };
}

const OPENS = /^\uFEFF?---[ \t]*(?:[\r\n]|$)/;

/** Use it after `remark-parse`. */
export function remarkBlocks(this: Processor): void {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  data.micromarkExtensions ??= [];
  const extensions = data.micromarkExtensions;
  const drawings = drawingBlocks();
  extensions.push(blocks, drawings.extension);
  const own = extensions.length;
  remarkFrontmatter.call(this as never, ['yaml']);
  const frontmatter = extensions.slice(own);

  const parser = this.parser;
  if (!parser) throw new Error('remarkBlocks needs a parser');
  const parse: typeof parser = (document, file) =>
    drawings.read(document, () => parser(document, file));
  /**
   * While front matter looks for its last line, no list or quote can open, and a document where
   * it finds none is not read again. So such a document is: without front matter.
   */
  this.parser = (document, file) => {
    const tree = parse(document, file) as Root;
    if (!OPENS.test(document) || tree.children[0]?.type === 'yaml') return tree;
    const at = extensions.indexOf(frontmatter[0] as Extension);
    extensions.splice(at, frontmatter.length);
    try {
      return parse(document, file);
    } finally {
      extensions.splice(at, 0, ...frontmatter);
    }
  };
}
