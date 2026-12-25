// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Verify before the first edit (finding C10). The page opens a document with every
 * block still pending verification and verifies in idle slices. A block the editor
 * cannot hold faithfully becomes an island when its turn comes; these cases edit
 * such a block before that, the way a fast user or a mode switch does, and state
 * what must be saved: every byte the user did not change.
 * With the guard the edit is refused and the block becomes its island on the spot.
 */
import { detectEol } from '@inlay-md/host-api';
import type { Editor } from '@milkdown/kit/core';
import { editorViewCtx } from '@milkdown/kit/core';
import { history, undo } from '@milkdown/kit/prose/history';
import { EditorState, NodeSelection, type Plugin, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeadlessEditor } from './headless.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
import { RAW_ISLAND } from './schema.ts';
import { spliceDocument } from './splice.ts';
import { installDomShims } from './test-dom.ts';
import { BlockTransformer } from './transformer.ts';
import { applyIslandSwaps, touchedBlocks, verifyBeforeEdit } from './verify-guard.ts';

installDomShims();

let editor: Editor;
let transformer: BlockTransformer;
let view: EditorView;
let basePlugins: readonly Plugin[] = [];
let current: LoadedDocument | null = null;

beforeAll(async () => {
  const root = document.createElement('div');
  document.body.append(root);
  editor = await createHeadlessEditor(root);
  transformer = editor.action((ctx) => new BlockTransformer(ctx));
  view = editor.action((ctx) => ctx.get(editorViewCtx));
  // The guard as the page installs it.
  const guard = verifyBeforeEdit({ loaded: () => current, apply: applyIslandSwaps });
  basePlugins = [...view.state.plugins, guard];
  view.updateState(view.state.reconfigure({ plugins: basePlugins }));
}, 30_000);

afterAll(async () => {
  await editor.destroy();
});

const serialize = (
  node: Parameters<BlockTransformer['serialize']>[0],
  style: Parameters<BlockTransformer['serialize']>[1],
) => transformer.serialize(node, style);

/** Opens `text` the way the page does: every block is still pending verification. */
function openDeferred(text: string, extra: Plugin[] = []): LoadedDocument {
  const loaded = loadDocument(transformer, text, detectEol(text), { verify: 'deferred' });
  current = loaded;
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
  applyIslandSwaps(view, loaded.verify());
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

  it('typing into a lossy block before the idle pass keeps the bytes the user did not change', () => {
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

  it('a paragraph that loses a link in the editor is not rewritten by an early edit', () => {
    const text = `${EMPTY_LINK}\n\nNext\n`;
    const loaded = openDeferred(text);
    view.dispatch(view.state.tr.insertText('!', after('here')));
    expect(save(loaded)).toBe(text);
    idlePass(loaded);
    expect(save(loaded)).toBe(text);
  });

  it('joining a lossy block to the block before it is refused the same way', () => {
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

  it('only the blocks an edit touches are verified ahead of the idle pass', () => {
    const loaded = openDeferred(`Intro\n\n${FENCE}\n\nOutro\n`);
    view.dispatch(view.state.tr.insertText('!', after('Outro')));
    expect(loaded.blocks.map((b) => b.status)).toEqual(['pending', 'pending', 'exact']);
    expect(loaded.stats.pending).toBe(2);
  });

  it('a block typed between two pending blocks verifies neither', () => {
    const loaded = openDeferred(`Intro\n\n${FENCE}\n`);
    const paragraph = view.state.schema.nodes.paragraph?.create(
      null,
      view.state.schema.text('New'),
    );
    if (!paragraph) throw new Error('no paragraph node');
    const tr = view.state.tr.insert(view.state.doc.child(0).nodeSize, paragraph);
    expect(touchedBlocks(tr).size).toBe(0);
    view.dispatch(tr);
    expect(loaded.stats.pending).toBe(2);
    expect(save(loaded)).toBe(`Intro\n\nNew\n\n${FENCE}\n`);
  });

  it('a lossy block deleted whole is not verified and leaves no trace', () => {
    const loaded = openDeferred(`Intro\n\n${FENCE}\n\nOutro\n`);
    const from = view.state.doc.child(0).nodeSize;
    view.dispatch(view.state.tr.delete(from, from + view.state.doc.child(1).nodeSize));
    expect(blockTypes()).toEqual(['paragraph', 'paragraph']);
    expect(loaded.blocks[1]?.status).toBe('pending');
    expect(save(loaded)).toBe('Intro\n\nOutro\n');
  });

  it('a lossy block cut whole is verified: the clipboard would carry its editor form', () => {
    const text = `Intro\n\n${FENCE}\n\nOutro\n`;
    const loaded = openDeferred(text);
    const from = view.state.doc.child(0).nodeSize;
    const cut = view.state.tr.delete(from, from + view.state.doc.child(1).nodeSize);
    view.dispatch(cut.setMeta('uiEvent', 'cut'));
    expect(blockTypes()).toEqual(['paragraph', RAW_ISLAND, 'paragraph']);
    expect(save(loaded)).toBe(text);
  });

  it('wrapping a lossy block in a quote is refused: its bytes would move into the quote', () => {
    const text = `${EMPTY_LINK}\n`;
    const loaded = openDeferred(text);
    const range = view.state.doc.resolve(1).blockRange();
    const blockquote = view.state.schema.nodes.blockquote;
    if (!range || !blockquote) throw new Error('nothing to wrap');
    view.dispatch(view.state.tr.wrap(range, [{ type: blockquote }]));
    expect(blockTypes()).toEqual([RAW_ISLAND]);
    expect(save(loaded)).toBe(text);
  });

  it('a mark added over a lossy block is an edit too', () => {
    const text = `${EMPTY_LINK}\n`;
    const loaded = openDeferred(text);
    const strong = view.state.schema.marks.strong;
    if (!strong) throw new Error('no strong mark');
    view.dispatch(view.state.tr.addMark(1, after('see'), strong.create()));
    expect(blockTypes()).toEqual([RAW_ISLAND]);
    expect(save(loaded)).toBe(text);
  });

  it('a transaction that was only tried, never dispatched, still gets its island', async () => {
    const text = `${EMPTY_LINK}\n`;
    const loaded = openDeferred(text);
    const before = view.state;
    expect(before.apply(before.tr.insertText('!', after('here')))).toBe(before);
    expect(loaded.blocks[0]?.status).toBe('island');
    // Even before the island is in the live document, a save writes the block's own bytes.
    expect(blockTypes()).toEqual(['paragraph']);
    expect(save(loaded)).toBe(text);
    await Promise.resolve();
    expect(blockTypes()).toEqual([RAW_ISLAND]);
    expect(save(loaded)).toBe(text);
  });

  it('two edits refused before the swap is applied leave one island', async () => {
    const text = `${EMPTY_LINK}\n\nNext\n`;
    const loaded = openDeferred(text);
    const before = view.state;
    before.apply(before.tr.insertText('!', after('here')));
    before.apply(before.tr.insertText('?', after('here')));
    await Promise.resolve();
    expect(blockTypes()).toEqual([RAW_ISLAND, 'paragraph']);
    expect(save(loaded)).toBe(text);
  });

  it('a swap that could not be applied is asked for again by the next edit', () => {
    const text = `${EMPTY_LINK}\n`;
    const loaded = openDeferred(text);
    loaded.verify(); // the swap is dropped, as when applying it throws
    expect(blockTypes()).toEqual(['paragraph']);
    view.dispatch(view.state.tr.insertText('!', after('here')));
    expect(blockTypes()).toEqual([RAW_ISLAND]);
    expect(save(loaded)).toBe(text);
  });

  it('after the idle pass the guard has nothing left to do', () => {
    const text = `Intro\n\n${FENCE}\n\nOutro\n`;
    const loaded = openDeferred(text);
    idlePass(loaded);
    expect(loaded.stats.pending).toBe(0);
    view.dispatch(view.state.tr.insertText('!', after('Outro')));
    expect(save(loaded)).toBe(`Intro\n\n${FENCE}\n\nOutro!\n`);
  });

  it('a lossy block that undo brings back after the idle pass is still guarded', () => {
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

/**
 * Types a word the way a browser delivers it: every key goes to the focused element, a key on a
 * selected node reaches ProseMirror as a keypress, any other is inserted at the caret.
 */
function typeWord(word: string): void {
  for (const key of word) {
    if (!view.hasFocus()) continue;
    if (view.state.selection instanceof TextSelection) {
      view.dispatch(view.state.tr.insertText(key));
    } else {
      view.dom.dispatchEvent(
        new KeyboardEvent('keypress', { key, charCode: key.charCodeAt(0), bubbles: true }),
      );
    }
  }
}

function focusAt(pos: number): void {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  view.dom.tabIndex = 0; // jsdom does not focus a contenteditable without one
  view.dom.focus();
  expect(view.hasFocus()).toBe(true);
}

// From the review of #23: the swap took the block from under the caret, and the second key of a
// word replaced the island or went into the next paragraph.
describe('a whole word typed into a lossy block changes nothing', () => {
  const PLACES: Record<string, string> = {
    'the last block': `Intro\n\n${EMPTY_LINK}\n`,
    'the only block': `${EMPTY_LINK}\n`,
    'a block followed by a paragraph': `Intro\n\n${EMPTY_LINK}\n\nNext\n`,
  };
  for (const [name, text] of Object.entries(PLACES)) {
    it(`${name}, before the idle pass`, () => {
      const loaded = openDeferred(text);
      focusAt(after('here'));
      typeWord('word');
      expect(save(loaded)).toBe(text);
      expect(view.state.selection).toBeInstanceOf(NodeSelection);
      expect((view.state.selection as NodeSelection).node.type.name).toBe(RAW_ISLAND);
    });

    it(`${name}, when the idle pass takes the block from under the caret`, () => {
      const loaded = openDeferred(text);
      focusAt(after('here'));
      idlePass(loaded);
      typeWord('word');
      expect(save(loaded)).toBe(text);
    });
  }

  it('typed over a selection that takes in a lossy block', () => {
    const text = `Intro\n\n${EMPTY_LINK}\n\nNext\n`;
    const loaded = openDeferred(text);
    focusAt(after('Intro'));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, after('Ne'))));
    typeWord('word');
    expect(save(loaded)).toBe(text);
  });

  it('a swap away from the caret leaves the caret and the focus alone', () => {
    const loaded = openDeferred(`Intro\n\n${EMPTY_LINK}\n\nNext\n`);
    focusAt(after('Next'));
    idlePass(loaded);
    typeWord('word');
    expect(save(loaded)).toBe(`Intro\n\n${EMPTY_LINK}\n\nNextword\n`);
  });
});

// From the security re-review of #23: dictation and the character picker insert without a key
// press, and WebKit may put its text cursor back into an editor that has given up the focus.
describe('text inserted while the editor does not have the focus', () => {
  const insertion = () => {
    const event = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: 'ord',
      bubbles: true,
      cancelable: true,
    });
    view.dom.firstElementChild?.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it.fails('is refused', () => {
    openDeferred(`${EMPTY_LINK}\n\nNext\n`);
    focusAt(after('here'));
    typeWord('w');
    expect(view.hasFocus()).toBe(false);
    expect(insertion()).toBe(true);
  });

  it('is accepted when the editor has it', () => {
    openDeferred('Next\n');
    focusAt(after('Next'));
    expect(insertion()).toBe(false);
  });
});

// From the security review of #23: an inserted block equal to a later one takes that one's place
// in the splice, and the loaded blocks between them lose theirs.
describe('a lossy block keeps its bytes when an equal block is put above it', () => {
  const insertRule = () => {
    const hr = view.state.schema.nodes.hr?.create();
    if (!hr) throw new Error('no rule');
    view.dispatch(view.state.tr.insert(view.state.doc.child(0).nodeSize, hr));
  };

  it('while it is pending', () => {
    const loaded = openDeferred(`Intro\n\n${FENCE}\n\n---\n\nEnd\n`);
    insertRule();
    expect(save(loaded)).toBe(`Intro\n\n---\n\n${FENCE}\n\n---\n\nEnd\n`);
  });

  it('when it was rejected and its island is not in place yet', () => {
    const loaded = openDeferred(`Intro\n\n${FENCE}\n\n---\n\nEnd\n`);
    insertRule();
    loaded.verify();
    expect(save(loaded)).toContain(FENCE);
  });

  it('and so does the indent of a pending list', () => {
    const loaded = openDeferred('Intro\n\n  - a\n  - b\n\n---\n\nEnd\n');
    insertRule();
    expect(save(loaded)).toBe('Intro\n\n---\n\n  - a\n  - b\n\n---\n\nEnd\n');
  });
});

// Found by the security review's generated documents: the parser asserts on the serialized form
// of a task item whose first line is empty.
const PARSER_THROWS = '- [ ]\r\nt';

describe('verification of one block cannot stop the verification of the rest', () => {
  it('a block whose verification throws becomes an island and the pass goes on', () => {
    const text = `Intro\r\n\r\n${PARSER_THROWS}\r\n\r\n${EMPTY_LINK}\r\n`;
    const loaded = openDeferred(text);
    idlePass(loaded);
    expect(loaded.stats.pending).toBe(0);
    expect(loaded.blocks.map((b) => b.status)).toEqual(['exact', 'island', 'island']);
    expect(blockTypes()).toEqual(['paragraph', RAW_ISLAND, RAW_ISLAND]);
    expect(save(loaded)).toBe(text);
  });

  it('every slice verifies at least one block, however small its budget', () => {
    const loaded = openDeferred('One\n\nTwo\n\nThree\n');
    for (const left of [2, 1, 0]) {
      loaded.verify(-1); // spent before it began
      expect(loaded.stats.pending).toBe(left);
    }
  });

  it('an eager load of such a document does not throw', () => {
    const loaded = loadDocument(transformer, `${PARSER_THROWS}\r\n`, '\r\n');
    expect(loaded.blocks.map((b) => b.kind)).toEqual(['mismatch']);
  });
});
