// SPDX-License-Identifier: Apache-2.0
import { decodeFixture, readFixtureBytes } from '@inlay-md/fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_LINE, MAX_RUN } from './highlight.ts';
import { BUNDLED_LANGUAGE_IDS, createBundledHighlighter } from './highlight-bundled.ts';
import { highlightToHtml, render, resolveLanguageId } from './index.ts';

describe('highlighter', () => {
  const hl = createBundledHighlighter();

  it('resolves Shiki aliases and our extra aliases', () => {
    for (const lang of [
      'js',
      'ts',
      'py',
      'sh',
      'bash',
      'zsh',
      'yml',
      'md',
      'rb',
      'cs',
      'c++',
      'golang',
      'objc',
      'kt',
      'docker',
      'rs',
      'console',
    ]) {
      expect(hl.supports(lang), lang).toBe(true);
    }
    expect(hl.supports('nope')).toBe(false);
    expect(hl.supports('')).toBe(false);
    expect(resolveLanguageId('GoLang', ['go'])).toBe('go');
    expect(resolveLanguageId('x', ['go'])).toBeNull();
  });

  it('every bundled id is loaded exactly once', () => {
    expect(new Set(BUNDLED_LANGUAGE_IDS).size).toBe(BUNDLED_LANGUAGE_IDS.length);
    for (const id of BUNDLED_LANGUAGE_IDS) expect(hl.supports(id), id).toBe(true);
  });

  it('produces dual-theme HTML for in-place upgrades', () => {
    const html = highlightToHtml(hl, 'let x = 1', 'js');
    expect(html).toMatch(
      /^<pre class="shiki shiki-themes github-light github-dark" style="--shiki-light:[^"]+" tabindex="0" data-lang="js"><code>/,
    );
    expect(html).toContain('</code></pre>');
    expect(highlightToHtml(hl, 'x', 'nope')).toBeNull();
  });
});

describe('the colours do not depend on the speed of the machine (MH-35)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const slow = () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
  };

  it('a document comes out the same when every step takes a second', () => {
    const highlighter = createBundledHighlighter();
    const { text } = decodeFixture(readFixtureBytes('highlighting.md'));
    const html = render(text, { highlighter }).html;
    slow();
    expect(render(text, { highlighter }).html).toBe(html);
  });

  /** The lines of a block that got more than one colour. */
  const coloured = (code: string) => {
    const html = highlightToHtml(createBundledHighlighter(), code, 'js') ?? '';
    const lines = html.split('<span class="line">').slice(1);
    return lines.map((line) => new Set(line.match(/--shiki-light:#\w+/g)).size > 1);
  };

  it('a line is coloured up to a length, not up to a time', () => {
    const line = (length: number) => 'f(a, "b");'.repeat(length / 10);
    slow();
    expect(coloured(`${line(MAX_LINE)}\nlet b = 1`)).toEqual([true, true]);
    expect(coloured(`${line(MAX_LINE + 10)}\nlet b = 1`)).toEqual([false, true]);
  });

  it('nor is a line with a very long word, which some grammars take minutes for', () => {
    const line = (length: number) => `let a = "${'x'.repeat(length)}"`;
    expect(coloured(`${line(MAX_RUN)}\nlet b = 1`)).toEqual([true, true]);
    const started = performance.now();
    expect(coloured(`${line(100_000)}\nlet b = 1`)).toEqual([false, true]);
    // Minutes without the limit on the word; the margin is for a busy machine.
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('a line that is left plain keeps its text', () => {
    const code = `let a = "<${'x'.repeat(MAX_RUN + 1)}&"`;
    const html = highlightToHtml(createBundledHighlighter(), code, 'js') ?? '';
    const template = html.replace(/<[^>]*>/g, '');
    expect(template.replace(/&#x3C;/g, '<').replace(/&#x26;/g, '&')).toBe(code);
  });
});
