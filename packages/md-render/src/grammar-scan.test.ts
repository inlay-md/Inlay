// SPDX-License-Identifier: Apache-2.0
/**
 * Which expressions of the grammars can take very long without the engine giving up (ADR-0070)?
 *
 * JavaScriptCore ends a match after a number of steps, but it only counts groups that repeat. It
 * does not count `a*a*a*a*b`: with k such repeats in a row, all of them able to take the same
 * character, a line of n characters costs about n^k / k! steps. The stop inside the colouring
 * looks at the clock between two matches, so the slowest match is what it can be late by. This
 * test finds the longest rows, and fails when an update of Shiki brings a new one.
 */
import { describe, expect, it } from 'vitest';
import { ENGINE_OPTIONS } from './highlight.ts';
import { BUNDLED_GRAMMARS } from './highlight-bundled.ts';

type Node =
  | { type: 'char'; source: string }
  /** `^`, `\b`, a reference: takes nothing, or nothing we follow. */
  | { type: 'empty' }
  | { type: 'look'; body: Node }
  | { type: 'repeat'; body: Node; min: number; max: number; source: string }
  | { type: 'either'; of: Node[] }
  | { type: 'row'; of: Node[] };

/** Reads the expressions the engine compiles: what ES2018 has, and nothing it would refuse. */
function parse(source: string): Node {
  let at = 0;
  const next = (expression: RegExp): string => {
    const sticky = new RegExp(expression.source, 'y');
    sticky.lastIndex = at;
    const found = sticky.exec(source)?.[0] ?? '';
    at += found.length;
    return found;
  };
  const either = (): Node => {
    const of = [row()];
    while (next(/\|/)) of.push(row());
    return of.length === 1 && of[0] ? of[0] : { type: 'either', of };
  };
  const row = (): Node => {
    const of: Node[] = [];
    while (at < source.length && source[at] !== '|' && source[at] !== ')') of.push(repeat());
    return { type: 'row', of };
  };
  const repeat = (): Node => {
    const start = at;
    let node = atom();
    for (;;) {
      const count = next(/(?:[*+?]|\{\d+(?:,\d*)?\})\??/);
      if (!count) return node;
      const [, least = '', comma = '', most = ''] = /^\{(\d+)(,?)(\d*)/.exec(count) ?? [];
      const [min, max] = count.startsWith('{')
        ? [Number(least), comma ? Number(most || Infinity) : Number(least)]
        : [count.startsWith('+') ? 1 : 0, count.startsWith('?') ? 1 : Infinity];
      node = { type: 'repeat', body: node, min, max, source: source.slice(start, at) };
    }
  };
  const atom = (): Node => {
    const open = next(/\((?:\?:|\?<?[=!]|\?<[^>]+>)?/);
    if (open) {
      const body = either();
      if (!next(/\)/)) throw new Error(`no end of the group at ${at}`);
      return /[=!]$/.test(open) ? { type: 'look', body } : body;
    }
    if (next(/[\^$]|\\[bB]|\\k<[^>]+>|\\[1-9]\d*/)) return { type: 'empty' };
    const char = next(
      /\[(?:\\[\s\S]|[^\]\\])*\]|\\(?:u\{[^}]+\}|u[\dA-Fa-f]{4}|x[\dA-Fa-f]{2}|c[A-Za-z]|[pP]\{[^}]+\}|[\s\S])|[\s\S]/u,
    );
    return { type: 'char', source: char };
  };
  const node = either();
  if (at !== source.length) throw new Error(`stopped at ${at} of ${source.length}`);
  return node;
}

/** Repeats without a limit that stand in a row and can all take one character. */
interface Rows {
  /** All of the node can be passed with this character, or with nothing. */
  whole: string[] | null;
  first: string[];
  last: string[];
  longest: string[];
}
const longer = (a: string[], b: string[]) => (b.length > a.length ? b : a);

function rows(node: Node, takes: (source: string) => boolean): Rows {
  const nothing: Rows = { whole: [], first: [], last: [], longest: [] };
  switch (node.type) {
    case 'empty':
      return nothing;
    case 'char':
      return takes(node.source) ? nothing : { ...nothing, whole: null };
    case 'look':
      return { ...nothing, longest: rows(node.body, takes).longest };
    case 'repeat': {
      const body = rows(node.body, takes);
      if (!body.whole) return node.min === 0 ? { ...body, whole: [] } : body;
      if (node.max !== Infinity) return body;
      const one = [node.source];
      return { whole: one, first: one, last: one, longest: longer(body.longest, one) };
    }
    case 'either': {
      const all = node.of.map((one) => rows(one, takes));
      const whole = all.flatMap((one) => (one.whole ? [one.whole] : []));
      const pick = (lists: string[][]) => lists.reduce(longer, []);
      return {
        whole: whole.length ? pick(whole) : null,
        first: pick(all.map((one) => one.first)),
        last: pick(all.map((one) => one.last)),
        longest: pick(all.map((one) => one.longest)),
      };
    }
    case 'row': {
      let whole: string[] | null = [];
      let first: string[] | null = null;
      let run: string[] = [];
      let longest: string[] = [];
      for (const one of node.of) {
        const inner = rows(one, takes);
        longest = longer(longest, inner.longest);
        if (inner.whole) {
          whole &&= [...whole, ...inner.whole];
          run = longer([...run, ...inner.whole], inner.last);
        } else {
          run = [...run, ...inner.first];
          longest = longer(longest, run);
          first ??= run;
          whole = null;
          run = inner.last;
        }
        longest = longer(longest, run);
      }
      return { whole, first: first ?? run, last: run, longest };
    }
  }
}

const CHARACTERS = [...'aAfe0_ \t.,:;-+*/&|<>()[]{}"\'`#@$%^!?=~\\', 'é', '漢'];

function longestRow(expression: RegExp): string[] {
  const tree = parse(expression.source);
  const flags = expression.flags.replace(/[dgy]/g, '');
  const classes = new Map<string, RegExp>();
  return CHARACTERS.map((character) => {
    const takes = (source: string) => {
      const one = classes.get(source) ?? new RegExp(`^${source}$`, flags);
      classes.set(source, one);
      return one.test(character);
    };
    return rows(tree, takes).longest;
  }).reduce(longer, []);
}

describe('repeats in a row that take the same character (MH-42)', () => {
  it.each([
    ['a*a*b', ['a*', 'a*']],
    ['(?:a+)?[ab]*\\w+(?=c)a*', ['a+', '[ab]*', '\\w+', 'a*']],
    ['a*ba*', ['a*']],
    ['(?:x|\\s*y?\\s*)z', ['\\s*', '\\s*']],
    ['^\\s*(?:(\\d+)|[^)\\]]*)\\s*\\)', ['\\s*', '[^)\\]]*', '\\s*']],
    ['a{2}a{3,}(?<n>a*)\\k<n>', ['a{3,}', 'a*']],
    ['(?=a*a*a*)a*', ['a*', 'a*', 'a*']],
    ['(?:a*b?)+a*', ['(?:a*b?)+', 'a*']],
  ])('%s', (source, row) => {
    expect(longestRow(new RegExp(source, 'u'))).toEqual(row);
  });

  /**
   * All expressions with four or more, each repeat cut off after 24 characters. The ones of
   * JavaScript and TypeScript are the slowest matches we know (ADR-0070). In C++, Markdown and
   * Perl no line we made for them took more than 0.2 s.
   */
  const LOOKED_AT = [
    'cpp: \\p{space}+ \\p{space}+ [^\\n]* \\p{space}+',
    'cpp: \\p{space}+ \\p{space}+ [^\\n]+ \\p{space}+ \\p{space}+',
    'javascript: \\p{space}* \\p{space}* ([^()<>{}]|<([^<>]|<([^< \\p{space}*',
    'markdown: [\\t ]* (?<url>(?:(?=([^()\\p{spa [\\t ]* \\p{space}*',
    'perl: [^\\n]*? (\\\\{2})* [^\\n]*? (\\\\{2})*',
    'typescript: \\p{space}* \\p{space}* ([^()<>{}]|<([^<>]|<([^< \\p{space}*',
  ];

  // A new entry after an update of Shiki: time a line of 300 characters made for it, in
  // JavaScriptCore with and without JIT, before it is added.
  it('no expression has more of them than those we have looked at', { timeout: 60_000 }, () => {
    const found = new Set<string>();
    let seen = 0;
    const patterns = new Map<string, string>();
    const walk = (value: unknown, language: string) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, inner] of Object.entries(value)) {
        if (typeof inner !== 'string') walk(inner, language);
        else if (/^(?:match|begin|end|while)$/.test(key) && !patterns.has(inner))
          patterns.set(inner, language);
      }
    };
    for (const grammar of BUNDLED_GRAMMARS.flat()) {
      walk([grammar.patterns, grammar.repository, grammar.injections], grammar.name);
    }
    for (const [pattern, language] of patterns) {
      let expression: RegExp;
      try {
        expression = ENGINE_OPTIONS.regexConstructor(pattern);
      } catch {
        // The engine leaves out what it cannot translate (`forgiving`), so it never runs.
        continue;
      }
      seen++;
      const row = longestRow(expression);
      if (row.length >= 4)
        found.add(`${language}: ${row.map((one) => one.slice(0, 24)).join(' ')}`);
    }
    expect(seen).toBeGreaterThan(4_000);
    expect([...found].sort()).toEqual(LOOKED_AT);
  });
});
