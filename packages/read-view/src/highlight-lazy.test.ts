// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The Read view paints plain code first and colours it block by block; Quick Look and export
 * colour while they render. The same document has to come out the same (ADR-0068).
 */
import { decodeFixture, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import { render } from '@inlay-md/md-render';
import { createBundledHighlighter } from '@inlay-md/md-render/bundled';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { upgradeCodeBlocks } from './highlight-lazy.ts';

const bundled = createBundledHighlighter();

const blocksOf = (root: ParentNode) =>
  [...root.querySelectorAll('pre')].map((pre) => pre.outerHTML);
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

/** Colours are compared without the limit in time, which only a slow machine would reach. */
async function inReadView(markdown: string, limit: 'timed' | 'untimed' = 'untimed') {
  const { html, meta } = render(markdown);
  const page = parse(html);
  if (limit === 'timed') await upgradeCodeBlocks(page, meta.codeLanguages);
  else await upgradeCodeBlocks(page, meta.codeLanguages, () => false);
  return blocksOf(page);
}
const inBundle = (markdown: string) =>
  blocksOf(parse(render(markdown, { highlighter: bundled }).html));
const coloured = (blocks: string[]) => blocks.map((block) => block.includes('class="shiki'));

/** A block of `lines` lines of 300 characters: the longest that are coloured. */
const fence = (lines: number, lang = 'js') =>
  `\`\`\`${lang}\n${`${'f(a, "b");'.repeat(30)}\n`.repeat(lines)}\`\`\`\n\n`;

describe('the Read view colours what the bundle colours', { timeout: 60_000 }, () => {
  it('a document over the limit: the blocks after it are plain in both', async () => {
    // 8 million units each; the limit for a document is 20 million.
    const text = `${fence(89).repeat(4)}\`\`\`js\nlet a = 1\n\`\`\`\n`;
    const read = await inReadView(text);
    expect(coloured(inBundle(text))).toEqual([true, true, false, false, false]);
    expect(coloured(read)).toEqual([true, true, false, false, false]);
    expect(read).toEqual(inBundle(text));
  });

  it('a block over its own limit, and languages nobody knows', async () => {
    const text = `${fence(120)}${fence(89, 'nope')}${fence(3)}${fence(2, 'mermaid')}${fence(3, 'TS')}`;
    const read = await inReadView(text);
    expect(coloured(read)).toEqual(coloured(inBundle(text)));
    expect(coloured(read)[0]).toBe(false);
    expect(coloured(read)[2]).toBe(true);
  });

  it('every fixture', async () => {
    for (const { file, utf8, render: rendered } of manifest) {
      if (utf8 === false || rendered === false) continue;
      const { text } = decodeFixture(readFixtureBytes(file));
      expect(await inReadView(text), file).toEqual(inBundle(text));
    }
  });
});

describe('colouring stops when its time is up (MH-42)', { timeout: 60_000 }, () => {
  afterEach(() => vi.restoreAllMocks());

  it('the Read view has a limit too: the rest of the page stays plain', async () => {
    let now = 1_000;
    // A clock that goes on by one millisecond with every look at it.
    vi.spyOn(Date, 'now').mockImplementation(() => ++now);
    const small = '```js\nlet a = 1\n```\n\n';
    const read = await inReadView(`${small}${fence(60)}${small}`, 'timed');
    expect(coloured(read)).toEqual([true, false, false]);
    expect(parse(read[1] ?? '').body.textContent).toBe(`${'f(a, "b");'.repeat(30)}\n`.repeat(60));
  });
});
