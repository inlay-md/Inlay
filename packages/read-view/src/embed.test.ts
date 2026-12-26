// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFixture, readFixtureBytes } from '@inlay-md/fixtures';
import { describe, expect, it } from 'vitest';
import { embedding, embedSource, resolveInside, servedTypes } from '../fixtures-plugin.ts';
import type { EmbeddedSource } from './types.ts';

describe('dev view route', () => {
  // The same file binds MDViewSchemeHandler.
  const golden = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../fixtures/golden/embedding.json'), 'utf8'),
  ) as {
    fields: string[];
    cases: Array<{ name: string; payload: EmbeddedSource; html: string }>;
  };
  it('names the fields as native does', () => {
    // Every field but the two that only this server sends; the compiler asks for a new one here.
    const fields: Record<Exclude<keyof EmbeddedSource, 'theme' | 'dev'>, true> = {
      allowNetwork: true,
      baseURL: true,
      bom: true,
      docId: true,
      path: true,
      quarantined: true,
      runtimeBaseURL: true,
      text: true,
    };
    expect(Object.keys(fields)).toEqual(golden.fields);
  });
  it('gives a page no type that native would refuse', () => {
    const { types } = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../../fixtures/golden/served.json'), 'utf8'),
    ) as { types: Record<string, string> };
    expect(Object.keys(servedTypes()).length).toBeGreaterThan(10);
    expect(types).toMatchObject(servedTypes());
  });
  for (const { name, payload, html } of golden.cases)
    it(`embeds a document as the golden file says: ${name}`, () => {
      expect(embedding(payload)).toBe(html);
      const page = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
      expect(JSON.parse(page.getElementById('inlay-source')?.textContent ?? '')).toEqual(payload);
    });

  it('embeds the payload like the native handler, escaping every < and ignoring $-patterns', () => {
    const template =
      '<!doctype html><html><head><script type="module" src="/x.js"></script></head><body></body></html>';
    const text = "Math $$x$$ and `$x$` then </script><script>alert(1)</script> and $& $' $`";
    const html = embedSource(template, {
      docId: 'd',
      text,
      baseURL: 'http://h/__fixtures/view/',
      runtimeBaseURL: 'http://app.h/__inlay/',
    });
    const open = '<script type="application/json" id="inlay-source">';
    const start = html.indexOf(open);
    expect(start).toBeGreaterThan(0);
    expect(html.indexOf('<body>')).toBeLessThan(start);
    const json = html.slice(start + open.length, html.indexOf('</script>', start));
    expect(json).not.toContain('<');
    expect((JSON.parse(json) as { text: string }).text).toBe(text);
    expect(html.match(/<script type="module"/g)).toHaveLength(1);
  });

  // C3: inside a script element, `<!--` followed by `<script` puts the tokenizer into the
  // double-escaped state, where the element's own `</script>` no longer closes it. A real
  // HTML parser (jsdom's parse5) must still see the payload, the root and the runtime script.
  it('a comment opener followed by a script tag does not swallow the page (C3)', () => {
    const { text } = decodeFixture(readFixtureBytes('comment-opener-before-script.md'));
    expect(text).toContain('<!--');
    expect(text.indexOf('<script')).toBeGreaterThan(text.indexOf('<!--'));
    expect(text).not.toContain('-->');
    const template =
      '<!doctype html><html><head></head><body><div id="inlay-root"></div><script type="module" src="/__inlay/assets/runtime.js"></script></body></html>';
    const html = embedSource(template, {
      docId: 'd',
      text,
      baseURL: 'http://h/__fixtures/view/',
      runtimeBaseURL: 'http://app.h/__inlay/',
    });
    const page = new DOMParser().parseFromString(html, 'text/html');
    const source = page.getElementById('inlay-source');
    expect((JSON.parse(source?.textContent ?? '') as { text: string }).text).toBe(text);
    expect(page.getElementById('inlay-root')).not.toBeNull();
    expect(page.querySelectorAll('script[type="module"]')).toHaveLength(1);
    // No `<` is left in the embedded JSON, so no tokenizer state can be entered from it.
    expect(source?.textContent).not.toContain('<');
  });

  it('keeps document asset paths inside the folder', () => {
    const root = '/tmp/docs';
    expect(resolveInside(root, 'assets/a.svg')).toBe('/tmp/docs/assets/a.svg');
    expect(resolveInside(root, 'a%20b.png')).toBe('/tmp/docs/a b.png');
    expect(resolveInside(root, '../package.json')).toBeNull();
    expect(resolveInside(root, '..%2F..%2Fetc%2Fpasswd')).toBeNull();
    expect(resolveInside(root, '%2e%2e/x')).toBeNull();
    expect(resolveInside(root, 'a%00b')).toBeNull();
    expect(resolveInside(root, '%zz')).toBeNull();
  });
});
