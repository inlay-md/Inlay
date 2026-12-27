// SPDX-License-Identifier: Apache-2.0
/** Large drawings and whole pages in a document (ADR-0075), in the parser and the sanitizer. */
import { decodeFixture, readFixtureBytes } from '@inlay-md/fixtures';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import { render } from './index.ts';

const text = (file: string) => decodeFixture(readFixtureBytes(file)).text;
/** The drawings and pages, as they stand in the text. */
const embedded = (source: string) =>
  [...source.matchAll(/^(?:<svg|<!doctype html>)[\s\S]*?(?=\n\n)/gm)].map((m) => m[0]);
/** The blocks of the document that begin with `<`. */
const blocks = (source: string) =>
  unified()
    .use(remarkParse)
    .parse(source)
    .children.map((node) => ({
      type: node.type,
      slice: source.slice(node.position?.start.offset, node.position?.end.offset),
    }))
    .filter(({ slice }) => slice.startsWith('<'));

describe('the parser', () => {
  it('takes a drawing for a paragraph, whole and with its exact place', () => {
    const source = text('embedded-diagrams.md');
    const found = blocks(source);
    expect(found.map((b) => b.type)).toEqual(Array(8).fill('paragraph'));
    expect(found.map((b) => b.slice)).toEqual(embedded(source));
  });

  // `title` is on CommonMark's list of block names, and no other tag that begins a line in these
  // drawings is. A block of HTML can end a paragraph.
  it('takes a drawing for two blocks when its title begins a line', () => {
    const source = text('embedded-diagram.md');
    const found = blocks(source);
    expect(found.map((b) => b.type)).toEqual(['paragraph', 'html']);
    expect(found[1]?.slice).toMatch(/^<title /);
    expect(found.map((b) => b.slice).join('\n')).toBe(embedded(source)[0]);
  });

  it('takes a page for two blocks, which together are the page', () => {
    const source = text('embedded-pages-charts.md');
    const found = blocks(source);
    expect(found.map((b) => b.type)).toEqual(Array(8).fill('html'));
    const pairs = [0, 2, 4, 6].map((i) => `${found[i]?.slice}\n${found[i + 1]?.slice}`);
    expect(pairs).toEqual(embedded(source));
  });
});

describe('drawings in a page without scripts', () => {
  const source = text('embedded-diagrams.md');
  const { html } = render(source, { mode: 'static' });
  const count = (pattern: RegExp) => html.match(pattern)?.length ?? 0;

  it('keep every shape, their markers and masks', () => {
    const drawn = embedded(source).join('');
    for (const tag of ['rect', 'text', 'line', 'g', 'marker', 'mask', 'title', 'desc'])
      expect(count(new RegExp(`<${tag}[ >]`, 'g')), tag).toBe(
        drawn.match(new RegExp(`<${tag}[ >]`, 'g'))?.length,
      );
    expect(html).toContain('stroke="context-stroke"');
    expect(html).toContain('orient="auto-start-reverse"');
    expect(count(/marker-end="url\(#arrow\)"/g)).toBe(5 + 3 + 4);
  });

  it('have no element for the metadata', () => {
    expect(html).not.toMatch(/<\/?(?:metadata|c2pa:manifest)/);
  });
});

it('a page without scripts keeps its text and tables, and nothing of it runs', () => {
  const { html, meta } = render(text('embedded-page-tabs.md'), { mode: 'static' });
  expect(html).not.toMatch(/<script|onclick|onload|<link|<noscript/);
  expect(html.match(/<td/g)).toHaveLength(267 + 28 * 3);
  expect(html.match(/<canvas/g)).toHaveLength(2);
  expect(meta.hasScripts).toBe(true);
});
