// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Verify before the first edit (finding C10). The page opens a document with every
 * block still pending verification and verifies in idle slices. A block the editor
 * cannot hold faithfully becomes an island when its turn comes; these cases edit
 * such a block before that, the way a fast user or a mode switch does, and state
 * what must be saved: every byte the user did not change.
 *
 * The cases marked `it.fails` describe the defect: they fail on the editor as it is
 * and become plain cases with the fix.
 */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import { editorViewCtx } from '@milkdown/kit/core';
import { history, undo } from '@milkdown/kit/prose/history';
import { EditorState, type Plugin } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { type IslandSwap, type LoadedDocument, loadDocument } from './loader.ts';
import { RAW_ISLAND } from './schema.ts';
import { spliceDocument } from './splice.ts';
import { installDomShims } from './test-dom.ts';
import { BlockTransformer } from './transformer.ts';

installDomShims();

let editor: Editor;
let transformer: BlockTransformer;
let view: EditorView;
let basePlugins: readonly Plugin[] = [];

beforeAll(async () => {
  const root = document.createElement('div');
  document.body.append(root);
  editor = await createHeadlessEditor(root);
  transformer = editor.action((ctx) => new BlockTransformer(ctx));
  view = editor.action((ctx) => ctx.get(editorViewCtx));
  basePlugins = view.state.plugins;
}, 30_000);

afterAll(async () => {
  await editor.destroy();
});

const serialize = (
  node: Parameters<BlockTransformer['serialize']>[0],
  style: Parameters<BlockTransformer['serialize']>[1],
) => transformer.serialize(node, style);

/** Swaps rejected blocks for their islands in the live document, as the page does. */
function applySwaps(swaps: IslandSwap[]): void {
  let tr = view.state.tr;
  for (const swap of swaps) {
    view.state.doc.forEach((child, offset) => {
      if (child === swap.from) {
        tr = tr.replaceWith(
          tr.mapping.map(offset),
          tr.mapping.map(offset + child.nodeSize),
          swap.to,
        );
      }
    });
  }
  if (tr.docChanged) view.dispatch(tr);
}

/** Opens `text` the way the page does: every block is still pending verification. */
function openDeferred(text: string, extra: Plugin[] = []): LoadedDocument {
  const loaded = loadDocument(transformer, text, detectEol(text), { verify: 'deferred' });
  view.updateState(
    EditorState.create({
      schema: view.state.schema,
      doc: loaded.doc,
      plugins: [...basePlugins, ...extra],
    }),
  );
  return loaded;
}

/** The idle pass: verifies whatever is still pending and applies its swaps. */
function idlePass(loaded: LoadedDocument): void {
  applySwaps(loaded.verify());
}

const save = (loaded: LoadedDocument): string =>
  spliceDocument(view.state.doc, loaded, serialize).text;

/** Position just after the first occurrence of `needle` in the document's text. */
function after(needle: string): number {
  let pos = -1;
  view.state.doc.descendants((node, p) => {
    const at = node.isText ? (node.text?.indexOf(needle) ?? -1) : -1;
    if (pos < 0 && at >= 0) pos = p + at + needle.length;
    return pos < 0;
  });
  if (pos < 0) throw new Error(`"${needle}" not found`);
  return pos;
}

function blockTypes(): string[] {
  const out: string[] = [];
  view.state.doc.forEach((child) => {
    out.push(child.type.name);
  });
  return out;
}

// The editor's code block keeps a language but no other info-string text, so this fence
// does not round-trip: verification turns it into an island.
const FENCE = '```js {1,2} title="x"\ncode\n```';
// A link without text has nothing to carry its mark: the editor's paragraph loses it.
const EMPTY_LINK = 'see [](http://example.com/a) here';

describe('a block pending verification is verified before its first edit (C10)', () => {
  it('the premise: the idle pass turns these blocks into islands', () => {
    const loaded = loadDocument(transformer, `${FENCE}\n\n${EMPTY_LINK}\n`, '\n');
    expect(loaded.blocks.map((b) => b.kind)).toEqual(['mismatch', 'mismatch']);
  });

  it.fails('typing into a lossy block before the idle pass keeps the bytes the user did not change', () => {
    const text = `Intro\n\n${FENCE}\n\nOutro\n`;
    const loaded = openDeferred(text);
    expect(loaded.stats.pending).toBe(3);
    view.dispatch(view.state.tr.insertText('!', after('code')));
    // Saved at once, before the idle pass: the info string must still be there.
    expect(save(loaded)).toBe(text);
    idlePass(loaded);
    expect(save(loaded)).toBe(text);
    expect(blockTypes()).toEqual(['paragraph', RAW_ISLAND, 'paragraph']);
  });

  it.fails('a paragraph that loses a link in the editor is not rewritten by an early edit', () => {
    const text = `${EMPTY_LINK}\n\nNext\n`;
    const loaded = openDeferred(text);
    view.dispatch(view.state.tr.insertText('!', after('here')));
    expect(save(loaded)).toBe(text);
    idlePass(loaded);
    expect(save(loaded)).toBe(text);
  });

  it.fails('joining a lossy block to the block before it is refused the same way', () => {
    const text = `Before\n\n${EMPTY_LINK}\n`;
    const loaded = openDeferred(text);
    // Backspace at the start of the second paragraph joins the two.
    view.dispatch(view.state.tr.join(view.state.doc.child(0).nodeSize));
    expect(save(loaded)).toBe(text);
    idlePass(loaded);
    expect(save(loaded)).toBe(text);
  });

  it('a faithful block edited before the idle pass is saved with the edit, nothing else changed', () => {
    const text = `Intro\n\n${FENCE}\n\nOutro\n`;
    const loaded = openDeferred(text);
    view.dispatch(view.state.tr.insertText('!', after('Outro')));
    expect(save(loaded)).toBe(`Intro\n\n${FENCE}\n\nOutro!\n`);
    idlePass(loaded);
    expect(save(loaded)).toBe(`Intro\n\n${FENCE}\n\nOutro!\n`);
  });

  it.fails('a lossy block that undo brings back after the idle pass is still guarded', () => {
    const text = `Intro\n\n${FENCE}\n\nOutro\n`;
    const loaded = openDeferred(text, [history()]);
    const from = view.state.doc.child(0).nodeSize;
    view.dispatch(view.state.tr.delete(from, from + view.state.doc.child(1).nodeSize));
    // The block is verified while it is not in the document: there is nothing to swap.
    idlePass(loaded);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(save(loaded)).toBe(text);
    view.dispatch(view.state.tr.insertText('!', after('code')));
    expect(save(loaded)).toBe(text);
    expect(blockTypes()).toEqual(['paragraph', RAW_ISLAND, 'paragraph']);
  });
});

// Found by the security review's generated documents: the parser asserts on the serialized form
// of a task item whose first line is empty.
const PARSER_THROWS = '- [ ]\r\nt';

describe('verification of one block cannot stop the verification of the rest', () => {
  it.fails('a block whose verification throws becomes an island and the pass goes on', () => {
    const text = `Intro\r\n\r\n${PARSER_THROWS}\r\n\r\n${EMPTY_LINK}\r\n`;
    const loaded = openDeferred(text);
    idlePass(loaded);
    expect(loaded.stats.pending).toBe(0);
    expect(loaded.blocks.map((b) => b.status)).toEqual(['exact', 'island', 'island']);
    expect(blockTypes()).toEqual(['paragraph', RAW_ISLAND, RAW_ISLAND]);
    expect(save(loaded)).toBe(text);
  });

  it.fails('an eager load of such a document does not throw', () => {
    const loaded = loadDocument(transformer, `${PARSER_THROWS}\r\n`, '\r\n');
    expect(loaded.blocks.map((b) => b.kind)).toEqual(['mismatch']);
  });
});
