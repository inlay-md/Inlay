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

/** Top-level blocks of `text` as plain mdast without positions: what a reopen makes of it. */
const blocksOf = (text: string): unknown[] =>
  (transformer.parsePlain(text) as { children: unknown[] }).children;

function rule(): ProseNode {
  const node = view.state.schema.nodes.hr?.create();
  if (!node) throw new Error('no hr node');
  return node;
}

/** Best of `runs` timings of one splice, in milliseconds. */
function bestMs(loaded: LoadedDocument, runs = 5): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    splice(loaded);
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/** Top-level node types of the live document, in mdast names. */
const MDAST: Record<string, string> = {
  paragraph: 'paragraph',
  heading: 'heading',
  hr: 'thematicBreak',
  code_block: 'code',
  bullet_list: 'list',
  ordered_list: 'list',
  blockquote: 'blockquote',
  math_block: 'math',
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
    const loaded = open('# H\nB\n');
    toParagraph(0);
    const broken: LoadedDocument = {
      ...loaded,
      outline: () => {
        throw new Error('parser gave up');
      },
    };
    const out = spliceDocument(view.state.doc, broken, serialize);
    expect(out.text).toBe('H\n\nB\n');
    expect(out.check).toBe('unchecked');
    expect(out.unchecked).toBeGreaterThan(0);
    expect(out.mismatches).toBe(0);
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

// From the review of #17: remark starts a block after its indent of one to three spaces, so
// that indent is the tail of the gap before it. It belongs to the block, not to the gap.
describe('a kept block keeps its own first-line indent', () => {
  it('a list indented by two spaces stays flat when the heading above it is deleted', () => {
    const text = 'Intro\n\n# H\n\n  - a\n  - b\n\nEnd\n';
    const loaded = open(text);
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('Intro\n\n  - a\n  - b\n\nEnd\n');
    expect(blocksOf(out.text)[1]).toEqual(blocksOf(text)[2]);
  });

  it('the same list keeps its indent when the heading above it becomes a paragraph', () => {
    const text = '# H\n\n  - a\n  - b\n';
    const loaded = open(text);
    toParagraph(0);
    const out = splice(loaded);
    expect(out.text).toBe('H\n\n  - a\n  - b\n');
    expect(blocksOf(out.text)[1]).toEqual(blocksOf(text)[1]);
  });

  it('an ordered list indented by three spaces keeps two items', () => {
    const text = 'A\n\n# H\n\n   1. a\n   2. b\n';
    const loaded = open(text);
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n   1. a\n   2. b\n');
    expect(blocksOf(out.text)[1]).toEqual(blocksOf(text)[2]);
  });

  it('an indented fence keeps the code it held', () => {
    const text = 'A\n\n# H\n\n  ```js\n  code\n  ```\n\nEnd\n';
    const loaded = open(text);
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n  ```js\n  code\n  ```\n\nEnd\n');
    expect(blocksOf(out.text)[1]).toEqual(blocksOf(text)[2]);
  });

  it('inert code below an indented list stays code when the block above changes kind', () => {
    const text = '# Heading\n\n   - item\n\n    <script>alert(1)</script>\n';
    const loaded = open(text);
    expect(kinds(text)).toEqual(['heading', 'list', 'code']);
    toParagraph(0);
    const out = splice(loaded);
    expect(out.text).toBe('Heading\n\n   - item\n\n    <script>alert(1)</script>\n');
    expect(kinds(out.text)).toEqual(['paragraph', 'list', 'code']);
    expect(blocksOf(out.text).slice(1)).toEqual(blocksOf(text).slice(1));
  });

  it('an untouched indented list keeps its bytes when the block above it is deleted', () => {
    const text = 'A\n\n# H\n\n   - item\n\n       still a paragraph\n';
    const loaded = open(text);
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n   - item\n\n       still a paragraph\n');
    expect(blocksOf(out.text)[1]).toEqual(blocksOf(text)[2]);
  });

  it('nothing is repaired when the plain result already parses to the live blocks', () => {
    const loaded = open('A\n\n  3) x\n\n   \tcode\n\n- t\n\n2. a\n');
    deleteBlock(3);
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n  3) x\n\n   \tcode\n\n2. a\n');
    expect(out.repaired).toBe(0);
    expect(out.check).toBe('verified');
  });

  it('an indented list that comes to stand first keeps its indent', () => {
    const text = '# H\n\n  - a\n  - b\n';
    const loaded = open(text);
    deleteBlock(0);
    const out = splice(loaded);
    expect(out.text).toBe('  - a\n  - b\n');
    expect(blocksOf(out.text)[0]).toEqual(blocksOf(text)[1]);
  });

  it('a block typed above an indented first list leaves the list its indent', () => {
    const text = '  - a\n  - b\n';
    const loaded = open(text);
    insertBlock(0, paragraph('New'));
    const out = splice(loaded);
    expect(out.text).toBe('New\n\n  - a\n  - b\n');
    expect(blocksOf(out.text)[1]).toEqual(blocksOf(text)[0]);
  });
});

// From the review of #17: a first line `---` is not local. A later `---` line anywhere in the
// text closes it as front matter, and the stretch that was parsed ended long before.
describe('a first line that could open front matter', () => {
  it('a rule that comes to stand first is written so that it cannot open front matter', () => {
    const loaded = open('Intro\n\n---\n\nBody\n\n---\n\nFooter\n');
    deleteBlock(0);
    const out = splice(loaded);
    expect(out.text).toBe('***\n\nBody\n\n---\n\nFooter\n');
    expect(kinds(out.text)).toEqual(['thematicBreak', 'paragraph', 'thematicBreak', 'paragraph']);
    expect(kinds(out.text)).toEqual(liveKinds());
  });

  it('a rule typed above the first block does not turn the text below into front matter', () => {
    const loaded = open('A\n\nB\n\nC\n\nD\n\nE\n\n---\n\nF\n');
    insertBlock(0, rule());
    const out = splice(loaded);
    expect(out.text.startsWith('***\n\nA\n')).toBe(true);
    expect(kinds(out.text)).toEqual(liveKinds());
  });

  it('a rule typed first leaves a quote further down a quote', () => {
    const loaded = open('a\n\n$$\nx\n$$\n\n> q\n');
    insertBlock(0, rule());
    const out = splice(loaded);
    expect(kinds(out.text)).toEqual(liveKinds());
    expect(kinds(out.text)).toEqual(['thematicBreak', 'paragraph', 'math', 'blockquote']);
  });

  it('front matter whose closing fence was edited away is a mismatch, however far the next fence', () => {
    const loaded = open('---\ntitle: x\n---\n\nBody\n\nMore\n\n---\n\nEnd\n');
    const island = view.state.doc.child(0);
    view.dispatch(
      view.state.tr.setNodeMarkup(0, null, { ...island.attrs, source: '---\ntitle: x' }),
    );
    const out = splice(loaded);
    // On disk "Body" and "More" are inside the front matter now; the editor shows them.
    expect(kinds(out.text)).not.toEqual(liveKinds());
    expect(out.check).toBe('mismatch');
  });

  it('an island that lost its place is still checked against what it was', () => {
    // The typed rule equals the last block and takes its claim; the front matter is then
    // written from its node, one block further down, where it is a rule and a heading.
    const loaded = open('---\nt: 1\n---\n\n&lt;b&gt; *a*\n\n***\n');
    insertBlock(0, rule());
    const out = splice(loaded);
    expect(kinds(out.text)).not.toContain('yaml');
    expect(out.check).toBe('mismatch');
  });
});

describe('a repair that does not help is taken back', () => {
  it('two lists made adjacent are reported and keep every byte', () => {
    const loaded = open('- [link](<x>)\n\nP\n\n- <http://e.com>\n');
    expect(loaded.blocks[0]?.status).toBe('restyled');
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe('- [link](<x>)\n\n- <http://e.com>\n');
    expect(out.check).toBe('mismatch');
    expect(out.repaired).toBe(0);
  });

  it('a repair loosens only the gap that needs it', () => {
    const loaded = open('# Z\nA\n1. x\n');
    const list = view.state.doc.child(2);
    view.dispatch(view.state.tr.setNodeMarkup(posOf(2), null, { ...list.attrs, order: 2 }));
    const out = splice(loaded);
    expect(out.text).toBe('# Z\nA\n\n2. x\n');
    expect(out.check).toBe('repaired');
  });
});

// From the security review of #17: the check must not make a save slow beside a large block.
describe('the cost of the check is bounded', () => {
  it('typing beside a large fenced block does not parse it again', {
    timeout: 60_000,
  }, () => {
    const code = Array.from({ length: 20_000 }, (_, i) => `const line${i} = ${i};`).join('\n');
    const loaded = open(`Before\n\n\`\`\`js\n${code}\n\`\`\`\n\nAfter\n`);
    view.dispatch(view.state.tr.insertText('!', view.state.doc.content.size - 1));
    const out = splice(loaded);
    expect(out.text.endsWith('\n```\n\nAfter!\n')).toBe(true);
    expect(out.check).toBe('verified');
    expect(bestMs(loaded)).toBeLessThan(100);
  });

  it('a stretch too large to parse is reported as unchecked, not parsed', {
    timeout: 60_000,
  }, () => {
    const long = 'word '.repeat(80_000).trim();
    const loaded = open(`${long}\n# H\n`);
    view.dispatch(view.state.tr.insertText('x', view.state.doc.content.size - 1));
    const out = splice(loaded);
    expect(out.text).toBe(`${long}\n# Hx\n`);
    expect(out.check).toBe('unchecked');
    expect(bestMs(loaded)).toBeLessThan(100);
  });

  it('a stretch that did not change is not parsed again by the next splice', () => {
    const loaded = open('---\ntitle: x\n---\n\nBody\n');
    insertBlock(0, paragraph('Above.'));
    let calls = 0;
    const counted: LoadedDocument = {
      ...loaded,
      outline: (text) => {
        calls++;
        return loaded.outline(text);
      },
    };
    expect(spliceDocument(view.state.doc, counted, serialize).check).toBe('mismatch');
    const first = calls;
    expect(first).toBeGreaterThan(0);
    expect(spliceDocument(view.state.doc, counted, serialize).check).toBe('mismatch');
    expect(calls).toBe(first);
  });
});

// The check parses a stretch in parts where it holds that nothing can cross a boundary, and
// does not parse kept blocks on such boundaries at all. This holds it to the parser: for
// every pair of block shapes, with the block between them deleted, a result that is not
// reported must reopen as exactly the two blocks.
describe('what the check does not report reopens as the live blocks', () => {
  const LEFT: Record<string, string> = {
    paragraph: 'para one\ntwo',
    heading: '# H',
    setext: 'T\n===',
    rule: '***',
    table: '| a |\n|---|\n| 1 |',
    definition: '[r]: http://x',
    quote: '> q',
    quoteWithOpenFence: '> ```\n> c',
    fence: '```\nc\n```',
    math: '$$\nx\n$$',
    html: '<div>\nx\n</div>',
    script: '<script>\nx\n</script>',
    comment: '<!-- c -->',
    list: '- a\n- b',
    orderedList: '1. a\n2. b',
    looseList: '- a\n\n  b',
    listWithOpenFence: '- a\n  ```\n  c',
    listWithOpenHtml: '- a\n\n  <pre>',
    footnote: '[^1]: note',
    indentedCode: '    code',
    frontMatter: '---\nt: 1\n---',
    indentedList: '  - a\n  - b',
  };
  const RIGHT: Record<string, string> = {
    paragraph: 'text',
    heading: '# h',
    setext: 'S\n---',
    rule: '***',
    dashes: '---',
    orderedFromTwo: '2. two',
    orderedFromOne: '1. one',
    bullet: '- x',
    emptyItem: '-',
    customElement: '<x-y>',
    div: '<div>',
    definition: '[q]: http://y',
    table: '| b |\n|---|\n| 2 |',
    fence: '```\nz\n```',
    openFence: '```\nz',
    math: '$$\ny\n$$',
    quote: '> r',
    footnote: '[^2]: n',
    indentedCode: '    more',
    indentedParagraph: '   para',
    indentedList: '   - i\n   - j',
    indentedFence: '  ```\n  z\n  ```',
  };

  it('for every pair of block shapes', { timeout: 60_000 }, () => {
    const wrong: string[] = [];
    let silent = 0;
    for (const [leftName, left] of Object.entries(LEFT)) {
      for (const [rightName, right] of Object.entries(RIGHT)) {
        const text = `${left}\n\nMiddle\n\n${right}\n`;
        const loaded = open(text);
        if (loaded.blocks.length !== 3) continue; // the shapes did not parse as three blocks
        deleteBlock(1);
        const out = splice(loaded);
        if (out.check === 'mismatch' || out.check === 'unchecked') continue;
        silent++;
        const reopened = blocksOf(out.text);
        const expected = [blocksOf(text)[0], blocksOf(text)[2]];
        if (JSON.stringify(reopened) !== JSON.stringify(expected)) {
          wrong.push(`${leftName} + ${rightName} (${out.check}): ${JSON.stringify(out.text)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Most pairs need no report; if this drops, the check has stopped trusting anything.
    expect(silent).toBeGreaterThan(300);
  });
});

describe('blocks that read differently in another place are not passed unparsed', () => {
  it('a list ending in an open fence, when the block after it is deleted', () => {
    const text = '1. a\n2. b\n\n   ~~~\nopen\n\n';
    const loaded = open(text);
    expect(kinds(text)).toEqual(['list', 'paragraph']);
    deleteBlock(1);
    const out = splice(loaded);
    const same = JSON.stringify(blocksOf(out.text)) === JSON.stringify([blocksOf(text)[0]]);
    expect(same || out.check === 'mismatch').toBe(true);
  });

  it('a list put between indented code and another list', () => {
    const text = '    code\n\n2. a\n';
    const loaded = open(text);
    expect(kinds(text)).toEqual(['code', 'list']);
    insertBlock(1, block('1. new'));
    const out = splice(loaded);
    expect(out.check === 'mismatch' || kinds(out.text).join() === liveKinds().join()).toBe(true);
    expect(out.text).toContain('2. a');
  });
  it('a list that loses the indented code above it', () => {
    const loaded = open('    code\n\n3) x\n');
    deleteBlock(0);
    const out = splice(loaded);
    expect(out.text).toBe('3) x\n');
    expect(out.check).toBe('verified');
  });
});

// MH-33. The first block of `md`, as the editor would hold it.
function block(md: string): ProseNode {
  const node = loadDocument(transformer, md, '\n').doc.firstChild;
  if (!node) throw new Error('no block');
  return node;
}
function replaceBlock(index: number, node: ProseNode): void {
  const from = posOf(index);
  view.dispatch(view.state.tr.replaceWith(from, from + view.state.doc.child(index).nodeSize, node));
}

describe('a loaded block that nobody touched is written from its slice (MH-33)', () => {
  // `&lt;` is written `\\<` by the serializer: these paragraphs show who wrote them.
  it('when an equal block is put above it and takes the place of a later one', () => {
    const loaded = open('A\n\n&lt;b&gt; *a*\n\n---\n\nB\n');
    insertBlock(1, rule());
    const out = splice(loaded);
    expect(out.text).toBe('A\n\n---\n\n&lt;b&gt; *a*\n\n---\n\nB\n');
    expect([out.changed, out.added, out.removed]).toEqual([0, 1, 0]);
  });

  it('when a block from below is moved above it', () => {
    const loaded = open('&lt; 1\n\n&lt; 2\n\n&lt; 3\n\n&lt; 4\n');
    const last = view.state.doc.child(3);
    deleteBlock(3);
    insertBlock(0, last);
    const out = splice(loaded);
    expect(out.text).toBe('&lt; 4\n\n&lt; 1\n\n&lt; 2\n\n&lt; 3\n');
    expect([out.changed, out.added, out.removed]).toEqual([0, 0, 0]);
  });

  it('when it is itself the block that moved', () => {
    const loaded = open('&lt; 1\n\n&lt; 2\n\n&lt; 3\n\n&lt; 4\n');
    const first = view.state.doc.child(0);
    deleteBlock(0);
    insertBlock(3, first);
    expect(splice(loaded).text).toBe('&lt; 2\n\n&lt; 3\n\n&lt; 4\n\n&lt; 1\n');
  });

  it('a block changed and changed back is the loaded block again', () => {
    const loaded = open('A\n\n&lt; 1\n\nB\n');
    view.dispatch(view.state.tr.insertText('x', posOf(1) + 1));
    view.dispatch(view.state.tr.delete(posOf(1) + 1, posOf(1) + 2));
    expect(splice(loaded).text).toBe('A\n\n&lt; 1\n\nB\n');
  });
});

describe('the check in documents with CRLF (MH-33)', () => {
  it('one CRLF is not a blank line', () => {
    // Without the definition directly above it, the paragraph opens an HTML block.
    const loaded = open('[r]: http://x\r\n<x-y>\r\npara\r\n');
    expect(kinds(loaded.text)).toEqual(['definition', 'paragraph']);
    deleteBlock(0);
    const out = splice(loaded);
    expect(kinds(out.text)).toEqual(['html']);
    expect(out.check).toBe('mismatch');
  });
});

describe('the indent of a changed block (MH-33)', () => {
  const typeInFirst = (needle: string) => {
    let at = -1;
    view.state.doc.descendants((node, pos) => {
      if (at < 0 && node.isText && node.text?.includes(needle)) at = pos;
      return at < 0;
    });
    view.dispatch(view.state.tr.insertText('Q', at));
  };

  it.each([
    ['a nested list', ' - a\n   - b\n', 'a', ' - Qa\n   - b\n'],
    ['CRLF', 'X\r\n\r\n  - a\r\n    - b\r\n', 'a', 'X\r\n\r\n  - Qa\r\n    - b\r\n'],
    ['a second paragraph in an item', '   - a\n\n     p\n', 'a', '   - Qa\n\n     p\n'],
    ['a fence with lines in column 0', '  ```\ncode\n```\n', 'code', '  ```\n  Qcode\n  ```\n'],
  ])('all lines of the block get it: %s', (_name, text, needle, expected) => {
    const loaded = open(text);
    typeInFirst(needle);
    const out = splice(loaded);
    expect(out.text).toBe(expected);
    expect(out.check).toBe('verified');
  });

  it('a paragraph keeps the lines it had', () => {
    const loaded = open('  one\ntwo\n');
    typeInFirst('one');
    expect(splice(loaded).text).toBe('  Qone\ntwo\n');
  });

  it.each([
    ['a fence', '  para\n\n  ```js\n  code\n  ```\n'],
    ['indented code', '   para\n\n    <script>alert(1)</script>\n'],
  ])('a paragraph made a list does not take in %s below it', (_name, text) => {
    const loaded = open(text);
    const below = blocksOf(text)[1];
    replaceBlock(0, block('- para'));
    const out = splice(loaded);
    expect(blocksOf(out.text)[1]).toEqual(below);
    expect(out.check).toBe('verified');
  });
});

// From the reviews of #31: such a line was there from the start, and only a first line that
// became `---` was looked at.
describe('below a first line `---` that is not front matter', () => {
  for (const [name, eol] of [
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ] as const) {
    it(`an added rule does not make the text above it front matter (${name})`, () => {
      const loaded = open(`---${eol}${eol}Intro${eol}${eol}Body${eol}`);
      insertBlock(3, rule());
      const out = splice(loaded);
      expect(out.text).toBe(`---${eol}${eol}Intro${eol}${eol}Body${eol}${eol}***${eol}`);
      expect(kinds(out.text)).toEqual(liveKinds());
      expect(out.check).toBe('verified');
    });

    // Until MH-34 the parser took them for paragraphs there.
    it.each(['- item', '7. seven', '> quote'])(`an added %s is one (${name})`, (md) => {
      const loaded = open(`---${eol}${eol}Intro${eol}`);
      insertBlock(2, block(md));
      const out = splice(loaded);
      expect(out.text).toBe(`---${eol}${eol}Intro${eol}${eol}${md}${eol}`);
      expect(kinds(out.text)).toEqual(liveKinds());
      expect(out.check).toBe('verified');
    });
  }

  it('an ordinary edit is verified', () => {
    const loaded = open('---\n\nIntro\n\nBody\n');
    view.dispatch(view.state.tr.insertText('x', posOf(1) + 1));
    expect(splice(loaded).check).toBe('verified');
  });
});

describe('blocks that only look like a loaded one', () => {
  it('a paragraph typed anew does not bring back hidden source', () => {
    const text = 'A\n\nsee [](http://x) here\n\nB\n';
    const loaded = loadDocument(transformer, text, '\n', { verify: 'deferred' });
    view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, loaded.doc.content));
    deleteBlock(1);
    insertBlock(1, paragraph('see  here'));
    expect(splice(loaded).text).not.toContain('http://x');
  });

  it('a copy of the front matter card lower down is reported', () => {
    const loaded = open('---\ntitle: x\n---\n\nBody\n');
    const card = view.state.doc.child(0);
    insertBlock(2, card.type.create(card.attrs));
    const out = splice(loaded);
    expect(kinds(out.text)).toEqual(['yaml', 'paragraph', 'thematicBreak', 'heading']);
    expect(out.check).toBe('mismatch');
  });
});

describe('line endings and document edges', () => {
  it('a deletion in a lone-CR document writes lone CRs', () => {
    const loaded = open('A\r\rB\r\r# H\rC\r');
    deleteBlock(2);
    expect(splice(loaded).text).toBe('A\r\rB\r\rC\r');
  });

  it('a deletion in a mixed document leaves the other gaps as they were', () => {
    const loaded = open('A\r\n\r\nB\n\n# H\nC');
    deleteBlock(2);
    expect(splice(loaded).text).toBe(`A\r\n\r\nB${loaded.eol}${loaded.eol}C`);
  });

  it('a paragraph typed at the very end of a file without a final line ending adds none', () => {
    const loaded = open('A\n\nB');
    insertBlock(2, paragraph('Z'));
    expect(splice(loaded).text).toBe('A\n\nB\n\nZ');
  });

  it('a paragraph typed at the very start takes the first place', () => {
    const loaded = open('A\n\nB\n');
    insertBlock(0, paragraph('Z'));
    expect(splice(loaded).text).toBe('Z\n\nA\n\nB\n');
  });
});

describe('a drawing is one block, up to its own end (ADR-0078)', () => {
  const ICON = '<svg width="9"><rect/></svg>';

  it('blank lines and all, it is one card, and an edit beside it leaves its bytes alone', () => {
    const drawing = '<svg width="9"><g>\n<title>T</title>\n\n  - a\n\n</g>\n</svg>';
    const loaded = open(`Before\n\n${drawing}\n\nAfter\n`);
    expect(loaded.blocks.map((b) => [b.kind, b.slice])).toEqual([
      [null, 'Before'],
      ['svg', drawing],
      [null, 'After'],
    ]);
    view.dispatch(view.state.tr.insertText('!', view.state.doc.content.size - 1));
    const out = splice(loaded);
    expect(out.text).toBe(`Before\n\n${drawing}\n\nAfter!\n`);
    expect(out.check).toBe('verified');
  });

  it('one that is not closed is closed by a card far below it, and that is reported', () => {
    const text = '<svg><g>\n\nOne\n\nTwo\n\nThree\n';
    const loaded = open(text);
    expect(kinds(text)).toEqual(Array(4).fill('paragraph'));
    const card = view.state.schema.nodes.raw_island?.create({ source: '</g></svg>', kind: 'html' });
    if (!card) throw new Error('no raw_island node');
    insertBlock(4, card);
    const out = splice(loaded);
    expect(out.text).toBe(`${text}\n</g></svg>\n`);
    expect(kinds(out.text)).toEqual(['html']);
    expect(out.check).toBe('mismatch');
  });

  it('a paragraph left with nothing but its icon is confirmed', () => {
    const loaded = open(`${ICON} words\n\nNext\n`);
    const { size } = view.state.doc.child(0).content;
    view.dispatch(view.state.tr.delete(1 + size - ' words'.length, 1 + size));
    const out = splice(loaded);
    expect(out.text).toBe(`${ICON}\n\nNext\n`);
    expect(kinds(out.text)).toEqual(['html', 'paragraph']);
    expect(out.check).toBe('verified');
  });

  it('so is an icon when the heading right below it is deleted', () => {
    const loaded = open(`${ICON}\n# H\n\nNext\n`);
    expect(loaded.blocks.map((b) => b.type)).toEqual(['paragraph', 'heading', 'paragraph']);
    deleteBlock(1);
    const out = splice(loaded);
    expect(out.text).toBe(`${ICON}\n\nNext\n`);
    expect(kinds(out.text)).toEqual(['html', 'paragraph']);
    expect(out.check).toBe('verified');
  });
});
