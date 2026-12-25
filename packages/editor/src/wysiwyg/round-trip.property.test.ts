// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The round-trip rule as properties (MH-6): "the file on disk is sacred" for generated and
 * mutated Markdown, not only for the fixture corpus. Documents come from three sources: block
 * sequences with varied gaps, indents, line endings and trailing whitespace; pieces of the
 * fixtures with random damage; and strings of Markdown syntax with no plan at all (the last two
 * reuse the lists of the security review's probes).
 *
 * The default run is small and has a fixed seed, so it is the same everywhere. A longer or a
 * different run: `INLAY_PROPERTY_RUNS=20000 INLAY_PROPERTY_SEED=7 pnpm exec vitest run
 * round-trip.property`. A failure prints the shrunken document; it becomes a named case in
 * "counterexamples" below, whatever is then done about it.
 */
import { decodeFixture, listFixtureFiles, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import type { Editor } from '@milkdown/kit/core';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { EditorState, type Transaction } from '@milkdown/kit/prose/state';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeDocument, encodeDocument } from '../document.ts';
import { createHeadlessEditor } from './headless.ts';
import { type LoadedDocument, loadDocument } from './loader.ts';
import { type SpliceResult, spliceDocument } from './splice.ts';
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

const RUNS = Number(process.env.INLAY_PROPERTY_RUNS ?? 300);
const SEED = Number(process.env.INLAY_PROPERTY_SEED ?? 20261225);
/** Room for a long run; the default one takes a few seconds in all. */
const TIMEOUT = 60_000 + RUNS * 40;

// ---------------------------------------------------------------- documents

const BLOCKS = [
  'para',
  'para one\ntwo',
  '# H',
  '## H ##',
  'Setext\n===',
  'Setext two\n---',
  '---',
  '***',
  '- a',
  '- a\n- b',
  '- a\n  - b\n  - c',
  '* a\n\n  b',
  '- a\n\n      deep',
  '1. a\n2. b',
  '2. a',
  '3) x',
  '- # H in item',
  '- ```\n  code\n  ```',
  '> q',
  '> q\nlazy',
  '> - a\n>   - b',
  '```\ncode\n```',
  '```js {1,2} title="x"\ncode\n```',
  '~~~js\n<script>alert(1)</script>\n~~~',
  '    <script>alert(1)</script>',
  '    indented\n\n    more',
  '\tcode',
  '<div>html</div>',
  '<script>\nalert(1)\n</script>',
  '<!-- c -->',
  '<x-y>',
  '| a |\n|---|\n| 1 |',
  'a | b\n-|-\n1 | 2',
  '[r]: http://x',
  '[r]: http://x\nTitle\n===',
  '[^1]: note',
  '$$\nx\n$$',
  '- [ ] t',
  'text <b>i</b> <img src=x onerror=alert(1)>',
  'a [link](x "t") and [r] and ![i](x)',
  'see [](http://x) here',
  '\\# esc',
  '1986\\. A',
  'http://x.y',
  '***bold*** _em_ `code` ~~no~~',
  '&lt;script&gt; &copy;',
  'Việt 中文 🙂',
  ':::note\ntext\n:::',
];
const TAILS = [
  '',
  '',
  '',
  '',
  '```\nunclosed',
  '<!-- unclosed\n\ntext',
  '<script>\nunclosed',
  '~~~\nopen',
];
const LEADS = ['', '', '', '\n', '\n\n', '---\ntitle: x\n---\n\n', '---\nt: 1\n---\n'];
const TRAILS = ['', '\n', '\n', '\n\n', '\n  \n'];
/** Line breaks between two blocks: directly below, a blank line, more, and blank lines with spaces. */
const BREAKS = ['\n', '\n\n', '\n\n', '\n\n\n', '\n \n', '\n\t\n'];

const pick = <T>(list: readonly T[]) => fc.constantFrom(...list);
const lineEnding = fc.oneof(
  { weight: 4, arbitrary: fc.constant(['\n']) },
  { weight: 2, arbitrary: fc.constant(['\r\n']) },
  { weight: 1, arbitrary: fc.constant(['\r']) },
  { weight: 2, arbitrary: fc.array(pick(['\n', '\r\n', '\r']), { minLength: 2, maxLength: 5 }) },
);
/** Gives the breaks of `text` the endings of `eols` in turn. */
const withEndings = (text: string, eols: readonly string[]) => {
  let i = 0;
  return text.replace(/\n/g, () => eols[i++ % eols.length] ?? '\n');
};

const sequence = fc
  .record({
    lead: pick(LEADS),
    blocks: fc.array(
      fc.record({
        block: pick(BLOCKS),
        indent: fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, fc.integer({ min: 1, max: 3 })),
        /** Whether all lines of the block are indented or only the first. */
        whole: fc.boolean(),
        trailing: pick(['', '', '', ' ', '   ', '\t']),
        gap: pick(BREAKS),
      }),
      { minLength: 1, maxLength: 6 },
    ),
    tail: pick(TAILS),
    trail: pick(TRAILS),
    eols: lineEnding,
  })
  .map(({ lead, blocks, tail, trail, eols }) => {
    const body = blocks.map((b, i) => {
      const pad = ' '.repeat(b.indent);
      const text = pad + (b.whole ? b.block.replace(/\n/g, `\n${pad}`) : b.block) + b.trailing;
      return i === blocks.length - 1 && tail === '' ? text : text + b.gap;
    });
    return withEndings(lead + body.join('') + tail + trail, eols);
  });

const ATOMS = [
  ...['a', 'b', ' ', '  ', '\t', '\n', '\n', '\n\n', '\r\n', '\r', '#', '# ', '```', '~~~'],
  ...['<!--', '-->', '<div>', '</div>', '<script>', '</script>', '<pre>', '---', '***', '- '],
  ...['* ', '+ ', '1. ', '> ', '    ', '|', '|-|', '[', ']', '(', ')', '[a]: b', '[^1]', '[^1]: x'],
  ...['$', '$$', '`', '``', '\\', '*', '_', '~~', '<', '>', '&amp;', ':::', '===', '<b>', '</b>'],
  ...[
    '<br>',
    '![',
    'http://x.y',
    '<http://x>',
    '- [ ] ',
    '\u00a0',
    '\u2028',
    '\uFEFF',
    '=',
    ':',
    '"',
  ],
  ...['\n===\n', '\n---\n', '[r]: http://x\n'],
];
const soup = fc.array(pick(ATOMS), { minLength: 1, maxLength: 24 }).map((atoms) => atoms.join(''));

/** Fixture texts cut into lines (breaks kept); the generated 10k-line one adds only time. */
const FIXTURE_LINES = listFixtureFiles()
  .filter((f) => manifest.find((m) => m.file === f)?.utf8 !== false && !f.startsWith('perf-'))
  .map((f) => decodeFixture(readFixtureBytes(f)).text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? []);
const damagedFixture = fc
  .record({
    fixture: pick(FIXTURE_LINES),
    from: fc.nat(),
    lines: fc.integer({ min: 1, max: 30 }),
    damage: fc.array(
      fc.record({
        at: fc.nat(),
        cut: fc.integer({ min: 0, max: 6 }),
        put: fc.oneof(pick(ATOMS), fc.constant('')),
      }),
      { maxLength: 3 },
    ),
  })
  .map(({ fixture, from, lines, damage }) => {
    const start = from % fixture.length;
    let text = fixture.slice(start, start + lines).join('');
    for (const { at, cut, put } of damage) {
      const i = at % (text.length + 1);
      text = text.slice(0, i) + put + text.slice(i + cut);
    }
    return text;
  });

const documentText = fc.oneof(
  { weight: 4, arbitrary: sequence },
  { weight: 3, arbitrary: damagedFixture },
  { weight: 2, arbitrary: soup },
);

// ---------------------------------------------------------------- running them

const serialize = (
  node: Parameters<BlockTransformer['serialize']>[0],
  style: Parameters<BlockTransformer['serialize']>[1],
) => transformer.serialize(node, style);

/** What the host hands the page: the text of the bytes on disk. */
const onDisk = (text: string, bom = false) => {
  const bytes = encodeDocument(text, bom);
  return { bytes, doc: decodeDocument(bytes) };
};

/** Loads and verifies, as the page has done once it is idle. */
function open(text: string): LoadedDocument {
  const { doc } = onDisk(text);
  return loadDocument(transformer, doc.text, doc.eol);
}

const splice = (doc: ProseNode, loaded: LoadedDocument): SpliceResult =>
  spliceDocument(doc, loaded, serialize);

const OPTIONS = { numRuns: RUNS, seed: SEED };

// Open defects a generated document may run into. Each has its pinned case below.
/** The parser counts from after a U+FEFF that starts the text, so all ranges are one too low (MH-36). */
const startsWithBom = (text: string) => text.startsWith('\uFEFF');
/** `verify()` throws on a form the parser asserts on (fixed by MH-3, #23). */
const verifies = (text: string) => {
  try {
    open(text);
    return true;
  } catch {
    return false;
  }
};
/** A new or changed block equal to a loaded one may take its place in the splice (MH-33). */
const stealsAPlace = (doc: ProseNode, loaded: LoadedDocument) => {
  const own = new Set(loaded.blocks.map((b) => b.node));
  let steals = false;
  doc.forEach((child) => {
    if (!own.has(child) && loaded.blocks.some((b) => b.node.eq(child))) steals = true;
  });
  return steals;
};

/**
 * A first line `---` that nothing closes changes how the parser reads the rest of the text. The
 * splice parses the whole text for that only when the first block itself changed (MH-33).
 */
const opensWithRule = (loaded: LoadedDocument) =>
  /^---[ \t]*(?:[\r\n]|$)/.test(loaded.text) && loaded.blocks[0]?.type !== 'yaml';
/** What a node of the editor is to the parser; an island may hold anything. */
const MDAST_TYPE: Record<string, string> = {
  paragraph: 'paragraph',
  heading: 'heading',
  blockquote: 'blockquote',
  code_block: 'code',
  hr: 'thematicBreak',
  bullet_list: 'list',
  ordered_list: 'list',
  table: 'table',
  math_block: 'math',
  definition: 'definition',
};
/** A changed block keeps the first-line indent of the block it replaces; its other lines have none. */
const keepsIndent = (out: SpliceResult, { from, to }: { from: number; to: number }) =>
  /[ \t]$/.test(out.text.slice(0, from)) && /[\r\n]/.test(out.text.slice(from, to));

/**
 * After indented code the parser reads some list items as paragraphs, elsewhere as lists, and
 * below a list it may split indented code in two (MH-34).
 */
const leansOnCode = (loaded: LoadedDocument) =>
  loaded.blocks.some(
    (b, i) =>
      loaded.blocks[i - 1]?.type === 'code' &&
      (b.type === 'code' ||
        ((b.type === 'paragraph' || b.type === 'list') &&
          /^(?:[-+*]|\d{1,9}[.)])(?:\s|$)/.test(b.slice))),
  );
/**
 * The splice check takes one CRLF for a blank line and passes boundaries unparsed that it parses
 * in the same document with LF (found here). True when that twin is reported.
 */
const crlfHidesIt = (text: string, edit: (loaded: LoadedDocument) => ProseNode | null) => {
  if (!text.includes('\r\n')) return false;
  const twin = open(text.replace(/\r\n/g, '\n'));
  const doc = twin.blocks.length > 0 ? edit(twin) : null;
  return doc !== null && splice(doc, twin).check !== 'verified';
};

/** Positions in a top-level block where a character can be typed. */
function typingPositions(doc: ProseNode, index: number): number[] {
  let start = 0;
  for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
  const out: number[] = [];
  const block = doc.child(index);
  const add = (node: ProseNode, pos: number) => {
    if (!node.isTextblock) return;
    for (let k = 0; k <= node.content.size; k++) out.push(pos + 1 + k);
  };
  add(block, start);
  block.descendants((node, pos) => {
    add(node, start + 1 + pos);
    return true;
  });
  return out;
}

const transaction = (doc: ProseNode): Transaction => EditorState.create({ doc }).tr;

/** Types one character somewhere in a block; null when the document has nowhere to type. */
function typeOne(loaded: LoadedDocument, block: number, at: number) {
  const { doc } = loaded;
  if (loaded.blocks.length === 0) return null;
  const index = block % doc.childCount;
  const positions = typingPositions(doc, index);
  if (positions.length === 0) return null;
  const pos = positions[at % positions.length] ?? 0;
  return { index, doc: transaction(doc).insertText('Q', pos).doc };
}

const NEW_BLOCKS = [
  'new para',
  '- new item',
  '1. new',
  '7. seven',
  '# New',
  '> new',
  '```\nnew\n```',
  '    newcode',
  '- new\n  - nested',
];
interface Op {
  kind: 'delete' | 'insert' | 'move' | 'type' | 'paragraph' | 'heading';
  a: number;
  b: number;
  block: string;
}
const operation: fc.Arbitrary<Op> = fc.record({
  kind: pick(['delete', 'insert', 'insert', 'move', 'type', 'paragraph', 'heading'] as const),
  a: fc.nat(),
  b: fc.nat(),
  block: pick(NEW_BLOCKS),
});

function apply(doc: ProseNode, op: Op): ProseNode {
  const { schema } = doc.type;
  const tr = transaction(doc);
  const index = op.a % doc.childCount;
  const posOf = (i: number) => {
    let pos = 0;
    for (let k = 0; k < i; k++) pos += doc.child(k).nodeSize;
    return pos;
  };
  const child = doc.child(index);
  const from = posOf(index);
  switch (op.kind) {
    case 'delete':
      return doc.childCount > 1 ? tr.delete(from, from + child.nodeSize).doc : doc;
    case 'insert': {
      const node = loadDocument(transformer, op.block, '\n').doc.firstChild;
      return node ? tr.insert(posOf(op.b % (doc.childCount + 1)), node).doc : doc;
    }
    case 'move': {
      const without = tr.delete(from, from + child.nodeSize);
      if (without.doc.childCount !== doc.childCount - 1) return doc;
      let to = 0;
      for (let k = 0; k < op.b % doc.childCount; k++) to += without.doc.child(k).nodeSize;
      return without.insert(to, child).doc;
    }
    case 'type': {
      const positions = typingPositions(doc, index);
      const pos = positions[op.b % Math.max(1, positions.length)];
      return pos === undefined ? doc : tr.insertText('Q', pos).doc;
    }
    default: {
      const type = schema.nodes[op.kind];
      if (!type || !child.isTextblock || !type.validContent(child.content)) return doc;
      return tr.setNodeMarkup(from, type, op.kind === 'heading' ? { level: 2 } : null).doc;
    }
  }
}

// ---------------------------------------------------------------- the properties

describe('round-trip properties', () => {
  it('without an edit the bytes on disk come back', { timeout: TIMEOUT }, () => {
    fc.assert(
      fc.property(documentText, fc.boolean(), (text, bom) => {
        fc.pre(!startsWithBom(text));
        const { bytes, doc } = onDisk(text, bom);
        fc.pre(verifies(text));
        const loaded = loadDocument(transformer, doc.text, doc.eol, { verify: 'deferred' });
        const pending = splice(loaded.doc, loaded).text;
        expect([...encodeDocument(pending, doc.bom)]).toEqual([...bytes]);
        const verified = open(doc.text);
        expect([...encodeDocument(splice(verified.doc, verified).text, doc.bom)]).toEqual([
          ...bytes,
        ]);
      }),
      OPTIONS,
    );
  });

  it('top-level blocks do not overlap, and only blank space lies between them', {
    timeout: TIMEOUT,
  }, () => {
    fc.assert(
      fc.property(documentText, (text) => {
        fc.pre(!startsWithBom(text));
        const { doc } = onDisk(text);
        const loaded = loadDocument(transformer, doc.text, doc.eol, { verify: 'deferred' });
        let cursor = 0;
        for (const block of loaded.blocks) {
          expect(block.start).toBeGreaterThanOrEqual(cursor);
          expect(block.end).toBeGreaterThan(block.start);
          expect(doc.text.slice(cursor, block.start)).toMatch(/^[ \t\r\n]*$/);
          cursor = block.end;
        }
        expect(doc.text.slice(cursor)).toMatch(/^[ \t\r\n]*$/);
      }),
      OPTIONS,
    );
  });

  it('typing in one block changes no byte outside it', { timeout: TIMEOUT }, () => {
    fc.assert(
      fc.property(documentText, fc.nat(), fc.nat(), (text, block, at) => {
        fc.pre(!startsWithBom(text) && verifies(text));
        const loaded = open(text);
        const typed = typeOne(loaded, block, at);
        if (!typed) return;
        fc.pre(!stealsAPlace(typed.doc, loaded));
        const out = splice(typed.doc, loaded);
        const edited = loaded.blocks[typed.index];
        if (!edited) throw new Error('no such block');
        if (out.check === 'verified') {
          expect(out.text.startsWith(loaded.text.slice(0, edited.start))).toBe(true);
          expect(out.text.endsWith(loaded.text.slice(edited.end))).toBe(true);
        }
        // A repair may loosen a gap or take a block's node instead of its slice, and says so.
        for (const segment of out.segments) {
          if (segment.index === typed.index || out.check === 'repaired') continue;
          expect(out.text.slice(segment.from, segment.to)).toBe(segment.original?.slice);
        }
      }),
      OPTIONS,
    );
  });

  it('a block typed in means in its place what it means on its own', { timeout: TIMEOUT }, () => {
    fc.assert(
      fc.property(documentText, fc.nat(), fc.nat(), (text, block, at) => {
        fc.pre(!startsWithBom(text) && verifies(text));
        const loaded = open(text);
        const typed = typeOne(loaded, block, at);
        if (!typed) return;
        const out = splice(typed.doc, loaded);
        if (out.check === 'mismatch' || out.check === 'unchecked') return;
        const segment = out.segments.find((s) => s.index === typed.index);
        if (!segment) return;
        fc.pre(!keepsIndent(out, segment));
        fc.pre(!crlfHidesIt(text, (twin) => typeOne(twin, block, at)?.doc ?? null));
        const inPlace = transformer.outline(out.text).find((b) => b.start === segment.from);
        // On its own: with the definitions it may refer to, and not on the first line.
        const definitions = transformer
          .outline(out.text)
          .filter((b) => b.type === 'definition' && b.start !== segment.from)
          .map((b) => `\n${out.text.slice(b.start, b.end)}\n`);
        const written = out.text.slice(segment.from, segment.to);
        const alone = transformer.outline(`${definitions.join('')}\n${written}`);
        expect(alone).toHaveLength(definitions.length + 1);
        expect(inPlace?.shape).toBe(alone.at(-1)?.shape);
      }),
      OPTIONS,
    );
  });

  it('after any edits the text parses to the live blocks, or the splice says it does not', {
    timeout: TIMEOUT,
  }, () => {
    fc.assert(
      fc.property(
        documentText,
        fc.array(operation, { minLength: 1, maxLength: 4 }),
        (text, ops) => {
          fc.pre(!startsWithBom(text) && verifies(text));
          const loaded = open(text);
          if (loaded.blocks.length === 0) return;
          fc.pre(!leansOnCode(loaded) && !opensWithRule(loaded));
          const doc = ops.reduce(apply, loaded.doc);
          fc.pre(!stealsAPlace(doc, loaded));
          const out = splice(doc, loaded);
          if (out.check === 'mismatch' || out.check === 'unchecked') return;
          fc.pre(
            !startsWithBom(out.text) && !crlfHidesIt(text, (twin) => ops.reduce(apply, twin.doc)),
          );
          const reopened = transformer.outline(out.text);
          expect(reopened.map((b) => b.start)).toEqual(out.segments.map((s) => s.from));
          for (const [i, segment] of out.segments.entries()) {
            // The parser counts a blank line after indented code to the code in some places.
            const end = reopened[i]?.end ?? 0;
            expect(
              out.text.slice(Math.min(end, segment.to), Math.max(end, segment.to)).trim(),
            ).toBe('');
          }
          const own = new Map(loaded.blocks.map((b) => [b.node, b]));
          for (const [i, segment] of out.segments.entries()) {
            // A block the user added or changed is still the kind of block the editor shows.
            const kind = MDAST_TYPE[segment.node.type.name];
            if (kind) expect(reopened[i]?.type).toBe(kind);
            const untouched = own.get(segment.node);
            if (untouched && segment.original === untouched) {
              expect(reopened[i]?.type).toBe(untouched.type);
              if (out.check === 'verified') {
                // A rule that comes to stand on the first line would open front matter (ADR-0052).
                const written = out.text.slice(segment.from, segment.to);
                if (i > 0 || segment.node.type.name !== 'hr' || written !== '***') {
                  expect(written).toBe(untouched.slice);
                }
              }
            }
          }
        },
      ),
      OPTIONS,
    );
  });
});

// Documents the properties found, shrunk. `it.fails` marks a defect that is still open: the case
// states what should hold, and starts to fail (as "expected to fail") once it does. Take the
// matching exclusion above out with it.
describe('counterexamples', () => {
  const deleteFirst: Op = { kind: 'delete', a: 0, b: 0, block: '' };
  const typeFirst: Op = { kind: 'type', a: 0, b: 0, block: '' };
  const after = (text: string, ...ops: Op[]) => {
    const loaded = open(text);
    const doc = ops.reduce(apply, loaded.doc);
    return { loaded, out: splice(doc, loaded) };
  };
  const types = (text: string) => transformer.outline(text).map((b) => b.type);

  it.fails('MH-33: a rule put above an equal rule leaves the block between them alone', () => {
    const loaded = open('A\n\n&lt;b&gt; *a*\n\n---\n');
    const rule = loaded.doc.type.schema.nodes.hr?.create();
    if (!rule) throw new Error('no rule');
    const doc = transaction(loaded.doc).insert(loaded.doc.child(0).nodeSize, rule).doc;
    expect(splice(doc, loaded).text).toBe('A\n\n---\n\n&lt;b&gt; *a*\n\n---\n');
  });

  it.fails('typing in an indented list keeps its nested list nested', () => {
    // The first line keeps the indent of the gap; the serialized lines below it have none.
    const { out } = after(' - a\n   - b\n', typeFirst);
    const nested = (text: string) =>
      JSON.stringify(transformer.parsePlain(text)).match(/"type":"list"/g)?.length;
    expect(nested(' - a\n   - b\n')).toBe(2);
    expect(out.check !== 'verified' || nested(out.text) === 2).toBe(true);
  });

  it.fails('the splice check does not take one CRLF for a blank line', () => {
    const edit = (eol: string) =>
      after(`[r]: http://x${eol}<x-y>${eol}para${eol}`, deleteFirst).out;
    // Without the definition above it, the paragraph is an HTML block.
    expect(types(edit('\n').text)).toEqual(['html']);
    expect(edit('\n').check).toBe('mismatch');
    expect(edit('\r\n').check).toBe('mismatch');
  });

  it.fails('MH-33: a list added below an unclosed first line "---" is still a list, or reported', () => {
    const { out } = after('---\npara', { kind: 'insert', a: 0, b: 2, block: '7. seven' });
    expect(out.segments.map((s) => s.node.type.name)).toEqual(['hr', 'paragraph', 'ordered_list']);
    expect(types(out.text)).toEqual(['thematicBreak', 'paragraph', 'paragraph']);
    expect(out.check).not.toBe('verified');
  });

  it.fails('MH-34: "2. a" below indented code that is written as a fence is reported', () => {
    const { loaded, out } = after(' \tcode\n\n2. a\n', typeFirst);
    expect(loaded.blocks.map((b) => b.type)).toEqual(['code', 'paragraph']);
    expect(types(out.text)).toEqual(['code', 'list']);
    expect(out.check).not.toBe('verified');
  });

  it.fails('MH-34: two indented code blocks that become one are reported', () => {
    const { loaded, out } = after('  1. a\n  2. b\n\n    one\n\n    two\n', deleteFirst);
    expect(loaded.blocks.map((b) => b.type)).toEqual(['list', 'code', 'code']);
    expect(types(out.text)).toEqual(['code']);
    expect(out.check).not.toBe('verified');
  });

  it.fails('MH-36: a second byte order mark does not shift the blocks', () => {
    // Native strips the first one and hands the page a text that starts with the second.
    const loaded = loadDocument(transformer, '\uFEFFOne\n\nTwo\n', '\n');
    expect(loaded.blocks.at(-1)?.slice).toBe('Two');
  });

  it.fails('MH-36: the browser host decodes a second byte order mark as text', () => {
    // `document.ts`; the app decodes in Swift.
    expect(decodeDocument(encodeDocument('\uFEFFa', true)).text).toBe('\uFEFFa');
  });
});
