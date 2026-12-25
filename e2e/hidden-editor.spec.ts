// SPDX-License-Identifier: Apache-2.0
/**
 * The editor that is not shown (MH-38). Both editors stay mounted, so that a mode switch is
 * quick; the hidden one must take no space and must not be reachable by keyboard or assistive
 * technology. Text typed into it would never reach the document.
 */
import { expect, type Page, test } from '@playwright/test';
import { editorPort } from '../playwright.config.ts';

const origin = `http://localhost:${editorPort}`;
const TEXT =
  '# Title\n\nFirst paragraph.\n\n- [ ] task\n\n```js\ncode\n```\n\n<div>island</div>\n\nLast.\n';
const SOURCE = '#inlay-editor > .cm-editor';
const WYSIWYG = '#inlay-editor > .inlay-wysiwyg';

type Mode = 'source' | 'wysiwyg';
/** The parts of `window.inlayEditor` these cases use. */
interface Probe {
  mode: Mode;
  setMode(mode: Mode): void;
  getContent(): string;
  focus(): void;
  isDirty(): boolean;
  view: { state: { doc: { toString(): string } } };
  wysiwygView: { state: { doc: { textContent: string } } } | null;
}
const probe = <T>(page: Page, f: (editor: Probe) => T) =>
  page.evaluate(`(${f.toString()})(window.inlayEditor)`) as Promise<T>;

/** Opens the text in `mode` with both editors mounted. */
async function open(page: Page, mode: Mode): Promise<void> {
  await page.goto(`${origin}/__inlay/editor/?text=${encodeURIComponent(TEXT)}&mode=wysiwyg`);
  // A function, not a string: the page has the app's policy, which refuses eval.
  await page.waitForFunction(
    () => (window as unknown as { inlayEditor?: EditorApi }).inlayEditor?.wysiwygView != null,
  );
  await expect.poll(() => probe(page, (e) => e.getContent())).toBe(TEXT);
  // Source has held the document too: switch there, and back when WYSIWYG is wanted.
  await probe(page, (e) => e.setMode('source'));
  await expect.poll(() => probe(page, (e) => e.mode)).toBe('source');
  if (mode === 'wysiwyg') {
    await probe(page, (e) => e.setMode('wysiwyg'));
    await expect.poll(() => probe(page, (e) => e.mode)).toBe('wysiwyg');
  }
  await probe(page, (e) => e.focus());
}

/** Which editor the focused element is in, if any. */
const focusIn = (page: Page) =>
  page.evaluate(
    ([source, wysiwyg]) =>
      document.activeElement?.closest(source ?? '')
        ? 'source'
        : document.activeElement?.closest(wysiwyg ?? '')
          ? 'wysiwyg'
          : null,
    [SOURCE, WYSIWYG],
  );
const hiddenText = (page: Page, shown: Mode) =>
  shown === 'wysiwyg'
    ? probe(page, (e) => e.view.state.doc.toString())
    : probe(page, (e) => e.wysiwygView?.state.doc.textContent ?? '');

for (const [shown, hidden, hiddenRoot, shownRoot] of [
  ['wysiwyg', 'source', SOURCE, WYSIWYG],
  ['source', 'wysiwyg', WYSIWYG, SOURCE],
] as const) {
  test.describe(`${hidden} while ${shown} is shown`, () => {
    test('takes no space and is not offered to assistive technology', async ({ page }) => {
      await open(page, shown);
      await expect(page.locator(hiddenRoot)).toHaveCount(1);
      await expect(page.locator(hiddenRoot)).toBeHidden();
      const box = await page.locator(hiddenRoot).evaluate((el) => {
        const r = el.getBoundingClientRect();
        return [r.width, r.height];
      });
      expect(box).toEqual([0, 0]);
      const top = (selector: string) =>
        page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().top));
      expect(await top(shownRoot)).toBe(await top('#inlay-editor'));
      // Role queries see what the accessibility tree holds.
      await expect(page.locator(hiddenRoot).getByRole('textbox')).toHaveCount(0);
      await expect(page.locator(hiddenRoot).getByRole('button')).toHaveCount(0);
    });

    for (const key of ['Tab', 'Shift+Tab']) {
      test(`${key} never reaches it, and typed text goes to the document`, async ({ page }) => {
        await open(page, shown);
        const before = await hiddenText(page, shown);
        for (let i = 0; i < 12; i++) {
          await page.keyboard.press(key);
          const where = await focusIn(page);
          expect(where, `after ${i + 1} × ${key}`).not.toBe(hidden);
          await page.keyboard.type('z');
          expect(await hiddenText(page, shown)).toBe(before);
        }
        await probe(page, (e) => e.focus());
        await page.keyboard.type('typed');
        expect(await focusIn(page)).toBe(shown);
        expect(await probe(page, (e) => e.getContent())).toContain('typed');
        expect(await probe(page, (e) => e.isDirty())).toBe(true);
      });
    }
  });
}
