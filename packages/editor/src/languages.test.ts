// SPDX-License-Identifier: Apache-2.0
import { ensureSyntaxTree, Language, LanguageSupport } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { listFixtureFiles, readFixtureBytes } from '@inlay-md/fixtures';
import { type Input, Parser, type PartialParse } from '@lezer/common';
import { describe, expect, it } from 'vitest';
import { languages, MAX_NESTING, safe, tagsTooDeep } from './languages.ts';
import { markdownSource } from './setup.ts';

const nested = (depth: number, name = 'b') =>
  `${`<${name}>`.repeat(depth)}x${`</${name}>`.repeat(depth)}`;

/** The names of the nodes in the whole text, without those of a language inside another. */
function nodes(state: EditorState): Set<string> {
  const names = new Set<string>();
  ensureSyntaxTree(state, state.doc.length, 5_000)?.iterate({
    enter: (node) => {
      names.add(node.name);
    },
  });
  return names;
}

/** The names of the nodes around the first `text`, those of a language inside another included. */
function around(state: EditorState, text: string): string[] {
  const at = state.doc.toString().indexOf(text);
  const tree = ensureSyntaxTree(state, state.doc.length, 5_000);
  const names: string[] = [];
  for (let node = tree?.resolveInner(at + 1, 1) ?? null; node; node = node.parent)
    names.push(node.name);
  return names;
}

describe('how deep tags are nested', () => {
  it('counts to the limit and not past it', () => {
    expect(tagsTooDeep(nested(20), 20)).toBe(false);
    expect(tagsTooDeep(nested(21), 20)).toBe(true);
    expect(tagsTooDeep('<b>'.repeat(21), 20)).toBe(true);
  });

  it.each([
    ['one after the other', '<b>x</b>'],
    ['with an attribute that looks like tags', '<b title="<i><i>">x</b>'],
    ['without content', '<img src="a.png"><br>'],
    ['closed in themselves', '<path d="M0 0"/><item/>'],
    ['with ends that are left out', '<tr><td>a<td>b<li>c<p>d'],
    ['left open inside another', '<b><i>x</b>'],
    ['of different case', '<B>x</b>'],
    ['in a comment', '<!-- <b> -->'],
    ['that are no tags', 'a < b, 1 <2, <3 '],
    ['in a script', '<script>for (i = 0; i<n; i++) a<b;</script>'],
  ])('does not take many tags for deep ones: %s', (_, tags) => {
    expect(tagsTooDeep(tags.repeat(100), 20)).toBe(false);
  });

  it.each([
    ['a tag with characters', '<b ', 'x', 8_000_000],
    ['a tag with attributes', '<b', ' a=""', 2_000_000],
    ['a tag with one long value', '<b a="', 'x', 8_000_000],
    ['a tag with a long name', '<b', 'x', 8_000_000],
    ['a comment', '<!--', 'x', 8_000_000],
  ])('reads %s, millions of them and no end', (_, start, piece, times) => {
    expect(tagsTooDeep(start + piece.repeat(times))).toBe(false);
  });

  it('no fixture comes near the limit', () => {
    const deep = listFixtureFiles().filter((file) =>
      tagsTooDeep(new TextDecoder().decode(readFixtureBytes(file)), 50),
    );
    expect(deep).toEqual([]);
  });
});

describe('a text that is nested too deeply', () => {
  const doc = (depth: number) => `# Title\n\n<div>\n${nested(depth)}\n</div>\n\nText *here*.\n`;
  const open = (depth: number) =>
    EditorState.create({ doc: doc(depth), extensions: markdownSource() });

  it('loses the colours of the HTML and keeps those of the Markdown around it', () => {
    expect(around(open(50), '<b>')).toContain('Element');
    const deep = open(MAX_NESTING + 1);
    expect(around(deep, '<b>')).not.toContain('Element');
    expect([...nodes(deep)]).toEqual(expect.arrayContaining(['ATXHeading1', 'Emphasis']));
  });

  it('has its colours again when the tags are gone', () => {
    const deep = open(6_000);
    expect(around(deep, '<b>')).not.toContain('Element');
    const from = deep.doc.toString().indexOf('<b>');
    const to = deep.doc.toString().lastIndexOf('</b>') + '</b>'.length;
    const edited = deep.update({ changes: { from, to, insert: '<i>x</i>' } }).state;
    expect(around(edited, '<i>')).toContain('Element');
  });

  it.each(['HTML', 'XML', 'Vue'])('goes for a code block in %s as well', async (name) => {
    const support = await languages.find((l) => l.name === name)?.load();
    if (!support) throw new Error(`no ${name}`);
    const state = (depth: number) =>
      EditorState.create({ doc: `<div>${nested(depth)}</div>`, extensions: support });
    expect(nodes(state(50))).toContain('Element');
    expect(nodes(state(MAX_NESTING))).not.toContain('Element');
  });

  it('is plain text where the parser itself runs out of stack; other errors are not hidden', () => {
    const failing = (error: Error) => {
      class Failing extends Parser {
        createParse(_: Input): PartialParse {
          return {
            parsedPos: 0,
            stoppedAt: null,
            stopAt() {},
            advance() {
              throw error;
            },
          };
        }
      }
      const { language, support } = markdownSource();
      return safe(new LanguageSupport(new Language(language.data, new Failing()), support));
    };
    const state = EditorState.create({
      doc: 'text',
      extensions: failing(new RangeError('Maximum call stack size exceeded')),
    });
    expect(ensureSyntaxTree(state, 4)?.length).toBe(4);
    expect(() =>
      EditorState.create({ doc: 'text', extensions: failing(new RangeError('something else')) }),
    ).toThrow('something else');
  });
});
