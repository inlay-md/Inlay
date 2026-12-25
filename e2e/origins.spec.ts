// SPDX-License-Identifier: Apache-2.0
// The app's own files and a document's files have different origins (MH-15, ADR-0046). The preview
// servers play the native handler; OriginTests.swift asks the real one the same questions.
import { expect, type Page, test } from '@playwright/test';
import { editorPort } from '../playwright.config.ts';

const view = (file: string, query = '') => `/__fixtures/view/${encodeURIComponent(file)}${query}`;

async function openRead(page: Page, query = '', file = 'gfm-basics.md'): Promise<void> {
  await page.goto(view(file, query));
  await page.waitForFunction(() => typeof window.inlayReadView?.stats?.renderMs === 'number');
}

/** Puts a script into the page and says whether it loaded. */
const loadScript = (page: Page, src: string) =>
  page.evaluate(
    (url) =>
      new Promise<string>((resolve) => {
        const el = document.createElement('script');
        el.onload = () => resolve('loaded');
        el.onerror = () => resolve('refused');
        el.src = url;
        document.body.append(el);
      }),
    src,
  );

test.describe('the Read view', () => {
  test('takes its runtime from the app, not from the origin of the document', async ({
    page,
    request,
  }) => {
    await openRead(page);
    const runtime = await page.evaluate(
      () =>
        performance
          .getEntriesByType('resource')
          .map((e) => e.name)
          .find((n) => /\/assets\/index-[^/]*\.js$/.test(n)) ?? '',
    );
    expect(runtime).not.toBe('');
    const own = await page.evaluate(() => location.origin);
    expect(new URL(runtime).origin).not.toBe(own);
    const path = new URL(runtime).pathname;
    expect((await request.get(own + path)).status()).toBe(404);
    const imported = await page.evaluate(
      (url) =>
        import(url).then(
          () => 'imported',
          () => 'refused',
        ),
      own + path,
    );
    expect(imported).toBe('refused');
    // And the other way round: the app's origin holds nothing of the document.
    const app = new URL(runtime).origin;
    expect((await request.get(`${app}${view('assets/sample.svg')}`)).status()).toBe(404);
  });

  test('loads the KaTeX fonts from the app', async ({ page }) => {
    await page.goto(view('math.md'));
    await page.waitForFunction(() =>
      [...document.fonts].some((f) => f.family.includes('KaTeX') && f.status === 'loaded'),
    );
  });

  for (const [query, expected] of [
    ['', 'loaded'],
    ['?quarantined=1', 'refused'],
  ] as const) {
    test(`a script beside the document is ${expected}${query ? ' while it is not trusted' : ''}`, async ({
      page,
    }) => {
      await page.route('**/view/beside.js', (route) =>
        route.fulfill({ contentType: 'text/javascript', body: 'window.fromTheFolder = true' }),
      );
      // A document with a script of its own: without one nothing runs, trusted or not (MH-11).
      await openRead(page, query, 'widget-interactive.md');
      const src = await page.evaluate(() => new URL('beside.js', location.href).href);
      expect(await loadScript(page, src)).toBe(expected);
    });
  }
});

test.describe('the editor', () => {
  test('loads the KaTeX fonts under its own policy', async ({ page }) => {
    await page.goto(`http://localhost:${editorPort}/__inlay/editor/?fixture=math.md&mode=wysiwyg`);
    await page.waitForFunction(() =>
      [...document.fonts].some((f) => f.family.includes('KaTeX') && f.status === 'loaded'),
    );
  });

  test('runs no script from the folder of the document, and shows its images', async ({ page }) => {
    await page.route('**/beside.js', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: 'window.fromTheFolder = true' }),
    );
    await page.goto(`http://localhost:${editorPort}/__inlay/editor/?fixture=local-images.md`);
    await page.waitForFunction(() => 'inlayEditor' in window);
    const base = await page.evaluate(async () => {
      const { inlayMockHost } = window as unknown as {
        inlayMockHost: { openDocument(): Promise<{ baseURL: string }> };
      };
      return (await inlayMockHost.openDocument()).baseURL;
    });
    const width = await page.evaluate(
      (src) =>
        new Promise<number>((resolve) => {
          const img = new Image();
          img.onload = () => resolve(img.naturalWidth);
          img.onerror = () => resolve(0);
          img.src = src;
        }),
      new URL('assets/sample.svg', base).href,
    );
    expect(width).toBe(120);
    expect(await loadScript(page, new URL('beside.js', base).href)).toBe('refused');
    expect(new URL(base).origin).not.toBe(await page.evaluate(() => location.origin));
  });
});
