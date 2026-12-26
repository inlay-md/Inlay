// SPDX-License-Identifier: Apache-2.0
import { decodeFixture, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import cpp from '@shikijs/langs/cpp';
import csharp from '@shikijs/langs/csharp';
import css from '@shikijs/langs/css';
import go from '@shikijs/langs/go';
import scss from '@shikijs/langs/scss';
import type { LanguageRegistration } from '@shikijs/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENGINE_OPTIONS,
  highlightWork,
  MAX_BLOCK_WORK,
  MAX_DOCUMENT_WORK,
  MAX_LINE,
  repaired,
} from './highlight.ts';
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

  const line = (length: number) => 'f(a, "b");'.repeat(length / 10);

  it('a line is coloured up to a length, not up to a time', () => {
    slow();
    expect(coloured(`${line(MAX_LINE)}\nlet b = 1`)).toEqual([true, true]);
    expect(coloured(`${line(MAX_LINE + 10)}\nlet b = 1`)).toEqual([false, true]);
  });

  it('a line that is left plain keeps its text', () => {
    const code = `let a = "<${'漢'.repeat(MAX_LINE)}&"`;
    const html = highlightToHtml(createBundledHighlighter(), code, 'js') ?? '';
    const text = html.replace(/<[^>]*>/g, '');
    expect(text.replace(/&#x3C;/g, '<').replace(/&#x26;/g, '&')).toBe(code);
  });

  it('a block is coloured up to an amount of work, and so is a document', () => {
    const highlighter = createBundledHighlighter();
    const lines = (work: number) => `${line(100)}\n`.repeat(work / 100 ** 2);
    expect(highlightWork(lines(1_000_000))).toBe(1_000_000);
    expect(highlighter.highlight(lines(MAX_BLOCK_WORK) + line(100), 'js')).toBeNull();
    // Long lines are plain and cost nothing.
    expect(highlightWork(`${line(MAX_LINE + 10)}\n`.repeat(1_000))).toBe(0);

    // Counted, not coloured: that would take a while.
    const seen: number[] = [];
    const counting = {
      supports: () => true,
      highlight: (code: string) => {
        seen.push(highlightWork(code));
        return null;
      },
    };
    const fence = `\`\`\`js\n${lines(8_000_000)}\`\`\`\n\n`;
    const { html } = render(fence.repeat(4), { highlighter: counting });
    expect(seen).toEqual([8_000_000, 8_000_000]);
    expect(seen.reduce((a, b) => a + b)).toBeLessThanOrEqual(MAX_DOCUMENT_WORK);
    expect(html.match(/<pre/g)).toHaveLength(4);
  });

  it('no code in the fixtures comes near the limits', () => {
    for (const { file, utf8 } of manifest) {
      if (utf8 === false) continue;
      const { text } = decodeFixture(readFixtureBytes(file));
      let work = 0;
      const highlight = (code: string) => {
        work += highlightWork(code);
        return null;
      };
      render(text, { highlighter: { supports: () => true, highlight } });
      expect(work, file).toBeLessThan(MAX_DOCUMENT_WORK / 2);
    }
  });
});

describe('expressions that could be tried in endlessly many ways are repaired (MH-35)', () => {
  const expressions = (languages: LanguageRegistration[]): string[] => {
    const found = new Set<string>();
    const walk = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, inner] of Object.entries(value)) {
        if (typeof inner !== 'string') walk(inner);
        else if (/^(?:match|begin|end|while)$/.test(key)) found.add(inner);
      }
    };
    walk(languages);
    return [...found];
  };

  // After an update of Shiki the numbers may differ; 0 means that the repair no longer applies,
  // and the lines of the test "is done in bounded time" say whether it is still needed.
  it.each([
    ['cpp', cpp, 97],
    ['css', css, 13],
    ['scss', scss, 18],
    ['go', go, 1],
    ['csharp', csharp, 31],
  ])('%s: they compile like the ones they replace', (_name, languages, count) => {
    const changed = expressions(languages).filter((one) => repaired(one) !== one);
    expect(changed).toHaveLength(count);
    for (const one of changed) {
      expect(() => ENGINE_OPTIONS.regexConstructor(one)).not.toThrow();
      expect(repaired(repaired(one))).toBe(repaired(one));
    }
  });
});
