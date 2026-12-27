// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * One letter typed in a block changes one letter on disk (ADR-0077). What stands beside it is written as it
 * was, also where the editor by itself would write it in another way that means the same.
 */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { EditorState } from '@milkdown/kit/prose/state';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { keepBytes, merge } from './kept-bytes.ts';
import { loadDocument } from './loader.ts';
import { RAW_ISLAND } from './schema.ts';
import { spliceDocument } from './splice.ts';
import { installDomShims } from './test-dom.ts';
import { BlockTransformer } from './transformer.ts';

installDomShims();

let editor: Editor;
let transformer: BlockTransformer;

beforeAll(async () => {
  const root = document.createElement('div');
  document.body.append(root);
  editor = await createHeadlessEditor(root);
  transformer = editor.action((ctx) => new BlockTransformer(ctx));
}, 30_000);

afterAll(async () => {
  await editor.destroy();
});

/** The text after `Q` is typed in front of `needle`. */
function typeBefore(text: string, needle: string): string {
  const loaded = loadDocument(transformer, text, detectEol(text));
  expect(loaded.blocks.map((b) => b.kind)).toEqual(loaded.blocks.map(() => null));
  let at = -1;
  loaded.doc.descendants((node: ProseNode, pos) => {
    if (at < 0 && node.isText && node.text?.includes(needle)) at = pos + node.text.indexOf(needle);
    return at < 0;
  });
  if (at < 0) throw new Error(`"${needle}" not found`);
  const { doc } = EditorState.create({ doc: loaded.doc }).tr.insertText('Q', at);
  return spliceDocument(doc, loaded, (node, style) => transformer.serialize(node, style)).text;
}

const INLINE: Record<string, string> = {
  'an autolink': '<https://example.com/a>',
  'an autolink to a mail address': '<mailto:a@example.com>',
  'a mail address in brackets': '<a@example.com>',
  'a link without brackets': 'https://example.com/a',
  'a tag with a colon, which is an autolink for Markdown': '<c2pa:manifest>text</c2pa:manifest>',
  'an entity for &': 'salt &amp; pepper',
  'a bare &': 'salt & pepper',
  'a named entity': '&copy; 2026',
  'a space that does not break': 'ten&nbsp;loaves',
  'a numbered entity': 'a&#8212;b',
  'an entity for <': 'a &lt;b&gt; c',
  'a bare <': 'a < b > c',
  'an escape that is needed': '\\*no emphasis\\*',
  'an escape that is not needed': 'the end\\.',
  'an escaped #': 'number \\#1',
  'a bare *': '2 * 3 * 4',
  'a bare _': '_ and _',
  'an underscore in a word': 'snake_case_name',
  'an escaped underscore in a word': 'snake\\_case',
  'bare brackets': 'a [note] b',
  'escaped brackets': 'a \\[note\\] b',
  'a bare ~': 'about ~5',
  'a bare |': 'a | b',
  'a bare `': 'a ` b',
  'a $ that is money': 'five $ and',
  'a + at the start of a word': 'C++ and +1',
  'an exclamation mark before a bracket': 'really! [note]',
  'emphasis with *': '*soft* and **strong**',
  'emphasis with _': '_soft_ and __strong__',
  'both kinds of emphasis': '*one* _two_ **three** __four__',
  'emphasis in emphasis': '***both***',
  'strong in soft': '*soft **strong** soft*',
  strikethrough: '~~gone~~',
  'strikethrough with one ~': '~gone~',
  code: '`code`',
  'code with a longer fence': '``code``',
  'code with a backtick': '`` a`b ``',
  'code with spaces inside': '` code `',
  'a link': '[text](https://example.com)',
  'a link with a title': '[text](https://example.com "title")',
  "a link with a title in '": "[text](https://example.com 'title')",
  'a link with a title in ()': '[text](https://example.com (title))',
  'a link with its address in <>': '[text](<https://example.com>)',
  'a link with a space in its address': '[text](<a b.md>)',
  'a link with an encoded space': '[text](a%20b.md)',
  'a link with brackets in its address': '[text](a_(b).md)',
  'a link whose text is its address': '[https://example.com](https://example.com)',
  'an image': '![alt](a.png "title")',
  'inline HTML': '<b>bold</b> and <br> and <i class="x">soft</i>',
  'an HTML comment': '<!-- note -->',
  formula: '$x^2$',
  'a formula with $$': '$$x^2$$',
  'a footnote': 'text[^1]',
  'an emoji code': ':smile:',
  'two spaces in a row': 'two  spaces',
};

describe('one letter typed in a paragraph is one letter on disk, beside', () => {
  const definitions = '\n\n[^1]: Note.\n';
  it.each(Object.entries(INLINE))('%s', (name, markup) => {
    for (const text of [`Start ${markup} here.\n`, `here ${markup} end.\n`]) {
      const full = name === 'a footnote' ? text.trimEnd() + definitions : text;
      expect(typeBefore(full, 'here')).toBe(full.replace('here', 'Qhere'));
    }
  });
});

const BLOCKS: Record<string, string> = {
  'a line break in the source': 'one\nhere\ntwo\n',
  'lines that are indented': 'one\n  here\n   two\n',
  'spaces at the end of a line': 'one \nhere\n',
  'both kinds of hard break': 'one  \ntwo\\\nhere\n',
  'three spaces for a hard break': 'one   \nhere\n',
  'a reference link': 'see [text][ref] here\n\n[ref]: https://example.com\n',
  'a collapsed reference': 'see [ref][] here\n\n[ref]: https://example.com\n',
  'a short reference': 'see [ref] here\n\n[ref]: https://example.com\n',
  'a heading': '# one &amp; here\n',
  'a closed heading': '## here &amp; two ##\n',
  'a heading with more spaces': '#  here\n',
  'a list': '- one &amp; two\n- here\n- <https://example.com>\n',
  'a list with other markers inside': '* one &amp; two\n  + here\n',
  'a loose list': '1. one\n\n2. here &copy;\n',
  'a task list': '- [ ] here &amp; two\n- [x] three\\.\n',
  'a quote': '> one &amp; two\n> here\n',
  'a quote whose second line has no mark': '> one &amp; two\nhere\n',
  'a table': '| a &amp; b | here |\n|---|---|\n| <https://example.com> | x\\_y |\n',
  CRLF: 'one &amp; two\r\nhere\r\n',
};

describe('one letter typed in a block is one letter on disk', () => {
  it.each(Object.entries(BLOCKS))('%s', (_name, text) => {
    expect(typeBefore(text, 'here')).toBe(text.replace('here', 'Qhere'));
  });
});

it('the underline of a heading grows with its text, and by no more than that', () => {
  expect(typeBefore('one &amp; here\n===\n', 'here')).toBe('one &amp; Qhere\n====\n');
});

it('a card in the place of a paragraph is written with its own source', () => {
  const loaded = loadDocument(transformer, 'salt &amp; pepper\n', '\n');
  const source = 'salt & pepper!';
  const card = transformer.schema.nodes[RAW_ISLAND]?.create({ source, kind: 'mismatch' });
  if (!card) throw new Error('no card');
  const doc = loaded.doc.type.create(null, [card]);
  const out = spliceDocument(doc, loaded, (node, style) => transformer.serialize(node, style));
  expect(out.text).toBe(`${source}\n`);
});

describe('the merge', () => {
  const text = fc.string({ unit: fc.constantFrom('a', 'b', '\\', '&', ';', ' '), maxLength: 30 });

  it('without an edit gives the disk, and without a difference on disk gives the edit', () => {
    fc.assert(
      fc.property(text, text, (before, other) => {
        expect(merge(other, before, before)).toBe(other);
        expect(merge(before, before, other)).toBe(other);
      }),
      { numRuns: 2_000 },
    );
  });

  it('gives way when the result would mean something else, or the texts have too little in common', () => {
    expect(keepBytes('2 * 3', '2 \\* 3', '2 \\* 3Q', () => false)).toBe('2 \\* 3Q');
    const throws = () => {
      throw new Error('a form the parser does not expect');
    };
    expect(keepBytes('2 * 3', '2 \\* 3', '2 \\* 3Q', throws)).toBe('2 \\* 3Q');
    const [disk, before] = ['&amp; '.repeat(3_000), '& '.repeat(3_000)];
    expect(keepBytes(disk, before, `${before}Q`, () => true)).toBe(`${before}Q`);
  });
});
