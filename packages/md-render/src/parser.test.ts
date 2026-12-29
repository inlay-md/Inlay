// SPDX-License-Identifier: Apache-2.0
/**
 * Lists, quotes and indented code where micromark misjudges what stands above them (MH-34), and
 * drawings, which are blocks here and not in CommonMark (ADR-0078).
 */
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import { remarkBlocks, render } from './index.ts';

/** The block elements of the rendered text; of their attributes only the number a list starts at. */
const blocks = (markdown: string): string =>
  (render(markdown).html.match(/<\/?(ul|ol|li|blockquote|p|pre|hr|h2|table)\b[^>]*>/g) ?? [])
    .map((tag) => {
      const start = / start="\d+"/.exec(tag)?.[0] ?? '';
      return tag.replace(/^(<\/?\w+).*$/, `$1${start}>`);
    })
    .join('');

describe('a first line --- that is not front matter', () => {
  it.each([
    ['a list', '---\n\nIntro\n\n- item\n', '<hr><p></p><ul><li></li></ul>'],
    ['a quote', '---\n\n> q\n', '<hr><blockquote><p></p></blockquote>'],
    ['an ordered list', '---\npara\n\n7. x\n', '<hr><p></p><ol start="7"><li></li></ol>'],
    ['CRLF', '---\r\n\r\n- item\r\n', '<hr><ul><li></li></ul>'],
  ])('%s below it is one', (_name, text, expected) => {
    expect(blocks(text)).toBe(expected);
  });

  it('front matter is still read, and only on the first line', () => {
    expect(render('---\na: 1\n---\n\n- x\n').meta.frontMatter).toBe('a: 1');
    expect(blocks('---\na: 1\n---\n\n- x\n')).toBe('<ul><li></li></ul>');
    expect(render('---\n---\n').meta.frontMatter).toBe('');
    expect(blocks('x\n\n---\n\n- a\n\n---\n')).toBe('<p></p><hr><ul><li></li></ul><hr>');
  });
});

describe('indented code', () => {
  it.each([
    [
      'a list that does not start at 1, below it',
      '    code\n\n2. a\n',
      '<pre></pre><ol start="2"><li></li></ol>',
    ],
    [
      'the same without a blank line',
      '    code\n2. a\n',
      '<pre></pre><ol start="2"><li></li></ol>',
    ],
    [
      'a list with an empty item below it',
      '    code\n\n-\n- a\n',
      '<pre></pre><ul><li></li><li></li></ul>',
    ],
    [
      'with a blank line in it, below a list',
      '  1. a\n  2. b\n\n    one\n\n    two\n',
      '<ol><li></li><li></li></ol><pre></pre>',
    ],
  ])('%s', (_name, text, expected) => {
    expect(blocks(text)).toBe(expected);
  });

  it.each([
    ['a paragraph is not interrupted by "2."', 'para\n2. a\n', '<p></p>'],
    ['nor by indented text', 'para\n    more\n', '<p></p>'],
    [
      'code in a quote ends with the quote',
      '>     code\n    more\n',
      '<blockquote><pre></pre></blockquote><pre></pre>',
    ],
    [
      'a lazy line continues a paragraph, not code',
      '> a\n    b\n',
      '<blockquote><p></p></blockquote>',
    ],
    [
      'code in an item',
      '- a\n\n      code\n\n      more\n',
      '<ul><li><p></p><pre></pre></li></ul>',
    ],
    ['a tab', '\tcode\n\n\tmore\n', '<pre></pre>'],
  ])('%s', (_name, text, expected) => {
    expect(blocks(text)).toBe(expected);
  });
});

describe('a drawing that stands by itself is one block of HTML', () => {
  const tree = (text: string, ours: boolean) =>
    (ours ? unified().use(remarkParse).use(remarkBlocks) : unified().use(remarkParse)).parse(text);
  /** The top-level blocks: their type and their text. */
  const tops = (text: string, ours = true) =>
    tree(text, ours).children.map((node) => [
      node.type,
      text.slice(node.position?.start.offset, node.position?.end.offset),
    ]);
  const META = '<metadata><x:y>text *with* _marks_</x:y></metadata>';

  it.each([
    [
      'whose first line goes on after the tag',
      `<svg width="9">${META}\n<g>\n<text>a</text></g>\n</svg>`,
    ],
    ['whose title begins a line', `<svg width="9">${META}\n<title>T</title>\n<g></g>\n</svg>`],
    ['with definitions next', `<svg width="9">${META}<title>T</title>\n<defs>\n</defs>\n</svg>`],
    ['with a shape next', `<svg width="9">${META}<title>T</title>\n<rect/>\n<line/>\n</svg>`],
    ['with its tag alone on the line', '<svg width="9">\n  <rect/>\n</svg>'],
    ['on one line', '<svg width="9"><rect/></svg>'],
    ['with a blank line in it', `<svg>${META}\n<g></g>\n\n<title>T</title>\n   \n<g></g>\n</svg>`],
    ['with a drawing in it', '<svg><g/>\n<svg><title>T</title>\n</svg>\n\n<g></g>\n</svg>'],
    ['with a style sheet in it', '<svg><g/>\n<style>\n.a { fill: red; }\n\n</style>\n</svg>'],
    ['with a tag over two lines', '<svg width="9"\n  height="9"><rect/>\n<title>T</title>\n</svg>'],
  ])('%s', (_name, drawing) => {
    expect(tops(`Before.\n\n${drawing}\n\nAfter.\n`)).toEqual([
      ['paragraph', 'Before.'],
      ['html', drawing],
      ['paragraph', 'After.'],
    ]);
    // At both ends of the text, below a heading, with other line endings.
    expect(tops(drawing)).toEqual([['html', drawing]]);
    expect(tops(`# H\n${drawing}\n`)[1]).toEqual(['html', drawing]);
    const windows = drawing.replaceAll('\n', '\r\n');
    expect(tops(`\r\n${windows}\r\n\r\nAfter.\r\n`)[0]).toEqual(['html', windows]);
  });

  it('in a quote and in a list item as well', () => {
    const drawing = `<svg>${META}\n<title>T</title>\n</svg>`;
    for (const [first, next] of [
      ['> ', '> '],
      ['- ', '  '],
    ] as const) {
      const [container] = tree(first + drawing.replaceAll('\n', `\n${next}`), true).children;
      const inside = JSON.stringify(container);
      expect(inside.match(/"type":"html"/g)).toHaveLength(1);
      expect(inside).toContain(JSON.stringify(drawing));
    }
  });

  it.each([
    ['an icon with text after it', '<svg width="9"><rect/></svg> A word.\n\nAfter.\n'],
    ['an icon with text on the next line', '<svg width="9"><rect/></svg>\nA word.\n'],
    ['an icon in the middle of a paragraph', 'A word\n<svg width="9"><rect/></svg>\n'],
    ['two icons on a line', '<svg><rect/></svg> <svg><rect/></svg>\n'],
    ['a drawing that is never closed', '<svg><g>\n<title>T</title>\n\nAfter.\n\n- item\n'],
    ['a drawing in a fence', '```html\n<svg><g>\n\n</svg>\n```\n'],
    ['another tag', '<svgx><g>\n\n</svgx>\n'],
    ['an icon with a list on the next line', '<svg><g/></svg>\n- item\n'],
    ['an icon with a heading on the next line', '<svg><g/></svg>\n# H\n'],
    ['a tag that closes itself', '<svg width="9"/>\n\n</svg>\n'],
    ['a drawing whose end is typed as text', '<svg><g>\n\nText \\</svg>\n'],
    ['an icon in a quote with text on the next line', '> <svg><g/></svg>\n> text\n'],
    ['an icon in a quote with a list on the next line', '> <svg><g/></svg>\n> - item\n'],
    ['a drawing that goes on after its quote', '> <svg><g>\n> - a\n> - b\n</svg>\n'],
    ['a drawing that goes on after its item', '- <svg><g>\n- b\n\n</svg>\n'],
    ['a drawing in a quote with text below it', '> <svg><g>\n> - a\n> </svg>\n> x\n'],
  ])('%s stays what it is in CommonMark', (_name, text) => {
    expect(tops(text)).toEqual(tops(text, false));
  });

  it.each([
    ['that are not closed', `${'<svg><g>\n\n'.repeat(20_000)}</svg>\n`],
    ['in each other', `${'<svg><g>\n\n'.repeat(20_000)}${'</svg>\n\n'.repeat(20_000)}`],
    [
      'in each other in a quote that ends too early',
      `${'> <svg><g>\n>\n'.repeat(20_000)}${'> </svg>\n>\n'.repeat(19_999)}</svg>\n`,
    ],
  ])('takes no longer when there are very many %s', { timeout: 30_000 }, (_name, text) => {
    const started = performance.now();
    tops(text);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
