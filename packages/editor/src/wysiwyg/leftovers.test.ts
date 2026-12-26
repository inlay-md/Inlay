// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/** What structural edits left behind in the file or lost from it (MH-41). */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import { editorViewCtx } from '@milkdown/kit/core';
import { joinBackward } from '@milkdown/kit/prose/commands';
import { DOMParser, DOMSerializer, type Node as ProseNode } from '@milkdown/kit/prose/model';
import { splitListItem } from '@milkdown/kit/prose/schema-list';
import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
import { RAW_ISLAND } from './schema.ts';
import { spliceDocument } from './splice.ts';
import { installDomShims } from './test-dom.ts';
import { BlockTransformer } from './transformer.ts';

installDomShims();

let editor: Editor;
let transformer: BlockTransformer;
let view: EditorView;

beforeAll(async () => {
  const root = document.createElement('div');
  document.body.append(root);
  editor = await createHeadlessEditor(root);
  transformer = editor.action((ctx) => new BlockTransformer(ctx));
  view = editor.action((ctx) => ctx.get(editorViewCtx));
}, 30_000);

afterAll(async () => {
  await editor.destroy();
});

function show(text: string): LoadedDocument {
  const loaded = loadDocument(transformer, text, detectEol(text));
  view.updateState(EditorState.create({ doc: loaded.doc, plugins: view.state.plugins }));
  return loaded;
}
function save(loaded: LoadedDocument): string {
  const out = spliceDocument(view.state.doc, loaded, (node, style) =>
    transformer.serialize(node, style),
  );
  expect(['clean', 'verified']).toContain(out.check);
  return out.text;
}
/** The position in front of the text `needle`. */
function at(needle: string): number {
  let found = -1;
  view.state.doc.descendants((node: ProseNode, pos) => {
    if (found < 0 && node.isText && node.text?.includes(needle))
      found = pos + node.text.indexOf(needle);
    return found < 0;
  });
  if (found < 0) throw new Error(`"${needle}" not found`);
  return found;
}
const caretAfter = (text: string) => {
  const { state } = view;
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, at(text) + text.length)));
};
const enter = () => {
  const type = view.state.schema.nodes.list_item;
  if (!type) throw new Error('no list item');
  expect(splitListItem(type)(view.state, view.dispatch)).toBe(true);
};
const backspace = () => expect(joinBackward(view.state, view.dispatch)).toBe(true);

describe('an empty paragraph the user leaves in a container is not written', () => {
  it.each([
    ['above a card in a tight item', '- aaa\n  <div>x</div>\n- bee\n'],
    ['above a card in a loose item', '- aaa\n\n  <div>x</div>\n\n- bee\n'],
    ['above a nested list', '- aaa\n  - in\n- bee\n'],
    ['at the end of an item', '- aaa\n- bee\n'],
    ['CRLF', '- aaa\r\n  <div>x</div>\r\n- bee\r\n'],
  ])('%s: Enter, then Backspace', (_name, text) => {
    const loaded = show(text);
    caretAfter('aaa');
    enter();
    backspace();
    expect(save(loaded)).toBe(text);
  });

  it('in a quote', () => {
    const loaded = show('> aaa\n>\n> bee\n');
    const empty = view.state.schema.nodes.paragraph?.create();
    if (!empty) throw new Error('no paragraph');
    view.dispatch(view.state.tr.insert(at('aaa') + 4, empty));
    expect(save(loaded)).toBe('> aaa\n>\n> bee\n');
  });

  it('beside a table lined up by width and a card, which keep their lines', () => {
    const text =
      '> aaa\n>\n> | 名前   | 値 | \n> | ------ | -- |\n> | りんご | b  |\n>\n>  <div>\n>     x\n>   </div>\n>\n> end\n';
    const loaded = show(text);
    const empty = view.state.schema.nodes.paragraph?.create();
    if (!empty) throw new Error('no paragraph');
    view.dispatch(view.state.tr.insert(at('aaa') + 4, empty));
    expect(save(loaded)).toBe(text);
    view.dispatch(view.state.tr.insertText('Q', at('b')));
    expect(save(loaded)).toBe(text.replace('b  |', 'Qb |'));
  });

  it('one that is in the file stays when something beside it is edited', () => {
    const text = '- aaa\n\n  <br />\n\n  bee\n';
    const loaded = show(text);
    view.dispatch(view.state.tr.insertText('Q', at('bee')));
    expect(save(loaded)).toBe(text.replace('bee', 'Qbee'));
  });

  /** Types in the empty paragraph below `needle` and takes it back, as undo does. */
  const typeAndUndo = (needle: string) => {
    const pos = at(needle) + needle.length + 2;
    expect(view.state.doc.resolve(pos).parent.content.size).toBe(0);
    const before = view.state.doc;
    const tr = view.state.tr.insertText('x', pos);
    const back = tr.steps.map((step, i) => step.invert(tr.docs[i] ?? before)).reverse();
    view.dispatch(tr);
    const undo = view.state.tr;
    for (const step of back) undo.step(step);
    view.dispatch(undo);
    expect(view.state.doc.eq(before)).toBe(true);
  };

  it.each([
    ['in an item', '- aaa\n\n  <br />\n\n  bee\n'],
    ['in a quote', '> aaa\n>\n> <br />\n>\n> bee\n'],
    ['one of two', '- aaa\n\n  <br />\n\n  bee\n\n  <br />\n\n  end\n'],
    ['in a nested list, CRLF', '- top\r\n  - aaa\r\n\r\n    <br />\r\n\r\n    bee\r\n'],
  ])('one from the file stays after typing in it and undoing: %s', (_name, text) => {
    const loaded = show(text);
    typeAndUndo('aaa');
    expect(save(loaded)).toBe(text);
    view.dispatch(view.state.tr.insertText('Q', at('bee')));
    expect(save(loaded)).toBe(text.replace('bee', 'Qbee'));
  });

  it('a new one beside one from the file is not written', () => {
    const text = '- aaa\n\n  <br />\n\n  bee\n';
    const loaded = show(text);
    const empty = view.state.schema.nodes.paragraph?.create();
    if (!empty) throw new Error('no paragraph');
    view.dispatch(view.state.tr.insert(at('bee') + 4, empty));
    expect(save(loaded)).toBe(text);
  });

  // From the review of #48: a line `<br />` that is no empty paragraph between blocks makes no room
  // for one the user leaves.
  it.fails.each([
    ['in a code sample', '- aaa\n\n  ```\n  <br />\n  ```\n- bee\n', 'aaa'],
    ['in a code sample in a quote', '> aaa\n>\n> - in\n>\n>   ```\n>   <br />\n>   ```\n', 'in'],
    ['inside a card', '- aaa\n\n  <div>\n  <br />\n  </div>\n- bee\n', 'aaa'],
    ['right below text', '- aaa\n  <br />\n- bee\n', 'bee'],
  ])('a <br /> %s does not count: Enter, then Backspace', (_name, text, needle) => {
    const loaded = show(text);
    caretAfter(needle);
    enter();
    backspace();
    expect(save(loaded)).toBe(text);
  });

  it.fails('nor does an empty item that was filled in', () => {
    const loaded = show('- <br />\n- bee\n');
    // List, item, paragraph: the first place for text.
    expect(view.state.doc.resolve(3).parent.type.name).toBe('paragraph');
    view.dispatch(view.state.tr.insertText('new', 3));
    caretAfter('bee');
    enter();
    backspace();
    expect(save(loaded)).toBe('- new\n- bee\n');
  });

  it('an empty item from the file stays when another item is edited', () => {
    const loaded = show('- <br />\n- bee\n');
    view.dispatch(view.state.tr.insertText('Q', at('bee')));
    expect(save(loaded)).toBe('- <br />\n- Qbee\n');
  });

  it('an empty item is still an item', () => {
    const loaded = show('- aaa\n- bee\n');
    caretAfter('aaa');
    enter();
    expect(transformer.outline(save(loaded))).toHaveLength(1);
    expect(save(loaded)).toBe('- aaa\n- <br />\n- bee\n');
  });
});

describe('a task that keeps only its card keeps its checkbox', () => {
  it.each([
    ['done', '- [x] aaa\n\n  <div>x</div>\n- [ ] b\n', '- [x] <br />\n\n  <div>x</div>\n- [ ] b\n'],
    ['open', '- [ ] aaa\n  <div>x</div>\n', '- [ ] <br />\n\n  <div>x</div>\n'],
  ])('%s', (_name, text, expected) => {
    const loaded = show(text);
    const from = at('aaa') - 1;
    view.dispatch(view.state.tr.delete(from, from + 5));
    expect(view.state.doc.child(0).child(0).child(0).type.name).toBe(RAW_ISLAND);
    expect(save(loaded)).toBe(expected);
  });

  it('an ordinary item may start with its card', () => {
    const loaded = show('- aaa\n\n  <div>x</div>\n');
    const from = at('aaa') - 1;
    view.dispatch(view.state.tr.delete(from, from + 5));
    expect(save(loaded)).toBe('- <div>x</div>\n');
  });
});

describe('a block that is moved or copied keeps the way it was written', () => {
  /** Moves the first block behind the second, after the edit. */
  const swapFirst = () => {
    const [a, b] = [view.state.doc.child(0), view.state.doc.child(1)];
    view.dispatch(view.state.tr.replaceWith(0, a.nodeSize + b.nodeSize, [b, a]));
  };

  it.each([
    [
      'a list with other markers',
      'A\n\n* one\n* two\n\nB\n\n- x\n\nC\n\n- y\n',
      '* Qone\n* two\n\nA\n\nB\n\n- x\n\nC\n\n- y\n',
    ],
    [
      'a heading written with a line',
      'A\n\none\n===\n\nB\n\n# x\n',
      'Qone\n====\n\nA\n\nB\n\n# x\n',
    ],
  ])('%s, edited and moved over its neighbour', (_name, text, expected) => {
    const loaded = show(text);
    view.dispatch(view.state.tr.insertText('Q', at('one')));
    swapFirst();
    expect(save(loaded)).toBe(expected);
  });

  it.each([
    ['a list with code in it', '   - a\n\n      deep'],
    ['a fence with an info string', '  ```js x=1\n  code\n  ```'],
  ])('a copy of an indented card keeps its first indent: %s', (_name, source) => {
    const loaded = show(`A\n\n${source}\n\nB\n`);
    const card = view.state.doc.child(1);
    expect(card.type.name).toBe(RAW_ISLAND);
    const copy = card.type.create({ ...card.attrs });
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, copy));
    expect(save(loaded)).toBe(`A\n\n${source}\n\nB\n\n${source}\n`);
  });

  const DEEP = 'A\n\n   - a\n\n      deep\n\nB\n';
  const deepCard = () => {
    const card = view.state.doc.child(1);
    expect(card.type.name).toBe(RAW_ISLAND);
    return card;
  };

  it('a copy of an indented card that is edited keeps its first indent', () => {
    const loaded = show(DEEP);
    const card = deepCard();
    const end = view.state.doc.content.size;
    view.dispatch(view.state.tr.insert(end, card.type.create({ ...card.attrs })));
    const source = String(card.attrs.source).replace('deep', 'deeper');
    view.dispatch(view.state.tr.setNodeAttribute(end, 'source', source));
    expect(save(loaded)).toBe(`${DEEP}\n   - a\n\n      deeper\n`);
  });

  it('and one that comes back from the clipboard', () => {
    const loaded = show(DEEP);
    const { schema } = view.state;
    const dom = document.createElement('div');
    dom.append(DOMSerializer.fromSchema(schema).serializeNode(deepCard()));
    const pasted = DOMParser.fromSchema(schema).parse(dom).child(0);
    const source = String(pasted.attrs.source).replace('deep', 'deeper');
    const edited = pasted.type.create({ ...pasted.attrs, source });
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, edited));
    expect(save(loaded)).toBe(`${DEEP}\n   - a\n\n      deeper\n`);
  });

  it('the card itself, edited where it stands, gets no second indent', () => {
    const loaded = show(DEEP);
    const source = String(deepCard().attrs.source).replace('deep', 'deeper');
    view.dispatch(
      view.state.tr.setNodeAttribute(view.state.doc.child(0).nodeSize, 'source', source),
    );
    expect(save(loaded)).toBe(DEEP.replace('deep', 'deeper'));
  });
});
