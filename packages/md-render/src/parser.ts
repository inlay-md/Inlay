// SPDX-License-Identifier: Apache-2.0
/**
 * What every surface adds to remark-parse so that blocks are read as CommonMark says (MH-34,
 * ADR-0069): front matter, and two places where micromark decides about a line before it knows
 * what stands above it. The editor uses the same plugin for all its parsers.
 */
import type { Root } from 'mdast';
import type { Code, Construct, Extension, State, Tokenizer } from 'micromark-util-types';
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

const OPENS = /^\uFEFF?---[ \t]*(?:[\r\n]|$)/;

/** Use it after `remark-parse`. */
export function remarkBlocks(this: Processor): void {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  data.micromarkExtensions ??= [];
  const extensions = data.micromarkExtensions;
  extensions.push(blocks);
  const own = extensions.length;
  remarkFrontmatter.call(this as never, ['yaml']);
  const frontmatter = extensions.slice(own);

  const parse = this.parser;
  if (!parse) throw new Error('remarkBlocks needs a parser');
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
