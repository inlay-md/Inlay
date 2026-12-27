// SPDX-License-Identifier: Apache-2.0
/**
 * Where the keyboard goes and what the user sees of it (MH-39): Tab and Shift+Tab never carry
 * the focus out of the editor unasked, so no typed text is dropped, and after a mode switch the
 * caret is on the screen.
 */
import { expect, type Page, test } from '@playwright/test';
import { editorPort } from '../playwright.config.ts';

const origin = `http://localhost:${editorPort}`;
const TEXT =
  '# Head\n\nPara\n\n- one\n- two\n  - deep\n\n> quote\n\n| a | b |\n|---|---|\n| c | d |\n\n```js\ncode\n```\n\n<div>island</div>\n\n$$\nx\n$$\n\nLast\n';

type Mode = 'source' | 'wysiwyg';
interface Probe {
  mode: Mode;
  setMode(mode: Mode): void;
  getContent(): string;
  getPosition(): { cursorLine: number };
  setCursorSourceLine(line: number): void;
  focus(): void;
  stats: { openMs: number; wysiwyg: { pending: number } | null };
  view: {
    state: { selection: { main: { head: number } } };
    coordsAtPos(pos: number): { top: number; bottom: number } | null;
    scrollDOM: HTMLElement;
  };
  wysiwygView: {
    dom: HTMLElement;
    state: { selection: { head: number } };
    coordsAtPos(pos: number): { top: number; bottom: number };
  };
}
const call = <T, A>(page: Page, f: (editor: Probe, arg: A) => T, arg?: A) =>
  page.evaluate(
    `(${f.toString()})(window.inlayEditor, ${JSON.stringify(arg) ?? 'undefined'})`,
  ) as Promise<T>;

async function open(page: Page, query: string, mode: Mode): Promise<void> {
  await page.goto(`${origin}/__inlay/editor/?${query}&mode=${mode}`);
  // Functions, not strings: the page has the app's policy, which refuses eval.
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { inlayEditor?: Probe }).inlayEditor?.stats?.openMs === 'number',
  );
  if (mode === 'wysiwyg')
    await page.waitForFunction(
      () => (window as unknown as { inlayEditor: Probe }).inlayEditor.stats.wysiwyg?.pending === 0,
    );
}
const switchTo = async (page: Page, mode: Mode) => {
  await call(page, (e, m) => e.setMode(m ?? 'source'), mode);
  await expect.poll(() => call(page, (e) => e.mode)).toBe(mode);
};
const putCaret = (e: Probe, line?: number) => {
  e.focus();
  e.setCursorSourceLine(line ?? 1);
};
const focusInEditor = (page: Page) =>
  page.evaluate(() => document.activeElement?.closest('#inlay-editor') != null);

test.describe('Tab and Shift+Tab stay in the editor', () => {
  const PLACES = {
    'a heading': 'h1',
    'a paragraph': 'p:has-text("Para")',
    'a list item with nothing above it': 'li:has-text("one") p',
    'a nested list item': 'li li p',
    'a quote': 'blockquote p',
    'the first table cell': 'th',
    'the last table cell': 'td >> nth=-1',
    'a code block': '.cm-content',
    'the source of an island': '.inlay-island-body',
    'the source of a math block': '.inlay-math-block',
  };
  for (const key of ['Tab', 'Shift+Tab']) {
    test(`WYSIWYG: ${key}, then typed text is in the document`, async ({ page }) => {
      for (const [place, selector] of Object.entries(PLACES)) {
        await open(page, `text=${encodeURIComponent(TEXT)}`, 'wysiwyg');
        await page.locator(`.ProseMirror ${selector}`).first().click();
        await expect.poll(() => focusInEditor(page)).toBe(true);
        // More than once: a list item runs out of levels to leave.
        for (let i = 1; i <= 3; i++) {
          await page.keyboard.press(key);
          expect.soft(await focusInEditor(page), `${i} × ${key} in ${place}`).toBe(true);
        }
        await page.keyboard.type('zq');
        expect.soft(await call(page, (e) => e.getContent()), `${key} in ${place}`).toContain('zq');
      }
    });

    test(`Source: ${key}, then typed text is in the document`, async ({ page }) => {
      for (const line of [1, 3, 7]) {
        await open(page, `text=${encodeURIComponent(TEXT)}`, 'source');
        await call(page, putCaret, line);
        for (let i = 0; i < 3; i++) await page.keyboard.press(key);
        expect(await focusInEditor(page), `${key} on line ${line}`).toBe(true);
        await page.keyboard.type('zq');
        expect(await call(page, (e) => e.getContent())).toContain('zq');
      }
    });

    for (const mode of ['source', 'wysiwyg'] as const) {
      test(`${mode}: Escape, then ${key} leaves, for those who use the keyboard`, async ({
        page,
      }) => {
        await open(page, `text=${encodeURIComponent('First\n\nLast\n')}`, mode);
        await call(page, (e) => e.focus());
        await page.keyboard.press('Escape');
        await page.keyboard.press(key);
        expect(await focusInEditor(page)).toBe(false);
        expect(await call(page, (e) => e.getContent())).toBe('First\n\nLast\n');
      });
    }
  }
});

test.describe('an Escape that did something else does not let Tab leave', () => {
  test('it closed the block menu', async ({ page }) => {
    await open(page, `text=${encodeURIComponent('First\n\nLast\n')}`, 'wysiwyg');
    await page.locator('.ProseMirror p:has-text("Last")').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    const menu = page.locator('.milkdown-slash-menu');
    await expect(menu).toHaveAttribute('data-show', 'true');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveAttribute('data-show', 'false');
    await page.keyboard.press('Tab');
    expect(await focusInEditor(page)).toBe(true);
    await page.keyboard.type('zq');
    expect(await call(page, (e) => e.getContent())).toMatch(/\/\s*zq/);
  });

  test('it cancelled a composition', async ({ page }) => {
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      await open(page, `text=${encodeURIComponent('- one\n- two\n')}`, 'wysiwyg');
      await page.locator('.ProseMirror li:has-text("two") p').click();
      await page.evaluate((keys) => {
        const event = { key: 'Escape', bubbles: true, cancelable: true, ...keys };
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', event));
      }, init);
      await page.keyboard.press('Tab');
      expect(await focusInEditor(page)).toBe(true);
      expect(await call(page, (e) => e.getContent())).toBe('- one\n  - two\n');
    }
  });

  test('it closed the source of an island; the next one does', async ({ page }) => {
    await open(page, `text=${encodeURIComponent('First\n\n<div>x</div>\n\nLast\n')}`, 'wysiwyg');
    const onCard = () => page.evaluate(() => document.activeElement?.className ?? '');
    await page.locator('.ProseMirror .inlay-island-body').click();
    await expect.poll(onCard).toContain('cm-content');
    await page.keyboard.press('Escape');
    await expect.poll(onCard).toContain('ProseMirror');
    await page.keyboard.press('Tab');
    expect(await onCard()).toContain('ProseMirror');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    expect(await onCard()).not.toContain('ProseMirror');
  });
});

test.describe('the caret is in view after a mode switch', () => {
  /** How far the caret is outside the visible part of the editor, in pixels. */
  const outside = (page: Page) =>
    call(page, (e) => {
      const wysiwyg = e.mode === 'wysiwyg';
      const caret = wysiwyg
        ? e.wysiwygView.coordsAtPos(e.wysiwygView.state.selection.head)
        : e.view.coordsAtPos(e.view.state.selection.main.head);
      const pane = wysiwyg ? e.wysiwygView.dom.closest('.inlay-wysiwyg') : e.view.scrollDOM;
      if (!caret || !pane) return Number.POSITIVE_INFINITY;
      const box = pane.getBoundingClientRect();
      return Math.round(Math.max(0, box.top - caret.top, caret.bottom - box.bottom));
    });

  test('10k lines: there and back, near the top, in the middle and at the end', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await open(page, 'fixture=perf-10k-lines.md', 'wysiwyg');
    for (const line of [40, 3000, 5000, 9990]) {
      await call(page, putCaret, line);
      const cursor = await call(page, (e) => e.getPosition().cursorLine);
      for (const mode of ['source', 'wysiwyg'] as const) {
        await switchTo(page, mode);
        // Blocks near the viewport mount a moment later and change the layout.
        await page.waitForTimeout(400);
        expect.soft(await outside(page), `line ${line} in ${mode}`).toBe(0);
        // A blank line has no caret of its own in WYSIWYG: the neighbour does.
        const now = await call(page, (e) => e.getPosition().cursorLine);
        expect(Math.abs(now - cursor)).toBeLessThanOrEqual(1);
      }
    }
  });

  test('deep inside a long code block', async ({ page }) => {
    const code = Array.from({ length: 200 }, (_, i) => `const line${i} = ${i};`).join('\n');
    await open(
      page,
      `text=${encodeURIComponent(`Top\n\n\`\`\`js\n${code}\n\`\`\`\n\nEnd\n`)}`,
      'source',
    );
    await call(page, putCaret, 150);
    await switchTo(page, 'wysiwyg');
    await page.waitForTimeout(400);
    // Line 150 of the source is line 147 of the code.
    await expect(
      page.locator('.inlay-wysiwyg .cm-line', { hasText: 'const line146 =' }),
    ).toBeInViewport();
  });

  test('the user can scroll away at once', async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, 'fixture=perf-10k-lines.md', 'source');
    await call(page, putCaret, 3000);
    // The first switch builds the whole document, which takes four seconds and more in WebKit on
    // the hosted Linux machines. How long it may take is not the subject here. What comes next has
    // to come at once, while blocks are still being put in place.
    await call(page, (e) => e.setMode('wysiwyg'));
    await page.waitForFunction(
      () => (window as unknown as { inlayEditor: Probe }).inlayEditor.mode === 'wysiwyg',
      undefined,
      { timeout: 30_000 },
    );
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -3000);
    await page.waitForTimeout(600);
    expect(await outside(page)).toBeGreaterThan(1000);
  });
});
