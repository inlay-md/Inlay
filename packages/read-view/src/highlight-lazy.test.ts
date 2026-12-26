// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The Read view paints plain code first and colours it block by block; Quick Look and export
 * colour while they render. The same document has to come out the same (ADR-0068).
 */
import { decodeFixture, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import { render } from '@inlay-md/md-render';
import { createBundledHighlighter } from '@inlay-md/md-render/bundled';
import { describe, expect, it } from 'vitest';
import { upgradeCodeBlocks } from './highlight-lazy.ts';

const bundled = createBundledHighlighter();

const blocksOf = (root: ParentNode) =>
  [...root.querySelectorAll('pre')].map((pre) => pre.outerHTML);
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

async function inReadView(markdown: string): Promise<string[]> {
  const { html, meta } = render(markdown);
  const page = parse(html);
  await upgradeCodeBlocks(page, meta.codeLanguages);
  return blocksOf(page);
}
const inBundle = (markdown: string) =>
  blocksOf(parse(render(markdown, { highlighter: bundled }).html));
const coloured = (blocks: string[]) => blocks.map((block) => block.includes('class="shiki'));

/** A block of `lines` lines of 300 characters: the longest that are coloured. */
const fence = (lines: number, lang = 'js') =>
  `\`\`\`${lang}\n${`${'f(a, "b");'.repeat(30)}\n`.repeat(lines)}\`\`\`\n\n`;

describe('the Read view colours what the bundle colours', { timeout: 60_000 }, () => {
  it.fails('a document over the limit: the blocks after it are plain in both', async () => {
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
