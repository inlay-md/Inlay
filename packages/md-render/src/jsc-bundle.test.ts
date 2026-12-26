// SPDX-License-Identifier: Apache-2.0
import vm from 'node:vm';
import { decodeFixture, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildJsc } from '../scripts/build-jsc.ts';
import { BUNDLED_LANGUAGE_IDS, createBundledHighlighter } from './highlight-bundled.ts';
import { render } from './index.ts';

interface JscRender {
  render(
    markdown: string,
    options?: Record<string, unknown>,
  ): { html: string; meta: Record<string, unknown> };
  version: string;
  themeCSS: string;
  languages: string[];
}

/** `x = "`, then underscores and spaces in turns. */
const JAVA = [10, 200, 65, 5, 13, 30, 32, 61, 3, 54, 22].reduce(
  (line, count, i) => line + (i % 2 ? ' ' : '_').repeat(count),
  'x = "',
);

describe('JavaScriptCore bundle', () => {
  let code = '';
  let api: JscRender;

  beforeAll(async () => {
    const result = await buildJsc({ write: false });
    const file = result.outputFiles?.[0];
    expect(file).toBeDefined();
    code = file?.text ?? '';
    // Bare context: no console, no setTimeout, no TextEncoder, no DOM — like a fresh JSContext.
    const context = vm.createContext(Object.create(null));
    vm.runInContext(code, context, { filename: 'md-render.jsc.js' });
    api = vm.runInContext('InlayRender', context) as JscRender;
  }, 120_000);

  // The time limits below are for a busy machine; each test takes a moment on its own.
  it('is a self-contained IIFE exposing render, version, themeCSS and languages', {
    timeout: 60_000,
  }, () => {
    expect(code).toMatch(/^var InlayRender = \(\(\) => \{/m);
    expect(code).not.toMatch(/\b(navigator|localStorage|sessionStorage)\./);
    // The bare context has no URL constructor either; rewriting must still work (ADR-0006).
    const rewritten = api.render('<script src="https://cdn.jsdelivr.net/npm/d3@7"></script>\n', {
      vendorBaseURL: 'cid:v/',
    });
    expect(rewritten.html).toContain('src="cid:v/d3/d3.min.js"');
    expect(rewritten.meta['rewrittenUrls']).toBe(1);
    expect(typeof api.version).toBe('string');
    expect(api.themeCSS).toContain('--inlay-bg');
    expect(api.languages).toContain('swift');
    const out = api.render('# Hi\n\nTiếng Việt <b>x</b>\n\n```js\nlet a = 1\n```\n', {
      mode: 'static',
    });
    expect(out.meta.title).toBe('Hi');
    expect(out.meta.lineCount).toBe(8);
    expect(out.html).toContain('Tiếng Việt <b>x</b>');
    expect(out.html).toContain('class="shiki');
  });

  it('colours a document the same on a slow machine (MH-35)', { timeout: 60_000 }, () => {
    const { text } = decodeFixture(readFixtureBytes('highlighting.md'));
    const context = vm.createContext(Object.create(null));
    vm.runInContext(code, context, { filename: 'md-render.jsc.js' });
    vm.runInContext('let now = 0; Date.now = () => (now += 1000);', context);
    const slow = vm.runInContext('InlayRender', context) as JscRender;
    expect(slow.render(text).html).toBe(api.render(text).html);
  });

  // Text for which some expression of a grammar takes time that grows with the square or the cube
  // of the length, or doubles with every character (C++). A context can be interrupted.
  it.each([
    ['C++, a run of & after a word', 'cpp', `x ${'&'.repeat(60)}`],
    ['C++, a run of * after a word', 'cpp', `x ${'*'.repeat(60)}_`],
    ['CSS, escapes in a name', 'css', 'a\\'.repeat(60)],
    ['CSS, a Chinese name of an attribute', 'css', `a[${'漢'.repeat(40)}] { color: red }`],
    ['Go, a struct on one line that is not closed', 'go', `type T struct {${'a'.repeat(60)}`],
    ['Java, underscores and spaces', 'java', JAVA],
    ['C#, a type with stars', 'csharp', `a ${'* '.repeat(40)}a`],
    ['C#, tuples in a tuple', 'csharp', `(${' (a)'.repeat(40)} a`],
    ['C#, generics in a generic', 'csharp', `A<${' <b>'.repeat(40)} a`],
    ['C#, a name with dots', 'csharp', `a ${'. a '.repeat(40)}(`],
    ['shell, a run of <', 'sh', '<'.repeat(20_000)],
    ['Markdown, a run of backticks', 'md', `x = "${'`'.repeat(4_000)}`],
    ['JavaScript, a long Chinese string', 'js', `let a = "${'漢'.repeat(12_000)}"`],
  ])('is done in bounded time: %s', { timeout: 60_000 }, (_name, lang, line) => {
    const context = vm.createContext(Object.create(null));
    vm.runInContext(code, context, { filename: 'md-render.jsc.js' });
    context.text = `\`\`\`\`\`${lang}\nint a;\n${line}\nint b;\n\`\`\`\`\`\n`;
    const html = vm.runInContext('InlayRender.render(text).html', context, { timeout: 30_000 });
    expect(html).toContain('class="shiki');
  });

  /**
   * One line per kind of repetition, for every grammar. An expression whose time doubles does
   * not finish any of them that it is sensitive to, whatever the machine. JavaScript cannot count
   * the steps of a match, so the stop is a clock; it is far above what the lines need.
   */
  const ATOMS = [
    ...['a', '_', '0', '漢', 'é', '*', '&', '<', '>', '(', ')', '[', ']', '{', '}', '[]', '()'],
    ...[
      '{}',
      '<b>',
      '(a)',
      '"',
      "'",
      '`',
      '~',
      '\\',
      '\\a',
      '/',
      '#',
      '$',
      '@',
      '%',
      '!',
      '?',
      ':',
    ],
    ...['::', ';', ',', '.', '. a', '=', '-', '+', '|', '^', 'a.', 'a,', 'a:', 'a='],
  ];
  // Several brackets open at once: nested ones are written out to a fixed depth (`REPAIRS`).
  const OPEN = ['((((((', 'A<<<<<<', 'a[[[[[[', '{{{{{{'];
  const NESTED = ['(a)', '<b>', '[a]', '{a}', 'a', 'a,', '()'];
  const spaced = (atoms: string[]) => atoms.flatMap((atom) => [atom, `${atom} `]);
  const LINES = [
    ...spaced(ATOMS).flatMap((one) => [`a ${one.repeat(40)}a`, `(${one.repeat(40)} a`]),
    ...spaced(NESTED).flatMap((one) => OPEN.map((open) => `${open}${one.repeat(40)} a`)),
  ];

  it.each(BUNDLED_LANGUAGE_IDS.filter((id) => id !== 'csharp'))(
    'finishes repetitions of all kinds: %s',
    { timeout: 60_000 },
    (lang) => sweep(lang),
  );

  it.fails('finishes repetitions of all kinds: csharp', { timeout: 60_000 }, () => sweep('csharp'));

  let shared: vm.Context | null = null;
  function sweep(lang: string): void {
    if (!shared) {
      shared = vm.createContext(Object.create(null));
      vm.runInContext(code, shared, { filename: 'md-render.jsc.js' });
    }
    const context = shared;
    context.text = LINES.map((line) => `~~~~~${lang}\n${line}\n~~~~~\n`).join('\n');
    const html = vm.runInContext('InlayRender.render(text).html', context, { timeout: 30_000 });
    expect(String(html).match(/class="shiki/g)).toHaveLength(LINES.length);
  }

  it('renders every fixture identically to the browser build in every mode (parity, ADR-0006)', () => {
    const highlighter = createBundledHighlighter();
    for (const entry of manifest) {
      if (entry.render === false || entry.utf8 === false) continue;
      const { text } = decodeFixture(readFixtureBytes(entry.file));
      for (const mode of ['full', 'static', 'sanitized'] as const) {
        const expected = render(text, { mode, highlighter, vendorBaseURL: 'cid:vendor/' });
        const actual = api.render(text, { mode, vendorBaseURL: 'cid:vendor/' });
        expect(actual.html, `${entry.file} [${mode}]`).toBe(expected.html);
        expect(actual.meta, `${entry.file} [${mode}] meta`).toEqual(expected.meta);
      }
    }
  }, 60_000);
});
