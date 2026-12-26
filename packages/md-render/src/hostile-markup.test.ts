// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * What the two sanitizing modes make of `hostile-markup.md` (S11, ADR-0053). `sanitized` is shown in
 * the editor page, which holds the native bridge; `static` in Quick Look and in the Read view of a
 * file nobody has trusted. The browser tests are in `e2e/hostile-markup.spec.ts`.
 */
import { decodeFixture, manifest, readFixtureBytes } from '@inlay-md/fixtures';
import { describe, expect, it } from 'vitest';
import { type RenderMode, render } from './index.ts';

type Sanitizing = 'sanitized' | 'static';
const MODES: Sanitizing[] = ['sanitized', 'static'];

/** The output as a browser reads it: another parse, so that nothing comes alive in a second one. */
function shown(markdown: string, mode: RenderMode): HTMLElement {
  // Not a document of its own: the corpus has an image that would take the place of its `body`.
  const template = document.createElement('template');
  template.innerHTML = render(markdown, { mode }).html;
  const body = document.createElement('div');
  body.append(template.content);
  return body;
}
const corpus = decodeFixture(readFixtureBytes('hostile-markup.md')).text;
const all = (root: ParentNode, selector = '*') => [...root.querySelectorAll(selector)];
const values = (root: ParentNode, ...names: string[]) =>
  all(root).flatMap((el) =>
    names.flatMap((name) => {
      const value = el.getAttribute(name);
      return value === null ? [] : [value];
    }),
  );
const preview = (html: string) => shown(`${html}\n`, 'sanitized');

describe.each(MODES)('hostile markup, %s', (mode) => {
  const body = shown(corpus, mode);

  it('nothing in it runs', () => {
    expect(all(body, 'script, noscript, template, iframe, object, embed')).toEqual([]);
    expect(all(body, 'link, meta, base, form, dialog, foreignObject')).toEqual([]);
    const attributes = all(body).flatMap((el) => el.getAttributeNames());
    expect(attributes.filter((name) => /^on/i.test(name))).toEqual([]);
    const addresses = values(body, 'href', 'xlink:href', 'src', 'srcset', 'poster');
    // As the browser reads an address: without the spaces and controls inside the scheme.
    const schemes = addresses.map((one) => [...one.toLowerCase()].filter((c) => c > ' ').join(''));
    expect(schemes.filter((one) => /^(?:javascript|vbscript|data:text)/.test(one))).toEqual([]);
  });

  it.fails('nothing in it moves or changes an attribute later (SMIL)', () => {
    expect(all(body, 'animate, animateTransform, animateMotion, set, mpath')).toEqual([]);
    expect(values(body, 'attributename', 'attributeName', 'to', 'from')).toEqual([]);
    expect(body.textContent).toContain('animated link');
  });

  it.fails('`use` refers to the same document only', () => {
    const used = all(body, 'use').flatMap((el) => [
      ...values({ querySelectorAll: () => [el] } as unknown as ParentNode, 'href', 'xlink:href'),
    ]);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((one) => !one.startsWith('#'))).toEqual([]);
  });

  it.fails('`image` in an SVG is a picture in the document folder or in the document', () => {
    const pictures = all(body, 'image').flatMap((el) =>
      ['href', 'xlink:href'].flatMap((name) => el.getAttribute(name) ?? []),
    );
    expect(pictures).toEqual(['assets/pixel.png']);
  });

  it.fails('an SVG paints with what is in the same document only', () => {
    const paints = values(body, 'fill', 'stroke', 'filter', 'mask', 'clip-path', 'marker-end');
    expect(paints.filter((one) => /url\(/i.test(one)).length).toBeGreaterThan(0);
    expect(paints.filter((one) => /url\((?!#[\w-]+\))/i.test(one))).toEqual([]);
  });

  it.fails('it takes no keyboard shortcut', () => {
    expect(all(body, '[accesskey]')).toEqual([]);
  });

  it('ordinary markup is kept', () => {
    expect(all(body, 'linearGradient stop')).toHaveLength(2);
    expect(all(body, 'symbol circle')).toHaveLength(1);
    expect(body.innerHTML).toContain('color: rebeccapurple; background: linear-gradient(90deg');
    expect(all(body, 'button').length).toBeGreaterThan(0);
  });

  it('every reference in the ordinary part finds what it named', () => {
    const svg = body.querySelector('svg[role="img"]');
    const ids = new Set(all(body, '[id]').map((el) => el.id));
    const referred = [
      ...values(body, 'for', 'aria-labelledby').flatMap((one) => one.split(' ')),
      ...(svg ? values(svg, 'href', 'xlink:href', 'fill', 'style') : []).flatMap((one) =>
        [...one.matchAll(/^#([\w-]+)$|url\(['"]?#([\w-]+)['"]?\)/g)].map((m) => m[1] ?? m[2] ?? ''),
      ),
    ].filter((one) => !one.endsWith('other'));
    expect(referred.length).toBeGreaterThanOrEqual(7);
    expect(referred.filter((one) => !ids.has(one))).toEqual([]);
  });

  it('a footnote and its place find each other', () => {
    const [there] = all(body, 'a[data-footnote-ref]');
    const [back] = all(body, 'a[data-footnote-backref]');
    expect(body.querySelector(there?.getAttribute('href') ?? '-')?.localName).toBe('li');
    expect(body.querySelector(back?.getAttribute('href') ?? '-')).toBe(there);
  });
});

describe('hostile markup in the editor page', () => {
  const body = shown(corpus, 'sanitized');

  it.fails('no name in it is one the page can know', () => {
    const names = values(body, 'id', 'name');
    expect(names.length).toBeGreaterThan(10);
    // Footnotes are made by the renderer, and with their dash they are nobody's variable.
    const own = /^(?:user-content-|fn(?:ref)?-\d|footnote-label$)/;
    expect(names.filter((one) => !own.test(one))).toEqual([]);
  });

  it('it has no style sheet', () => {
    expect(all(body, 'style')).toEqual([]);
    expect(body.textContent).not.toContain('display: none');
  });

  it.fails('no style in it leaves the flow of the page or loads anything', () => {
    const styles = values(body, 'style');
    expect(styles.length).toBeGreaterThan(5);
    for (const style of styles) {
      expect(style).not.toMatch(/fixed|sticky|\\|\/\*|image-set|example\.com|--p/i);
      expect(style).not.toMatch(/url\((?!['"]?(?:#|data:image\/))/i);
    }
  });

  it.fails.each([
    ['fixed', 'position:fixed;color:red', 'color:red'],
    ['in capitals', 'POSITION: FIXED; color: red', 'color: red'],
    ['important', 'position:fixed!important', null],
    ['through a variable', '--p:fixed;position:var(--p);color:red', '--p:fixed; color:red'],
    ['with an escape', 'posit\\69on:fixed;color:red', 'color:red'],
    ['with a comment', 'position:/**/fixed;color:red', 'color:red'],
    ['a string that ends at the line', "x:'a\n;position:fixed;y:'b;color:red", null],
    ['brackets that do not close', 'width:calc(1px;color:red', null],
    ['brackets that close another', 'grid-area:[(];position:fixed;x:)', null],
    ['a remote address', 'background:url(https://example.com/a.png);color:red', 'color:red'],
    ['an address without a scheme', 'background:url(//example.com/a.png)', null],
    ['an address in another function', "background:image-set('a.png' 1x)", null],
    ['a property nobody needs here', 'view-transition-name:x;all:unset;color:red', 'color:red'],
    ['an animation', 'animation:spin 1s infinite;color:red', 'color:red'],
  ])('a style in a preview, %s', (_name, style, kept) => {
    const [el] = all(preview(`<div style="${style}">x</div>`), 'div[style], div');
    expect(el?.getAttribute('style') ?? null).toBe(kept);
  });

  it.each([
    'color: red',
    'color:red;;padding: 1px 2px ;',
    'position: relative; top: 2px; z-index: 3',
    'position:absolute',
    'background: #fff url(data:image/png;base64,iVBORw0KGgo=) no-repeat',
    'font-family: \'SF Pro\', "Helvetica Neue", sans-serif',
    'width: calc(100% - 2 * var(--gap, 4px)); --gap: 3px',
    'fill: url(#g); stroke-width: 2',
    'display:flex;gap:1em;justify-content:space-between',
    'transform: rotate(45deg) translate(1px, 2px)',
  ])('is kept as it was written: %s', (style) => {
    const quoted = style.replaceAll('"', '&quot;');
    const html = preview(`<svg id="g"></svg>\n<div style="${quoted}">x</div>`);
    const kept = html.querySelector('div[style]')?.getAttribute('style');
    expect(kept?.replace('user-content-', '')).toBe(style);
  });

  it('the other fixtures lose no style', () => {
    for (const { file, utf8, render: rendered } of manifest) {
      if (utf8 === false || rendered === false || file === 'hostile-markup.md') continue;
      const { text } = decodeFixture(readFixtureBytes(file));
      const written = shown(text, 'full');
      expect(values(shown(text, 'sanitized'), 'style'), file).toEqual(values(written, 'style'));
    }
  });
});
