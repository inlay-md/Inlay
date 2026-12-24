// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Splice gaps (finding C9, ADR-0052): a gap belongs to a pair of neighbours, and the
 * splice parses its own result. Every case states the text a reader would get back
 * from disk, then checks that it parses to the blocks the editor shows.
 */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import { editorViewCtx } from '@milkdown/kit/core';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
import { type SpliceResult, spliceDocument } from './splice.ts';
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

const serialize = (
  node: Parameters<BlockTransformer['serialize']>[0],
  style: Parameters<BlockTransformer['serialize']>[1],
) => transformer.serialize(node, style);

/** Loads `text` into the shared view; the live nodes are the loaded ones (identity kept). */
function open(text: string): LoadedDocument {
  const loaded = loadDocument(transformer, text, detectEol(text));
  view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, loaded.doc.content));
  return loaded;
}

const splice = (loaded: LoadedDocument): SpliceResult =>
  spliceDocument(view.state.doc, loaded, serialize);

/** ProseMirror position of the top-level child at `index`. */
function posOf(index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += view.state.doc.child(i).nodeSize;
  return pos;
}

function deleteBlock(index: number): void {
  const from = posOf(index);
  view.dispatch(view.state.tr.delete(from, from + view.state.doc.child(index).nodeSize));
}

function toParagraph(index: number): void {
  const paragraph = view.state.schema.nodes.paragraph;
  if (!paragraph) throw new Error('no paragraph node');
  view.dispatch(view.state.tr.setNodeMarkup(posOf(index), paragraph));
}

function insertBlock(index: number, node: ProseNode): void {
  const pos = index >= view.state.doc.childCount ? view.state.doc.content.size : posOf(index);
  view.dispatch(view.state.tr.insert(pos, node));
}

function paragraph(text: string): ProseNode {
  const node = view.state.schema.nodes.paragraph?.create(null, view.state.schema.text(text));
  if (!node) throw new Error('no paragraph node');
  return node;
}

/** Top-level mdast types of `text`, as a reopen would see them. */
const kinds = (text: string): string[] => transformer.parse(text).map((b) => b.type);

/** Top-level node types of the live document, in mdast names. */
const MDAST: Record<string, string> = {
  paragraph: 'paragraph',
  heading: 'heading',
  hr: 'thematicBreak',
  code_block: 'code',
  bullet_list: 'list',
  ordered_list: 'list',
  blockquote: 'blockquote',
};
function liveKinds(): string[] {
  const out: string[] = [];
  view.state.doc.forEach((child) => {
    out.push(MDAST[child.type.name] ?? child.type.name);
  });
  return out;
}

describe('splice gaps (C9)', () => {
  it('deleting a heading that sat one newline above a paragraph leaves two paragraphs', () => {
    const loaded = open('A\n\n# H\nB\n');
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('A\n\nB\n');
    expect(kinds(out.text)).toEqual(['paragraph', 'paragraph']);
    expect(out.removed).toBe(1);
  });

  it('a heading turned into a paragraph one newline above a paragraph stays its own block', () => {
    const loaded = open('# H\nB\n');
    toParagraph(0);
    const out = splice(loaded);
    expect(out.text).toBe('H\n\nB\n');
    expect(kinds(out.text)).toEqual(['paragraph', 'paragraph']);
  });

  it('a heading directly above a rule: as a paragraph it does not become a setext heading', () => {
    const loaded = open('# H\n---\n');
    expect(kinds(loaded.text)).toEqual(['heading', 'thematicBreak']);
    toParagraph(0);
    const out = splice(loaded);
    expect(out.text).toBe('H\n\n---\n');
    expect(kinds(out.text)).toEqual(['paragraph', 'thematicBreak']);
  });

  it('a heading directly above a rule: deleted, the rule does not underline the paragraph before', () => {
    const loaded = open('A\n\n# H\n---\n');
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n---\n');
    expect(kinds(out.text)).toEqual(['paragraph', 'thematicBreak']);
  });

  it('a new blank-line gap uses the line ending of a CRLF document', () => {
    const loaded = open('A\r\n\r\n# H\r\nB\r\n');
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('A\r\n\r\nB\r\n');
  });

  it('a block moved above its old neighbour does not bring the old gap along', () => {
    const loaded = open('# One\nfirst\n\n# Two\nsecond\n');
    // Move "second" between "# One" and "first": its old gap (one newline) was to "# Two".
    const node = view.state.doc.child(3);
    deleteBlock(3);
    insertBlock(1, node);
    const out = splice(loaded);
    expect(kinds(out.text)).toEqual(liveKinds());
    expect(out.text).toBe('# One\n\nsecond\n\nfirst\n\n# Two\n');
  });

  it('editing a block in place keeps the tight gaps on both sides', () => {
    const loaded = open('A\n# H\nB\n');
    view.dispatch(view.state.tr.insertText('x', posOf(1) + 2));
    const out = splice(loaded);
    expect(out.text).toBe('A\n# Hx\nB\n');
    expect(out.changed).toBe(1);
  });

  it('gaps of untouched pairs survive, whitespace and all, next to an edit', () => {
    const text = 'A  \n\n\n# H\nB\n \nC\n';
    const loaded = open(text);
    view.dispatch(view.state.tr.insertText('x', posOf(3) + 2));
    const out = splice(loaded);
    expect(out.text).toBe('A  \n\n\n# H\nB\n \nCx\n');
  });
});

describe('the splice checks its own result (ADR-0052)', () => {
  it('a paragraph added after an unclosed fence is not swallowed by the fence', () => {
    const loaded = open('A\n\n```js\ncode\n');
    insertBlock(2, paragraph('After.'));
    const out = splice(loaded);
    expect(kinds(out.text)).toEqual(['paragraph', 'code', 'paragraph']);
    expect(out.text).toBe('A\n\n```js\ncode\n```\n\nAfter.\n');
    expect(out.check).toBe('repaired');
  });

  it('the final line ending survives when it sat inside an unclosed fence (CRLF)', () => {
    const loaded = open('A\r\n\r\n```js\r\ncode\r\n');
    insertBlock(2, paragraph('After.'));
    expect(splice(loaded).text).toBe('A\r\n\r\n```js\r\ncode\r\n```\r\n\r\nAfter.\r\n');
  });

  it('a list renumbered to start at 2 cannot interrupt the paragraph one newline above it', () => {
    const loaded = open('A\n1. x\n');
    expect(kinds(loaded.text)).toEqual(['paragraph', 'list']);
    // Still a list in the same place, so the pair rule keeps the gap: "A\n2. x" is one paragraph.
    const list = view.state.doc.child(1);
    view.dispatch(view.state.tr.setNodeMarkup(posOf(1), null, { ...list.attrs, order: 2 }));
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n2. x\n');
    expect(kinds(out.text)).toEqual(['paragraph', 'list']);
    expect(out.check).toBe('repaired');
    expect(out.mismatches).toBe(0);
  });

  it('an untouched document is not parsed again', () => {
    const loaded = open('A\n# H\nB\n');
    const out = splice(loaded);
    expect(out.text).toBe(loaded.text);
    expect(out.check).toBe('clean');
  });

  it('an ordinary edit passes the check without a repair', () => {
    const loaded = open('A\n\n# H\nB\n');
    deleteBlock(1);
    expect(splice(loaded).check).toBe('verified');
  });

  it('a parser that throws does not stop the splice: the text comes back, flagged', () => {
    const loaded = open('A\n\n# H\nB\n');
    deleteBlock(1);
    const broken: LoadedDocument = {
      ...loaded,
      outline: () => {
        throw new Error('parser gave up');
      },
    };
    const out = spliceDocument(view.state.doc, broken, serialize);
    expect(out.text).toBe('A\n\nB\n');
    expect(out.check).toBe('mismatch');
    expect(out.mismatches).toBe(1);
    expect(out.repaired).toBe(0);
  });

  it('a result it cannot repair is reported, not hidden', () => {
    // Front matter is only front matter on the first line; a block typed above it changes what it is.
    const loaded = open('---\ntitle: x\n---\n\nBody\n');
    expect(loaded.blocks[0]?.kind).toBe('frontmatter');
    insertBlock(0, paragraph('Above.'));
    const out = splice(loaded);
    expect(out.check).toBe('mismatch');
    expect(out.mismatches).toBeGreaterThan(0);
  });
});
