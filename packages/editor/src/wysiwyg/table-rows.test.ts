// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Rows of a table nobody touched keep their line (MH-40, ADR-0067), and an edit in the live
 * editor, with the plugins that keep tables regular, adds no column.
 */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import { editorViewCtx } from '@milkdown/kit/core';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { EditorState } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { displayWidth } from './display-width.ts';
import { createHeadlessEditor } from './headless.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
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

/** Shows `text` in the live view, with all its plugins. */
function show(text: string): LoadedDocument {
  const loaded = loadDocument(transformer, text, detectEol(text));
  view.updateState(EditorState.create({ doc: loaded.doc, plugins: view.state.plugins }));
  return loaded;
}
function save(loaded: LoadedDocument): string {
  const out = spliceDocument(view.state.doc, loaded, (node, style) =>
    transformer.serialize(node, style),
  );
  expect(out.check).toBe('verified');
  return out.text;
}
/** Replaces the text `from` with `to` where it stands in a cell. */
function replace(from: string, to: string): void {
  let at = -1;
  view.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isText && node.text?.includes(from)) at = pos + node.text.indexOf(from);
    return at < 0;
  });
  if (at < 0) throw new Error(`"${from}" not found`);
  view.dispatch(
    to
      ? view.state.tr.insertText(to, at, at + from.length)
      : view.state.tr.delete(at, at + from.length),
  );
}
function edited(text: string, from: string, to: string): string {
  const loaded = show(text);
  replace(from, to);
  return save(loaded);
}
const cells = (doc: ProseNode): string[][] => {
  const rows: string[][] = [];
  doc.descendants((node) => {
    if (/^table_(header_)?row$/.test(node.type.name))
      rows.push(node.content.content.map((cell) => cell.textContent));
    return true;
  });
  return rows;
};

const CJK = '| 名前   | 値  |\n| ------ | --- |\n| りんご | one |\n| 梨     | two |\n';

describe('an edit through the live view adds no column', () => {
  it.each([
    ['one longer row', '| a | b |\n|---|---|\n| one | 2 | 3 |\n'],
    ['a longer row among others', '| a | b |\n|---|---|\n| one | 2 | 3 |\n| x | y |\n'],
    ['column alignment', '| a | b |\n|:-:|--:|\n| one | 2 | 3 | 4 |\n| x | y |\n'],
    ['a shorter row', '| a | b | c |\n|---|---|---|\n| one | 2 | 3 |\n| x |\n'],
    ['CRLF', '| a | b |\r\n|---|---|\r\n| one | 2 | 3 |\r\n'],
  ])('%s', (_name, text) => {
    const { doc } = show(text);
    const before = cells(doc).map((row) => row.filter((cell) => cell !== ''));
    replace('one', 'Qone');
    // The names of the columns stay above their columns.
    const [head, ...rows] = cells(view.state.doc);
    expect(head?.slice(0, 2)).toEqual(before[0]?.slice(0, 2));
    expect(rows[0]?.[0]).toBe('Qone');
    expect(edited(text, 'one', 'Qone')).toBe(text.replace('one', 'Qone'));
  });

  it('text typed in the cell above the longer row gives the table a column', () => {
    const loaded = show('| a | b |\n|---|---|\n| one | 2 | 3 |\n');
    view.dispatch(view.state.tr.insertText('c', cellEnd(0, 2)));
    expect(save(loaded)).toBe('| a | b | c |\n|---|---|---|\n| one | 2 | 3 |\n');

    const bare = show('a | b\n--- | --:\none | 2 | 3\n');
    view.dispatch(view.state.tr.insertText('c', cellEnd(0, 2)));
    expect(save(bare)).toBe('a | b | c\n--- | --: | ---\none | 2 | 3\n');
  });
});

/** The position at the end of the text in a cell. */
function cellEnd(row: number, column: number): number {
  let end = -1;
  view.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return true;
    let at = pos + 1;
    for (let i = 0; i < row; i++) at += node.child(i).nodeSize;
    const line = node.child(row);
    at += 1;
    for (let i = 0; i <= column; i++) at += line.child(i).nodeSize;
    end = at - 2;
    return false;
  });
  return end;
}

describe('displayWidth', () => {
  it.each([
    ['abc', 3],
    ['Tiếng Việt', 10],
    ['Tiếng Việt'.normalize('NFD'), 10],
    ['漢字かな', 8],
    ['한국어', 6],
    ['ｱｲｳ', 3],
    ['，。', 4],
    ['👍🏽', 2],
    ['👩‍👩‍👧', 2],
    ['✔️ ok', 5],
    ['a\u200bb', 2],
    ['→ α', 3],
  ])('%s: %i', (text, width) => {
    expect(displayWidth(text)).toBe(width);
  });
});

describe('rows nobody touched keep their line', () => {
  it.each([
    ['CJK text lined up by width, and there is room', CJK, '梨 ', '梨x', '| 梨x    |'],
    ['a pipe in front only', '| a | b\n|---|---\n| one | 2\n| x | y\n', 'one', 'Qone', ''],
    ['a pipe at the end only', 'a | b |\n---|---|\none | 2 |\nx | y |\n', 'one', 'Qone', ''],
    [
      'spaces at the end of a row',
      '| a | b |  \n|---|---|\n| one | 2 |\n| x | y | \n',
      'one',
      'Qone',
      '',
    ],
    ['uneven spaces', '| a |  b |\n|---|---|\n| one | 2 |\n|   x | y   |\n', 'one', 'Qone', ''],
    [
      'lined up except for one row',
      '| a     | b   |\n|-------|-----|\n| one   | 2   |\n| far too long | y |\n',
      'one  ',
      'Qone ',
      '',
    ],
    [
      'rows that start with bold and code, no outer pipes',
      'a | b\n--- | ---\n**x** | 1\none | 2\n`y` | 3\n',
      'one',
      'Qone',
      '',
    ],
    [
      'other markers in another row',
      '| a | b |\n|---|---|\n| _x_ | &amp; |\n| one | *y* |\n',
      'one',
      'Qone',
      '',
    ],
  ])('%s', (_name, text, from, to, line) => {
    const out = edited(text, from.trim(), to.trim());
    if (line) {
      const lines = text
        .split('\n')
        .map((l) => (l.startsWith('| 梨') ? l.replace('| 梨     |', line) : l));
      expect(out).toBe(lines.join('\n'));
    } else expect(out).toBe(text.replace(from, to));
  });

  it('CJK text lined up by width stays so when a column grows', () => {
    expect(edited(CJK, '梨', '洋梨です')).toBe(
      '| 名前     | 値  |\n| -------- | --- |\n| りんご   | one |\n| 洋梨です | two |\n',
    );
  });

  it('a column does not shrink with its longest cell', () => {
    const text = '| Name  | V   |\n| ----- | --- |\n| alpha | one |\n| b     | c   |\n';
    expect(edited(text, 'alpha', 'al')).toBe(text.replace('alpha', 'al   '));
  });

  it('without a pipe in front, a first column on the right is not filled from the left', () => {
    // Leading spaces on the first line are not part of the table: the block would begin later.
    expect(edited('k   | v\n--: | ---\nk   | w\n', 'w', 'longer')).toBe(
      'k   | v\n--: | ---\nk   | longer\n',
    );
    expect(edited('k   | v  |\n--: | ---|\nk   | w  |\n', 'k', 'longer')).toMatch(/^longer \| v/);
  });

  it('two tables in one quote keep the style each of them has', () => {
    const text =
      '> | a | b |\n> |---|---|\n> | one | 2 |\n>\n> | c | d |\n> | :-- | --: |\n> | x | y |\n';
    expect(edited(text, 'one', 'Qone')).toBe(text.replace('one', 'Qone'));
  });

  it('a deleted row leaves the others alone', () => {
    const loaded = show(CJK);
    view.dispatch(view.state.tr.delete(...rowRange(2)));
    expect(save(loaded)).toBe(CJK.replace('| 梨     | two |\n', ''));
  });

  it('what the editor cannot hold still makes a card of the table', () => {
    const { blocks } = show('| a | b |\n|---|---|\n| [](http://x) | 2 |\n');
    expect(blocks.map((b) => b.status)).toEqual(['island']);
  });
});

function rowRange(row: number): [number, number] {
  let range: [number, number] = [0, 0];
  view.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return true;
    let at = pos + 1;
    for (let i = 0; i < row; i++) at += node.child(i).nodeSize;
    range = [at, at + node.child(row).nodeSize];
    return false;
  });
  return range;
}
