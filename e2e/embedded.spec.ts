// SPDX-License-Identifier: Apache-2.0
/**
 * Documents with large drawings and whole web pages in them (ADR-0075), as a person opens them.
 * `test.fail` marks what is known to be wrong; each has a line that says what one sees.
 */
import { expect, type Page, test } from '@playwright/test';
import { decodeFixture, readFixtureBytes } from '../fixtures/src/index.ts';
import { editorPage } from '../playwright.config.ts';

const FILES = [
  'embedded-diagram.md',
  'embedded-diagrams.md',
  'embedded-page-tabs.md',
  'embedded-pages-charts.md',
  'embedded-pages-tabs-twice.md',
];
const source = (file: string) => decodeFixture(readFixtureBytes(file)).text;
const EMBEDDED = /^(?:<svg|<!doctype html>)[\s\S]*?(?=\n\n)/gm;
const ICONS = /^https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap-icons@/;

/** Every request that leaves the machine; the icon font is answered, the rest is not. */
async function outside(page: Page): Promise<string[]> {
  const hits: string[] = [];
  await page.route(/^https:/, (route) => {
    const url = route.request().url();
    hits.push(url);
    return ICONS.test(url)
      ? route.fulfill({ contentType: 'text/css', body: '.bi { color: red; }' })
      : route.abort();
  });
  return hits;
}

async function read(page: Page, file: string, query = ''): Promise<void> {
  await page.goto(`/__fixtures/view/${file}${query}`);
  await page.waitForFunction(() => typeof window.inlayReadView?.stats?.renderMs === 'number');
}

/** Whether something is painted on a canvas. */
const painted = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => {
    const canvas = el as HTMLCanvasElement;
    if (!canvas.width || !canvas.height) return false;
    const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
    return data?.some((value, i) => i % 4 === 3 && value !== 0) ?? false;
  });

test.describe('In the Read view', () => {
  for (const file of FILES)
    test(`all of it is there, from the first heading to the last line: ${file}`, async ({
      page,
    }) => {
      await outside(page);
      await read(page, file);
      const text = source(file);
      const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
      const headings = [...text.matchAll(/^## (.*)$/gm)].map((m) => m[1] ?? '');
      await expect(page.locator('#inlay-root h1')).toHaveText([/^# (.*)$/m.exec(text)?.[1] ?? '']);
      await expect(page.locator('#inlay-root h2')).toHaveText(headings);
      await expect(page.locator('#inlay-root li').last()).toHaveText(
        text.trimEnd().split('\n').at(-1)?.slice('- '.length) ?? '',
      );
      await expect(page.locator('#inlay-root svg[role=img]')).toHaveCount(
        count(/<svg [^>]*role="img"/g),
      );
      await expect(page.locator('#inlay-root canvas')).toHaveCount(count(/<canvas /g));
      await expect(page.locator('#inlay-root table')).toHaveCount(
        count(/<table>/g) + count(/^\|---/gm),
      );
    });

  test('eight drawings are there, with the words they were written with', async ({ page }) => {
    await read(page, 'embedded-diagrams.md');
    const drawings = page.locator('#inlay-root svg[role=img]');
    await expect(drawings).toHaveCount(8);
    const shown = await drawings.evaluateAll((all) =>
      all.map((svg) => ({
        height: svg.getBoundingClientRect().height,
        words: [...svg.querySelectorAll('text')].map((t) => t.textContent),
      })),
    );
    const written = (source('embedded-diagrams.md').match(EMBEDDED) ?? []).map((svg) =>
      [...svg.matchAll(/<text [^>]*>([^<]*)</g)].map((m) => m[1]?.replace('&amp;', '&')),
    );
    expect(shown.map((s) => s.words)).toEqual(written);
    for (const { height } of shown) expect(height).toBeGreaterThan(100);
  });

  test('tabs of a page switch, and its charts come with their tab', async ({ page }) => {
    const hits = await outside(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await read(page, 'embedded-page-tabs.md');
    await expect(page.locator('#plan-costs')).toBeVisible();
    await expect(page.locator('#plan-staff')).toBeHidden();
    await page.locator('button.tab', { hasText: 'staff' }).click();
    await expect(page.locator('#plan-staff')).toBeVisible();
    await expect(page.locator('#plan-costs')).toBeHidden();
    await expect(page.locator('button.tab.active')).toHaveText('staff');
    await page.locator('button.tab', { hasText: 'charts' }).click();
    for (const chart of ['#plan-week', '#plan-month'])
      await expect.poll(() => painted(page, chart)).toBe(true);
    const ink = await page.evaluate(() => {
      const { Chart } = window as unknown as {
        Chart: {
          getChart(id: string): { options: { scales: { x: { ticks: { color: string } } } } };
        };
      };
      return Chart.getChart('plan-week').options.scales.x.ticks.color;
    });
    expect(ink, 'its colour for a dark window').toBe('#e8dcc6');
    // Chart.js is the bundled copy. The icon font comes from a CDN on the list and then applies.
    await expect(page.locator('script[data-inlay-vendor]')).toHaveCount(1);
    await expect(page.locator('link#icons').first()).toHaveAttribute('media', 'all');
    expect(hits.filter((url) => !ICONS.test(url))).toEqual([]);
  });

  test('four pages in one document draw their four charts', async ({ page }) => {
    const hits = await outside(page);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await read(page, 'embedded-pages-charts.md');
    for (const name of ['north', 'east', 'south', 'west'])
      await expect.poll(() => painted(page, `#${name}-chart`)).toBe(true);
    expect(errors).toEqual([]);
    expect(hits.filter((url) => !ICONS.test(url))).toEqual([]);
  });

  test('a page that is not trusted is shown, and does nothing', async ({ page }) => {
    await outside(page);
    await read(page, 'embedded-page-tabs.md', '?quarantined=1');
    await expect(page.locator('#plan-costs td').first()).toBeVisible();
    await page.locator('button.tab', { hasText: 'staff' }).click();
    await expect(page.locator('#plan-staff')).toBeHidden();
    expect(await page.evaluate(() => 'Chart' in window || 'openPanel' in window)).toBe(false);
  });

  test('a drawing whose title begins a line is drawn', async ({ page }) => {
    await read(page, 'embedded-diagram.md');
    await expect(page.locator('#inlay-root svg[role=img] rect[rx="8"]')).toHaveCount(20);
    await expect(page.locator('#inlay-root svg[role=img] text').first()).toBeVisible();
  });

  // One sees: the whole document in the colours, the font and the capitals of the page in it.
  test.fail('a page leaves the look of the text around it alone', async ({ page }) => {
    await outside(page);
    const look = () =>
      page.evaluate(() => {
        const of = (selector: string) => {
          const { color, fontFamily, fontSize, lineHeight, textTransform, backgroundColor } =
            getComputedStyle(document.querySelector(selector) as Element);
          return { color, fontFamily, fontSize, lineHeight, textTransform, backgroundColor };
        };
        return [of('body'), of('#inlay-root h2'), of('#inlay-root > p')];
      });
    await read(page, 'embedded-diagram.md');
    const plain = await look();
    await read(page, 'embedded-page-tabs.md');
    expect(await look()).toEqual(plain);
  });

  test.describe('of two pages with the same names in their scripts', () => {
    test.beforeEach(async ({ page }) => {
      await outside(page);
      await read(page, 'embedded-pages-tabs-twice.md');
      await expect(page.locator('#spring-costs')).toBeVisible();
    });
    const openSecond = (page: Page) =>
      page.locator('button.tab', { hasText: 'charts' }).nth(1).click();

    // The two tests below rely on it.
    test('a tab of the second opens its panel', async ({ page }) => {
      await openSecond(page);
      await expect(page.locator('#autumn-charts')).toBeVisible();
    });

    // One sees: an empty space. The second script does not run at all, because it declares a name
    // that the first one has declared.
    test.fail('the second draws its charts', async ({ page }) => {
      await openSecond(page);
      await expect.poll(() => painted(page, '#autumn-week')).toBe(true);
    });

    // One sees: the open panel of the first page closes. A page's script looks for its panels in
    // the whole document.
    test.fail('a tab of the second leaves the panels of the first alone', async ({ page }) => {
      await openSecond(page);
      await expect(page.locator('#spring-costs')).toBeVisible();
    });
  });
});

const content = (page: Page) => page.evaluate(() => window.inlayEditor?.getContent());

async function edit(page: Page, file: string, mode: 'source' | 'wysiwyg'): Promise<void> {
  await page.goto(`${editorPage}?fixture=${file}&mode=${mode}`);
  await page.waitForFunction(
    (m) =>
      window.inlayEditor?.mode === m &&
      (m === 'source' || window.inlayEditor.stats.wysiwyg?.pending === 0),
    mode,
  );
}

/** The caret to the end of a line of the source, in either mode. */
async function toEndOf(page: Page, line: string, selector: string): Promise<void> {
  if (await page.evaluate(() => window.inlayEditor?.mode === 'source')) {
    const at = (await content(page))?.split('\n').indexOf(line) ?? -1;
    await page.evaluate((n) => {
      window.inlayEditor?.setCursorSourceLine(n);
      window.inlayEditor?.focus();
    }, at + 1);
    await page.keyboard.press('End');
    return;
  }
  const text = line.replace(/^(?:#+|-) /, '');
  await page
    .locator(`.ProseMirror ${selector}`)
    .filter({ hasText: text })
    .first()
    .evaluate((el) => {
      const view = window.inlayEditor?.wysiwygView as unknown as {
        posAtDOM(node: Node, offset: number): number;
        state: {
          doc: { resolve(pos: number): unknown };
          selection: { constructor: { near(pos: unknown): unknown } };
          tr: { setSelection(selection: unknown): { scrollIntoView(): unknown } };
        };
        dispatch(tr: unknown): void;
        focus(): void;
      };
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let last: Node = el;
      while (walker.nextNode()) last = walker.currentNode;
      const { state } = view;
      const at = state.doc.resolve(view.posAtDOM(last, last.textContent?.length ?? 0));
      const selection = state.selection.constructor.near(at);
      view.dispatch(state.tr.setSelection(selection).scrollIntoView());
      view.focus();
    });
}

test.describe('In the editor', () => {
  for (const mode of ['source', 'wysiwyg'] as const)
    for (const file of FILES)
      test(`text right before and after a block takes an edit, and nothing else changes: ${file}, ${mode}`, async ({
        page,
      }) => {
        test.setTimeout(60_000);
        const before = source(file);
        const [block = ''] = before.match(EMBEDDED) ?? [];
        const start = before.indexOf(block);
        const lineBefore = before.slice(0, start).trimEnd().split('\n').at(-1) ?? '';
        const [lineAfter = ''] = before
          .slice(start + block.length)
          .trimStart()
          .split('\n');
        await edit(page, file, mode);
        expect(await content(page)).toBe(before);
        await toEndOf(page, lineBefore, 'li');
        await page.keyboard.type(' one');
        await toEndOf(page, lineAfter, 'h2');
        const started = Date.now();
        await page.keyboard.type(' two and three');
        const ms = Date.now() - started;
        const after = before
          .replace(`${lineBefore}\n`, () => `${lineBefore} one\n`)
          .replace(`${lineAfter}\n`, () => `${lineAfter} two and three\n`);
        await expect.poll(() => content(page)).toBe(after);
        // 14 keys. Ordinary typing is one key in 100 ms or more.
        expect(ms).toBeLessThan(3_000);
      });

  test('the long first line of a drawing takes an edit in Source', async ({ page }) => {
    const before = source('embedded-diagram.md');
    await edit(page, 'embedded-diagram.md', 'source');
    const line = before.slice(0, before.indexOf('<svg')).split('\n').length;
    await page.evaluate((n) => {
      window.inlayEditor?.setCursorSourceLine(n);
      window.inlayEditor?.focus();
    }, line);
    for (let i = 0; i < '<svg'.length; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.type(' id="big"');
    await expect.poll(() => content(page)).toBe(before.replace('<svg', '<svg id="big"'));
  });

  test('a stylesheet of 100 KB has its colours in Source, at its end as well', async ({ page }) => {
    await edit(page, 'embedded-pages-charts.md', 'source');
    const line = source('embedded-pages-charts.md').split('\n').indexOf('</style>');
    await page.evaluate((n) => window.inlayEditor?.setCursorSourceLine(n), line - 1);
    const rule = page.locator('.cm-line').filter({ hasText: /^\s*[a-z-]+: .*;$/ });
    await expect.poll(() => rule.first().locator('span[class]').count()).toBeGreaterThan(0);
  });

  test('each drawing is one card with its preview', async ({ page }) => {
    await edit(page, 'embedded-diagrams.md', 'wysiwyg');
    await expect(page.locator('.inlay-inline-island')).toHaveCount(0);
    const cards = page.locator('.inlay-island[data-kind=svg]');
    await expect(cards).toHaveCount(8);
    for (let i = 0; i < 8; i++) {
      await cards.nth(i).scrollIntoViewIfNeeded();
      await expect(cards.nth(i).locator('svg[role=img] text').first()).toBeVisible();
    }
  });

  test('so is one whose title begins a line', async ({ page }) => {
    await edit(page, 'embedded-diagram.md', 'wysiwyg');
    await expect(page.locator('.inlay-inline-island')).toHaveCount(0);
    await expect(page.locator('.inlay-island[data-kind=svg]')).toHaveCount(1);
  });

  // One sees: a card with one line, `<!doctype html>`, and one with 3,600 lines of source.
  test.fail('each page is one card', async ({ page }) => {
    await edit(page, 'embedded-pages-charts.md', 'wysiwyg');
    await expect(page.locator('.inlay-island')).toHaveCount(4);
  });
});
