// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * An edited table keeps the way it was written (finding C12): the padding of its cells, whether
 * its pipes are lined up, its delimiter row and its outer pipes. Typing in one cell of a table
 * nobody lined up changes one line.
 */
import { decodeFixture, listFixtureFiles, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { EditorState } from '@milkdown/kit/prose/state';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { loadDocument } from './loader.ts';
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

/** The text after `insert` is typed in front of `needle`. */
function typeBefore(text: string, needle: string, insert: string): string {
  const loaded = loadDocument(transformer, text, detectEol(text));
  let at = -1;
  loaded.doc.descendants((node: ProseNode, pos) => {
    if (at < 0 && node.isText && node.text?.includes(needle)) at = pos + node.text.indexOf(needle);
    return at < 0;
  });
  if (at < 0) throw new Error(`"${needle}" not found`);
  const { doc } = EditorState.create({ doc: loaded.doc }).tr.insertText(insert, at);
  const out = spliceDocument(doc, loaded, (node, style) => transformer.serialize(node, style));
  expect(out.check).toBe('verified');
  return out.text;
}

describe('typing in a cell of a table that is not lined up changes its line only', () => {
  it.each([
    ['the usual compact form', '| a | b |\n|---|---|\n| one | 2 |\n| x | y |\n'],
    ['no padding', '|a|b|\n|-|-|\n|one|2|\n'],
    ['a padded delimiter row', '| a | b |\n| --- | --- |\n| one | 2 |\n| longer | y |\n'],
    ['column alignment', '| a | b | c |\n|:--|:-:|--:|\n| one | 2 | 3 |\n'],
    ['long and uneven dashes', '| a | b |\n|------|:----------:|\n| one | 2 |\n'],
    ['no outer pipes', 'a | b\n--- | ---\none | 2\n'],
    ['no outer pipes, compact', 'a | b\n-|-\none | 2\n'],
    ['a pipe in a cell', '| a\\|b | c |\n|---|---|\n| one | `x\\|y` |\n'],
    ['in a quote', '> | a | b |\n> |---|---|\n> | one | 2 |\n'],
    ['CRLF', '| a | b |\r\n|---|---|\r\n| one | 2 |\r\n'],
    ['an empty cell', '| a | b |\n|---|---|\n| one |  |\n'],
  ])('%s', (_name, text) => {
    expect(typeBefore(text, 'one', 'Q')).toBe(text.replace('one', 'Qone'));
  });
});

describe('a table with rows of other lengths than its header', () => {
  const LONG = {
    'a row longer than the header': '| a | b |\n|---|---|\n| one | 2 | 3 |\n| x | y |\n',
    'the same, no outer pipes': 'a | b\n--- | ---\none | 2 | 3\n',
    'the same, column alignment': '| a | b |\n|:--|--:|\n| one | 2 | 3 | 4 |\n',
    'a header of one cell': '| a |\n|---|\n| one | 2 |\n',
  };
  it.fails.each(Object.entries(LONG))('%s: it is editable, and one line changes', (_name, text) => {
    const loaded = loadDocument(transformer, text, detectEol(text));
    expect(loaded.blocks.map((b) => b.status)).not.toContain('island');
    expect(typeBefore(text, 'one', 'Q')).toBe(text.replace('one', 'Qone'));
  });
});

it('a row shorter than the header is not filled up', () => {
  const text = '| a | b | c |\n|---|---|---|\n| one | 2 |\n';
  expect(typeBefore(text, 'one', 'Q')).toBe(text.replace('one', 'Qone'));
});

it.fails('no table in the fixtures is an island', () => {
  const tables: string[] = [];
  const islands: string[] = [];
  for (const file of listFixtureFiles()) {
    if (manifest.find((m) => m.file === file)?.utf8 === false) continue;
    const { text } = decodeFixture(readFixtureBytes(file));
    for (const block of loadDocument(transformer, text, detectEol(text)).blocks) {
      if (block.type !== 'table') continue;
      tables.push(file);
      if (block.status === 'island') islands.push(`${file}: ${block.slice}`);
    }
  }
  expect(tables.length).toBeGreaterThan(5);
  expect(islands).toEqual([]);
});

describe('a table that is lined up stays lined up', () => {
  it.each([
    [
      'the delimiter row not padded',
      '| Name  | V   |\n|-------|-----|\n| alpha | one |\n',
      '| Name  | V    |\n|-------|------|\n| alpha | Qone |\n',
    ],
    [
      'no padding',
      '|Name |V  |\n|-----|---|\n|alpha|one|\n',
      '|Name |V   |\n|-----|----|\n|alpha|Qone|\n',
    ],
    [
      'with column alignment',
      '| Name  |   V |\n|:------|----:|\n| alpha | one |\n',
      '| Name  |    V |\n|:------|-----:|\n| alpha | Qone |\n',
    ],
  ])('%s', (_name, text, expected) => {
    expect(typeBefore(text, 'one', 'Q')).toBe(expected);
  });

  it('the delimiter row padded', () => {
    const text = '| Name  | V   |\n| ----- | --- |\n| alpha | one |\n';
    expect(typeBefore(text, 'one', 'Q')).toBe(
      '| Name  | V    |\n| ----- | ---- |\n| alpha | Qone |\n',
    );
  });

  it('room in the column is used up first', () => {
    const text = '| Name  | Value |\n| ----- | ----- |\n| alpha | one   |\n';
    expect(typeBefore(text, 'one', 'Q')).toBe(text.replace('one  ', 'Qone '));
  });
});

describe('outer pipes come back where a row could be read as something else', () => {
  it.each(['# ', '- ', '1. ', '> '])('a first cell that starts with "%s"', (start) => {
    const out = typeBefore('a | b\n--- | ---\none | 2\n', 'one', start);
    expect(transformer.parse(out).map((b) => b.type)).toEqual(['table']);
  });
});
