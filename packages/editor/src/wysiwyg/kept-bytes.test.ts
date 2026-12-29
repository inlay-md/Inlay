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
import { keepBytes, MAX_MERGE, merge } from './kept-bytes.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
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

const serialize = (
  node: Parameters<BlockTransformer['serialize']>[0],
  style: Parameters<BlockTransformer['serialize']>[1],
) => transformer.serialize(node, style);

/** The document after `Q` is typed in front of `needle`. */
function typed({ doc }: { doc: ProseNode }, needle: string): ProseNode {
  let at = -1;
  doc.descendants((node: ProseNode, pos) => {
    if (at < 0 && node.isText && node.text?.includes(needle)) at = pos + node.text.indexOf(needle);
    return at < 0;
  });
  if (at < 0) throw new Error(`"${needle}" not found`);
  return EditorState.create({ doc }).tr.insertText('Q', at).doc;
}

/** The text after `Q` is typed in front of `needle`. */
function typeBefore(text: string, needle: string): string {
  const loaded = loadDocument(transformer, text, detectEol(text));
  expect(loaded.blocks.map((b) => b.kind)).toEqual(loaded.blocks.map(() => null));
  return spliceDocument(typed(loaded, needle), loaded, serialize).text;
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

// From the reviews of #77: whether `[text]` is a link is decided by definitions outside the block.
describe('text in brackets does not become a link by an edit', () => {
  const URL = 'https://example.com';
  const load = (text: string) => loadDocument(transformer, text, '\n');
  /** What was typed reads as the same thing when the file is opened again. */
  const readsAsShown = (loaded: LoadedDocument, doc: ProseNode) => {
    const { text } = spliceDocument(doc, loaded, serialize);
    expect(load(text).doc.child(0).toJSON(), text).toEqual(doc.child(0).toJSON());
  };

  it.each([
    ['a link', `a [note] b\n\n[Qnote]: ${URL}\n`],
    ['a link with the text of another', `a [x][note] b\n\n[Qnote]: ${URL}\n`],
    ['a picture', `a ![note] b\n\n[Qnote]: ${URL}/a.png\n`],
    ['a footnote', 'a [^note] b\n\n[^Qnote]: Note.\n'],
    ['a definition in other letters', `a [note] b\n\n[qNOTE]: ${URL}\n`],
    ['a definition in a quote', `a [note] b\n\n> [Qnote]: ${URL}\n`],
    ['a definition behind a footnote\u2019s label', `a [note] b\n\n[^1]: [Qnote]: ${URL}\n`],
    ['a label over two lines in a quote', `a [note x] b\n\n> [Qnote\n> x]: ${URL}\n`],
    ['a definition in a list', `a [note] b\n\n1. one\n\n   [Qnote]: ${URL}\n`],
    // A list with a definition in it is a card. A footnote can be edited, and defines itself.
    ['the footnote that is edited', '[^Qnote]: a [^note] b &amp; c\n\nd[^Qnote]\n'],
  ])('%s', (_name, text) => {
    const loaded = load(text);
    readsAsShown(loaded, typed(loaded, 'note'));
  });

  it('nor by a definition that comes with the same edit', () => {
    const loaded = load('a [note] b\n\nlast\n');
    const doc = typed(loaded, 'note');
    const definition = load(`[Qnote]: ${URL}\n`).doc.child(0);
    readsAsShown(loaded, doc.type.create(null, [doc.child(0), doc.child(1), definition]));
  });

  it('and other brackets keep their bytes', () => {
    const text = `a [note] here\n\n[other]: ${URL}\n\n[^1]: Note.\n`;
    expect(typeBefore(text, 'here')).toBe(text.replace('here', 'Qhere'));
  });
});

// This is on the way of every save, and native waits three seconds for the text.
describe('keeping the bytes does not hold up or stop a save', () => {
  const list = (length: number, first = '&amp;') => {
    const item = '- salt and pepper on the tray\n';
    return `- one ${first} two\n${item.repeat(Math.ceil(length / item.length))}- here\n`;
  };

  it('a block that is too long is written as the editor writes it, and not compared', () => {
    const text = list(MAX_MERGE);
    const loaded = loadDocument(transformer, text, '\n');
    let compared = 0;
    let written = 0;
    const counted = { ...loaded, meansTheSame: () => ++compared > 0 };
    const out = spliceDocument(typed(loaded, 'here'), counted, (node, style) => {
      written++;
      return serialize(node, style);
    });
    expect(out.text).toBe(text.replace('here', 'Qhere').replace('&amp;', '&'));
    expect([compared, written]).toEqual([0, 1]);
  });

  // How long it takes says little: the same code took 434 ms alone and 1,130 ms in a full run on one
  // machine, and GitHub's machines differ by two. So it is held against a save of a list as long whose
  // bytes the editor writes as they are, on the same machine in the same moment, the fastest of five
  // each. That is 2.5 to 3.1 times as long on that machine, busy or not, and was 3.4 on a slow one of
  // GitHub's. When it takes twice the time, it is about 5 at least.
  it('the longest that is compared takes a moment', () => {
    const side = (first: string) => {
      const text = list(MAX_MERGE - 200, first);
      const loaded = loadDocument(transformer, text, '\n');
      return { text, loaded, doc: loaded.doc, fastest: Number.POSITIVE_INFINITY };
    };
    const kept = side('&amp;');
    const ordinary = side('salts');
    const statuses = [kept, ordinary].map(({ loaded }) => loaded.blocks[0]?.status);
    expect(statuses).toEqual(['restyled', 'exact']);
    // One letter more each time: neither the merge nor the check after the splice knows the text yet.
    for (let letters = 'Q'; letters.length <= 5; letters += 'Q') {
      for (const one of [kept, ordinary]) {
        one.doc = typed(one, 'here');
        const started = performance.now();
        const out = spliceDocument(one.doc, one.loaded, serialize).text;
        one.fastest = Math.min(one.fastest, performance.now() - started);
        expect(out).toBe(one.text.replace('here', `${letters}here`));
      }
    }
    const times = kept.fastest / ordinary.fastest;
    console.log(
      `typing in a list of ${kept.text.length} characters: ${kept.fastest.toFixed(0)} ms, ${times.toFixed(2)} times an ordinary save`,
    );
    expect(times).toBeLessThan(4.5);
    // What makes every save slower does not show above. Native waits this long.
    expect(kept.fastest).toBeLessThan(3_000);
  }, 60_000);

  it('one splice compares only so much, and the next ones get to the rest', () => {
    const labels = Array.from({ length: 2_000 }, (_, i) => `[label ${i}]: https://example.com`);
    const words = ['ant', 'bee', 'cat', 'dog', 'elk', 'fox', 'gnu', 'hen'];
    const lines = words.map((word) => `salt &amp; ${word} [1]\n\n`).join('');
    const text = `${lines}${labels.join('\n')}\n`;
    const loaded = loadDocument(transformer, text, '\n');
    const doc = words.reduce((edited, word) => typed({ doc: edited }, word), loaded.doc);
    let compared = 0;
    const counted = {
      ...loaded,
      meansTheSame: (a: string, b: string) => {
        compared += a.length + b.length;
        return loaded.meansTheSame(a, b);
      },
    };
    const wanted = words.reduce((edited, word) => edited.replace(word, `Q${word}`), text);
    // The editor makes a new splice only after a change, not for each save.
    let slowest = 0;
    let splices = 0;
    for (let out = ''; out !== wanted && splices < 20; splices++) {
      compared = 0;
      const started = performance.now();
      out = spliceDocument(doc, counted, serialize).text;
      slowest = Math.max(slowest, performance.now() - started);
      // Two texts, twice at most.
      expect(compared).toBeLessThanOrEqual(4 * MAX_MERGE);
      if (splices > 15) expect(out).toBe(wanted);
    }
    console.log(
      `eight blocks, 2,000 definitions: ${splices} splices, ${slowest.toFixed(0)} ms at most`,
    );
    expect(slowest).toBeLessThan(2_000);
    // All is known now: another splice compares nothing.
    compared = 0;
    expect(spliceDocument(doc, counted, serialize).text).toBe(wanted);
    expect(compared).toBe(0);
  });

  it('what is remembered counts for that block and those definitions only', () => {
    const loaded = loadDocument(transformer, 'a [note] b &amp; c\n\nlast\n', '\n');
    const doc = typed(loaded, 'note');
    const text = (edited: ProseNode) => spliceDocument(edited, loaded, serialize).text;
    expect(text(doc)).toBe('a [Qnote] b &amp; c\n\nlast\n');
    expect(text(typed({ doc }, 'note'))).toBe('a [QQnote] b &amp; c\n\nlast\n');
    const other = loadDocument(transformer, '[Qnote]: https://example.com\n', '\n').doc;
    const defined = text(doc.type.create(null, [doc.child(0), doc.child(1), other.child(0)]));
    expect(defined).toContain('a \\[Qnote] b');
    expect(text(doc)).toBe('a [Qnote] b &amp; c\n\nlast\n');
  });

  it('an error while the block is written as it was gives the editor\u2019s form', () => {
    const loaded = loadDocument(transformer, 'salt &amp; here\n', '\n');
    const out = spliceDocument(typed(loaded, 'here'), loaded, (node, style) => {
      if (node === loaded.blocks[0]?.node) throw new Error('not this one');
      return serialize(node, style);
    });
    expect(out.text).toBe('salt & Qhere\n');
  });

  it('so does an error of the parser when the texts are compared', () => {
    const loaded = loadDocument(transformer, 'salt &amp; here\n', '\n');
    const meansTheSame = () => {
      throw new Error('a form the parser does not expect');
    };
    const out = spliceDocument(typed(loaded, 'here'), { ...loaded, meansTheSame }, serialize);
    expect(out.text).toBe('salt & Qhere\n');
  });

  it('when a repair does not help, the editor\u2019s form stays', () => {
    const loaded = loadDocument(transformer, 'salt &amp; here\n', '\n');
    const out = spliceDocument(typed(loaded, 'here'), { ...loaded, outline: () => [] }, serialize);
    expect([out.text, out.check]).toEqual(['salt & Qhere\n', 'mismatch']);
  });
});

it('a card in the place of a paragraph is written with its own source', () => {
  const loaded = loadDocument(transformer, 'salt &amp; pepper\n', '\n');
  const source = 'salt & pepper!';
  const card = transformer.schema.nodes[RAW_ISLAND]?.create({ source, kind: 'mismatch' });
  if (!card) throw new Error('no card');
  const doc = loaded.doc.type.create(null, [card]);
  expect(spliceDocument(doc, loaded, serialize).text).toBe(`${source}\n`);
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
    const [disk, before] = ['&amp; '.repeat(3_000), '& '.repeat(3_000)];
    expect(keepBytes(disk, before, `${before}Q`, () => true)).toBe(`${before}Q`);
  });
});
