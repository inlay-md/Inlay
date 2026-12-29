// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Block HTML inside a quote, a list item or a footnote is a card where it stands (finding C13,
 * ADR-0064): the text around it stays editable, and its own lines are written back as they were,
 * with the prefix each of them has in the container.
 */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import {
  liftListItem,
  sinkListItem,
  splitListItem,
  wrapInList,
} from '@milkdown/kit/prose/schema-list';
import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
import { holdsOnlyItsIslands } from './nested-html.ts';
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

const open = (text: string, verify: 'eager' | 'deferred' = 'eager') =>
  loadDocument(transformer, text, detectEol(text), { verify });
const save = (doc: ProseNode, loaded: LoadedDocument) =>
  spliceDocument(doc, loaded, (node, style) => transformer.serialize(node, style));

/** Cards that are not top-level blocks: `container/kind`. */
function nested(doc: ProseNode): string[] {
  const out: string[] = [];
  doc.descendants((node, _pos, parent) => {
    if (node.type.name === RAW_ISLAND && parent && parent.type.name !== 'doc')
      out.push(`${parent.type.name}/${node.attrs.kind}`);
    return true;
  });
  return out;
}
function find(
  doc: ProseNode,
  match: (node: ProseNode) => boolean,
): { node: ProseNode; pos: number } {
  let found: { node: ProseNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (!found && match(node)) found = { node, pos };
    return !found;
  });
  if (!found) throw new Error('not found');
  return found;
}
const card = (doc: ProseNode) => find(doc, (n) => n.type.name === RAW_ISLAND);
const typeBefore = (doc: ProseNode, needle: string, text: string) => {
  const { node, pos } = find(doc, (n) => n.isText && (n.text ?? '').includes(needle));
  return EditorState.create({ doc }).tr.insertText(text, pos + (node.text ?? '').indexOf(needle))
    .doc;
};

const QUOTE = '> Before\n>\n> <div class="x">\n>   <b>in</b>\n> </div>\n>\n> after\n';
const ITEM = '- one\n- two\n\n  <svg width="8">\n    <rect width="8"/>\n  </svg>\n\n- three\n';

describe('block HTML in a container is a card', () => {
  it.each([
    ['a quote', QUOTE, ['blockquote/html']],
    ['a list item', ITEM, ['list_item/svg']],
    [
      'an ordered item',
      '1. one\n\n   <details>\n   <summary>s</summary>\n   </details>\n',
      ['list_item/html'],
    ],
    ['a list in a quote', '> - a\n>\n>   <div>x</div>\n', ['list_item/html']],
    ['a task', '- [x] done\n\n  <div>x</div>\n', ['list_item/html']],
    ['a footnote', '[^1]: note\n\n    <div>x</div>\n', ['footnote_definition/html']],
    ['a comment', '> a\n>\n> <!-- c -->\n', ['blockquote/comment']],
    ['a script', '> a\n>\n> <script>\n> x()\n> </script>\n', ['blockquote/script']],
    ['a style', '- a\n\n  <style>\n  b {}\n  </style>\n', ['list_item/style']],
    ['an item that starts with it', '- <div>x</div>\n- b\n', ['list_item/html']],
  ])('%s', (_name, text, expected) => {
    const loaded = open(text);
    expect(nested(loaded.doc)).toEqual(expected);
    // Not `island`: the container itself stays editable.
    expect(['exact', 'restyled']).toContain(loaded.blocks[0]?.status);
  });

  it('an empty paragraph, which is kept as <br />, is not one', () => {
    for (const text of ['- a\n- <br />\n', '> a\n>\n> <br />\n>\n> b\n']) {
      const loaded = open(text);
      expect(nested(loaded.doc)).toEqual([]);
      expect(save(loaded.doc, loaded).text).toBe(text);
    }
  });
});

describe('its lines are kept', () => {
  const TEXTS = {
    'a quote': [QUOTE, 'after'],
    'a list item': [ITEM, 'two'],
    'quote marks without a space': [
      '>Before\n>\n><div>\n>  <b>in</b>\n></div>\n>\n>after\n',
      'after',
    ],
    'more space than needed': ['> Before\n>\n>  <div>\n>     x\n>   </div>\n>\n> after\n', 'after'],
    'a tab in the HTML': ['> a\n>\n> <pre>\n> \tx\n> </pre>\n>\n> after\n', 'after'],
    'trailing spaces': ['- one\n\n  <div>  \n  x \n  </div>\n\n- after\n', 'after'],
    'a wide list indent': ['-   one\n\n    <div>\n      x\n    </div>\n\n-   after\n', 'after'],
    'a drawing with a blank line, a list item': [
      '- one\n\n  <svg width="8"><g>\n  <title>x</title>\n\n  </g></svg>\n\n- after\n',
      'after',
    ],
    'a drawing with a blank line, a quote': [
      '> one\n>\n> <svg width="8"><g>\n> <title>x</title>\n>\n> </g></svg>\n>\n> after\n',
      'after',
    ],
    'two in one quote': ['> <div>1</div>\n>\n> after\n>\n> <div>\n>  2\n> </div>\n', 'after'],
  } as const;
  for (const [name, [lf, needle]] of Object.entries(TEXTS)) {
    for (const [ending, text] of [
      ['LF', lf],
      ['CRLF', lf.replace(/\n/g, '\r\n')],
    ] as const) {
      it(`${name}, ${ending}: without an edit`, () => {
        const pending = open(text, 'deferred');
        expect(save(pending.doc, pending).text).toBe(text);
        const loaded = open(text);
        expect(save(loaded.doc, loaded).text).toBe(text);
      });

      it(`${name}, ${ending}: typing beside the card changes that line only`, () => {
        const loaded = open(text);
        expect(nested(loaded.doc).length).toBeGreaterThan(0);
        const out = save(typeBefore(loaded.doc, needle, 'Q'), loaded);
        const cards = (t: string) => t.split(/\r\n|\n/).filter((line) => /[<x]/.test(line));
        expect(cards(out.text)).toEqual(cards(text));
        expect(out.text).toContain(`Q${needle}`);
        expect(out.check).toBe('verified');
      });
    }
  }
});

it('an item left with nothing but its icon is confirmed, and a card at the next opening', () => {
  const loaded = open('- one\n- <svg width="8"><rect/></svg> after\n');
  expect(nested(loaded.doc)).toEqual([]);
  const { pos } = find(loaded.doc, (n) => n.isText && n.text === ' after');
  const { doc } = EditorState.create({ doc: loaded.doc }).tr.delete(pos, pos + ' after'.length);
  const out = save(doc, loaded);
  expect(out.text).toBe('- one\n- <svg width="8"><rect/></svg>\n');
  expect(out.check).toBe('verified');
  expect(nested(open(out.text).doc)).toEqual(['list_item/svg']);
});

describe('an empty paragraph in a tight item does not take in what is below it', () => {
  const empty = (doc: ProseNode): ProseNode => {
    const { pos } = find(doc, (n) => n.isText && n.text === 'aaa');
    return EditorState.create({ doc }).tr.delete(pos, pos + 3).doc;
  };
  const enter = (doc: ProseNode): ProseNode => {
    const { pos } = find(doc, (n) => n.isText && n.text === 'aaa');
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, pos + 3) });
    const type = doc.type.schema.nodes.list_item;
    if (!type) throw new Error('no list item');
    let out = doc;
    splitListItem(type)(state, (tr) => (out = tr.doc));
    return out;
  };
  const structure = (node: ProseNode): unknown => [
    node.type.name,
    node.type.name === RAW_ISLAND
      ? node.attrs.source
      : node.isTextblock
        ? node.textContent
        : node.content.content.map(structure),
  ];
  const BELOW = {
    'an HTML card': '<div>x</div>',
    'a comment card': '<!-- c -->',
    'a list with HTML in code': '- `<img src=x>`',
    'a quote with HTML in code': '> `<img src=x>`',
    'a code block': '```\n<b>\n```',
  };
  for (const [name, below] of Object.entries(BELOW)) {
    for (const eol of ['\n', '\r\n']) {
      it(`${name} (${JSON.stringify(eol)})`, () => {
        const text = `- aaa\n  ${below.replace(/\n/g, '\n  ')}\n- bee\n`.replace(/\n/g, eol);
        for (const edit of [empty, enter]) {
          const loaded = open(text);
          const doc = edit(loaded.doc);
          expect(doc.eq(loaded.doc)).toBe(false);
          const out = save(doc, loaded);
          expect(structure(open(out.text).doc)).toEqual(structure(doc));
          expect(out.check).toBe('verified');
        }
      });
    }
  }
});

it('a comment card in a tight item keeps its lines when the text below it is edited', () => {
  const text = '- one\n  <!--\n\tx\n  -->\n  after\n';
  const loaded = open(text);
  expect(nested(loaded.doc)).toEqual(['list_item/comment']);
  const out = save(typeBefore(loaded.doc, 'after', 'Q'), loaded);
  expect(out.text).toBe(text.replace('after', 'Qafter'));
});

it.each([
  [
    'a quote',
    '> | a | b |\n> |---|:-:|\n> | cell | 2 |\n>\n>  <div>\n>     x\n>   </div>\n>\n> after\n',
  ],
  [
    'a tight item',
    '- one\n  | a | b |\n  |---|:-:|\n  | cell | 2 |\n  <!--\n\tx\n  -->\n  after\n',
  ],
])('a table and a card in %s: typing in either text changes one line', (_name, text) => {
  for (const needle of ['cell', 'after']) {
    const loaded = open(text);
    expect(nested(loaded.doc)).toHaveLength(1);
    const out = save(typeBefore(loaded.doc, needle, 'Q'), loaded);
    expect(out.text).toBe(text.replace(needle, `Q${needle}`));
    expect(out.check).toBe('verified');
  }
});

it('a table lined up by width and a card in one quote both keep their lines', () => {
  const text =
    '> | 名前   | 値  |\n> | ------ | --- |\n> | cell   | 2   | 3 |\n> | 梨     | 4\n>\n>  <div>\n>     x\n>   </div>\n>\n> after\n';
  for (const [needle, before, after] of [
    ['cell', 'cell  ', 'Qcell '],
    ['after', 'after', 'Qafter'],
  ] as const) {
    const loaded = open(text);
    const out = save(typeBefore(loaded.doc, needle, 'Q'), loaded);
    expect(out.text).toBe(text.replace(before, after));
    expect(out.check).toBe('verified');
  }
});

describe('a container that is one card as a whole', () => {
  const WHOLE = [
    ['a quote', '> see [](http://x) here\n>\n> <div>x</div>'],
    ['a list', '- see [](http://x) here\n\n  <div>x</div>'],
  ];
  it.each(WHOLE)('%s: can be moved', (_name, source) => {
    const loaded = open(`${source}\n\none\n\ntwo\n`);
    const { doc } = loaded;
    const whole = doc.child(0);
    expect(whole.type.name).toBe(RAW_ISLAND);
    const moved = EditorState.create({ doc })
      .tr.delete(0, whole.nodeSize)
      .insert(doc.content.size - whole.nodeSize, whole).doc;
    const out = save(moved, loaded);
    expect(out.text).toBe(`one\n\ntwo\n\n${source}\n`);
    expect(out.check).toBe('verified');
  });

  it.each(WHOLE)('%s: the HTML in it is its own', (_name, source) => {
    const whole = open(source).doc.child(0);
    expect(whole.type.name).toBe(RAW_ISLAND);
    expect(holdsOnlyItsIslands(whole, ['<div>x</div>'])).toBe(true);
  });

  it.each(WHOLE)('%s: its source can be edited', (_name, source) => {
    const loaded = open(`${source}\n\none\n`);
    const edited = source.replace('here', 'there');
    const { doc } = EditorState.create({ doc: loaded.doc }).tr.setNodeAttribute(
      0,
      'source',
      edited,
    );
    const out = save(doc, loaded);
    expect(out.text).toBe(`${edited}\n\none\n`);
    expect(out.check).toBe('verified');
  });
});

describe('editing around and in the card', () => {
  it('its source, edited in place, gets the prefix of the container on every line', () => {
    const loaded = open(QUOTE);
    const { pos } = card(loaded.doc);
    const source = '<div>\nnew\n\nlast\n</div>';
    const doc = EditorState.create({ doc: loaded.doc }).tr.setNodeAttribute(
      pos,
      'source',
      source,
    ).doc;
    expect(save(doc, loaded).text).toBe(
      '> Before\n>\n> <div>\n> new\n>\n> last\n> </div>\n>\n> after\n',
    );
  });

  it('deleted, it leaves the rest of the container as it was', () => {
    const loaded = open(QUOTE);
    const { node, pos } = card(loaded.doc);
    const doc = EditorState.create({ doc: loaded.doc }).tr.delete(pos, pos + node.nodeSize).doc;
    expect(save(doc, loaded).text).toBe('> Before\n>\n> after\n');
  });

  /** Runs a list command with the caret in the text `needle`. */
  const run = (
    doc: ProseNode,
    needle: string,
    command: (state: EditorState, dispatch: (tr: EditorState['tr']) => void) => boolean,
  ): ProseNode => {
    const { pos } = find(doc, (n) => n.isText && n.text === needle);
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
    let out = doc;
    expect(command(state, (tr) => (out = tr.doc))).toBe(true);
    return out;
  };

  it('an item that is indented takes its card along', () => {
    const loaded = open(ITEM);
    const type = loaded.doc.type.schema.nodes.list_item;
    if (!type) throw new Error('no list item');
    const out = save(run(loaded.doc, 'two', sinkListItem(type)), loaded);
    expect(out.text).toContain('    <svg width="8">\n      <rect width="8"/>\n    </svg>');
    expect(nested(open(out.text).doc)).toEqual(['list_item/svg']);
    expect(out.check).toBe('verified');
  });

  it('an item lifted out of its list leaves the card without a prefix', () => {
    const loaded = open(ITEM);
    const type = loaded.doc.type.schema.nodes.list_item;
    if (!type) throw new Error('no list item');
    const out = save(run(loaded.doc, 'two', liftListItem(type)), loaded);
    expect(out.text).toBe(
      '- one\n\ntwo\n\n<svg width="8">\n  <rect width="8"/>\n</svg>\n\n- three\n',
    );
  });

  it('a quote made a list item: the card has both prefixes', () => {
    const loaded = open(QUOTE);
    const type = loaded.doc.type.schema.nodes.bullet_list;
    if (!type) throw new Error('no list');
    const out = save(run(loaded.doc, 'after', wrapInList(type)), loaded);
    expect(nested(open(out.text).doc)).toEqual(['blockquote/html']);
    expect(out.text).toContain('> <div class="x">\n>   <b>in</b>\n> </div>');
    expect(out.check).toBe('verified');
  });

  it('text joined below HTML that never closes would vanish into it: reported', () => {
    const loaded = open('> <!-- open\n> x\n\nEnd\n');
    const quote = loaded.doc.child(0);
    const end = loaded.doc.child(1);
    const doc = EditorState.create({ doc: loaded.doc })
      .tr.delete(quote.nodeSize, quote.nodeSize + end.nodeSize)
      .insert(quote.nodeSize - 1, end).doc;
    const out = save(doc, loaded);
    expect(open(out.text).doc.textContent).not.toContain('End');
    expect(out.check).toBe('mismatch');
  });

  it('a container that cannot be held faithfully is one card as a whole, before its first edit', () => {
    const text = '> see [](http://x) here\n>\n> <div>x</div>\n';
    const loaded = open(text, 'deferred');
    expect(nested(loaded.doc)).toEqual(['blockquote/html']);
    const quote = loaded.doc.child(0);
    const [swap] = loaded.verifyNodes(() => [quote]);
    expect(swap?.to.attrs.source).toBe('> see [](http://x) here\n>\n> <div>x</div>');
    expect(save(loaded.doc, loaded).text).toBe(text);
  });
});
