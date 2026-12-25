// SPDX-License-Identifier: Apache-2.0
/** Lists, quotes and indented code where micromark misjudges what stands above them (MH-34). */
import { describe, expect, it } from 'vitest';
import { render } from './index.ts';

/** The block elements of the rendered text; of their attributes only the number a list starts at. */
const blocks = (markdown: string): string =>
  (render(markdown).html.match(/<\/?(ul|ol|li|blockquote|p|pre|hr|h2|table)\b[^>]*>/g) ?? [])
    .map((tag) => {
      const start = / start="\d+"/.exec(tag)?.[0] ?? '';
      return tag.replace(/^(<\/?\w+).*$/, `$1${start}>`);
    })
    .join('');

describe('a first line --- that is not front matter', () => {
  it.fails.each([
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
  it.fails.each([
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
