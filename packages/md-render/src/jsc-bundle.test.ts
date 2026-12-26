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

  // The time limits below are for a busy machine; each test takes a moment on its own. Where
  // colours are compared, colouring has no limit in time (`highlightMs: 0`).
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
    const untimed = { highlightMs: 0 };
    expect(slow.render(text, untimed).html).toBe(api.render(text, untimed).html);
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
    ['C#, tuples in six open ones', 'csharp', `((((((${'(a)'.repeat(40)} a`],
    ['C#, generics in a generic', 'csharp', `A<${' <b>'.repeat(40)} a`],
    ['C#, a name with dots', 'csharp', `a ${'. a '.repeat(40)}(`],
    ['shell, a run of <', 'sh', '<'.repeat(20_000)],
    ['Markdown, a run of backticks', 'md', `x = "${'`'.repeat(4_000)}`],
    ['JavaScript, a long Chinese string', 'js', `let a = "${'漢'.repeat(12_000)}"`],
  ])('is done in bounded time: %s', { timeout: 60_000 }, (_name, lang, line) => {
    const context = vm.createContext(Object.create(null));
    vm.runInContext(code, context, { filename: 'md-render.jsc.js' });
    context.text = `\`\`\`\`\`${lang}\nint a;\n${line}\nint b;\n\`\`\`\`\`\n`;
    const html = vm.runInContext('InlayRender.render(text, { highlightMs: 0 }).html', context, {
      timeout: 30_000,
    });
    expect(html).toContain('class="shiki');
  });

  describe('colouring stops when its time is up (MH-42)', () => {
    /** The bundle in a context of its own, whose clock goes on by `step` with every look at it. */
    const withClock = (step: number): vm.Context => {
      const context = vm.createContext(Object.create(null));
      vm.runInContext(code, context, { filename: 'md-render.jsc.js' });
      context.step = step;
      vm.runInContext('let now = 1000; Date.now = () => (now += step);', context);
      return context;
    };
    const run = (context: vm.Context, text: string, options: Record<string, unknown> = {}) => {
      Object.assign(context, { text, options });
      return String(
        vm.runInContext('InlayRender.render(text, options).html', context, { timeout: 20_000 }),
      );
    };
    const coloured = (html: string) =>
      [...html.matchAll(/<pre([^>]*)>/g)].map(([, attributes]) => attributes?.includes('shiki'));
    const textOf = (html: string) =>
      html
        .replace(/<[^>]*>/g, '')
        .replace(/&#x([\dA-F]+);/g, (_all, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
    const fence = (body: string) => `\`\`\`js\n${body}\n\`\`\`\n\n`;
    const SMALL = 'let a = "b"; // c';
    const LARGE = Array(200).fill('f(a, "b", [1, 2]); // c').join('\n');

    it('the block it happens in is plain as a whole, and so are those after it', () => {
      const text = fence(SMALL) + fence(LARGE) + fence(SMALL);
      // One millisecond for each match: far more than the first block needs, far less than the second.
      const html = run(withClock(1), text, { highlightMs: 1_000 });
      expect(coloured(html)).toEqual([true, false, false]);
      expect(textOf(html)).toContain(`${SMALL}\n${LARGE}\n`);
      expect(html).toContain('<code class="language-js">');
    });

    it('there is a limit when the caller names none', () => {
      const html = run(withClock(1_000), fence(SMALL) + fence(LARGE));
      expect(coloured(html)).toEqual([false, false]);
    });

    it('without a limit the clock does not count', () => {
      const text = fence(SMALL) + fence(LARGE);
      const html = run(withClock(1_000), text, { highlightMs: 0 });
      expect(coloured(html)).toEqual([true, true]);
    });

    it('a context that was stopped once colours the next document', () => {
      const context = withClock(1);
      run(context, fence(LARGE), { highlightMs: 100 });
      expect(run(context, fence(SMALL))).toBe(api.render(fence(SMALL)).html);
    });

    // A document the limits of MH-35 let through: two blocks of 111 lines of 300 characters, each
    // line seconds of work. Without a stop it takes many minutes.
    it('the hardest document we know ends', { timeout: 60_000 }, () => {
      const hard = `a = ({x}${' '.repeat(291)}!`;
      const context = vm.createContext(Object.create(null));
      vm.runInContext(code, context, { filename: 'md-render.jsc.js' });
      const body = Array(111).fill(hard).join('\n');
      const html = run(context, fence(body).repeat(2) + fence(SMALL), { highlightMs: 500 });
      expect(coloured(html)).toEqual([false, false, false]);
      expect(textOf(html)).toContain(body);
    });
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

  it.each(BUNDLED_LANGUAGE_IDS)(
    'finishes repetitions of all kinds: %s',
    { timeout: 60_000 },
    (lang) => sweep(lang),
  );

  let shared: vm.Context | null = null;
  function sweep(lang: string): void {
    if (!shared) {
      shared = vm.createContext(Object.create(null));
      vm.runInContext(code, shared, { filename: 'md-render.jsc.js' });
    }
    const context = shared;
    context.text = LINES.map((line) => `~~~~~${lang}\n${line}\n~~~~~\n`).join('\n');
    const html = vm.runInContext('InlayRender.render(text, { highlightMs: 0 }).html', context, {
      timeout: 30_000,
    });
    expect(String(html).match(/class="shiki/g)).toHaveLength(LINES.length);
  }

  it('renders every fixture identically to the browser build in every mode (parity, ADR-0006)', () => {
    const highlighter = createBundledHighlighter();
    for (const entry of manifest) {
      if (entry.render === false || entry.utf8 === false) continue;
      const { text } = decodeFixture(readFixtureBytes(entry.file));
      for (const mode of ['full', 'static', 'sanitized'] as const) {
        const expected = render(text, { mode, highlighter, vendorBaseURL: 'cid:vendor/' });
        const actual = api.render(text, {
          mode,
          vendorBaseURL: 'cid:vendor/',
          highlightMs: 0,
        });
        expect(actual.html, `${entry.file} [${mode}]`).toBe(expected.html);
        expect(actual.meta, `${entry.file} [${mode}] meta`).toEqual(expected.meta);
      }
    }
  }, 120_000);
});
