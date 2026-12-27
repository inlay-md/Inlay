// SPDX-License-Identifier: Apache-2.0
/**
 * Text arrives in the order it is typed, also while the editor scrolls. A scroll event that came
 * between a typed character and the moment the editor read it left the caret in front of that
 * character, and what was typed next went there: " one" became "one ". And typing is quick in a
 * long document, which a newer CodeMirror may change (ADR-0076).
 */
import { expect, type Page, test } from '@playwright/test';
import { editorPage } from '../playwright.config.ts';

const LINES = Array.from({ length: 400 }, (_, i) => `Line ${i + 1} of the text.`);
const content = (page: Page) => page.evaluate(() => window.inlayEditor?.getContent());
const typed = (line: number, text: string) =>
  `${LINES.map((l, i) => (i === line - 1 ? l + text : l)).join('\n')}\n`;

test('a scroll event right behind a typed character does not move the caret before it', async ({
  page,
}) => {
  await page.goto(`${editorPage}?fixture=empty.md&mode=source`);
  await page.waitForFunction(() => window.inlayEditor?.mode === 'source');
  await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), typed(0, ''));
  await expect.poll(() => content(page)).toBe(typed(0, ''));
  await page.evaluate(() => {
    window.inlayEditor?.setCursorSourceLine(200);
    window.inlayEditor?.focus();
  });
  await page.keyboard.press('End');
  await page.evaluate(() => {
    // Heard before the editor's own observer has its turn.
    document
      .querySelector('.cm-content')
      ?.addEventListener(
        'input',
        () => document.querySelector('.cm-scroller')?.dispatchEvent(new Event('scroll')),
        { capture: true, once: true },
      );
  });
  await page.keyboard.type(' one');
  await expect.poll(() => content(page)).toBe(typed(200, ' one'));
});

for (const mode of ['source', 'wysiwyg'])
  test(`typing in the middle of 10,000 lines is quick: ${mode}`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto(`${editorPage}?fixture=perf-10k-lines.md&mode=${mode}`);
    await page.waitForFunction((m) => window.inlayEditor?.mode === m, mode);
    // A heading.
    await page.evaluate(() => {
      window.inlayEditor?.setCursorSourceLine(5000);
      window.inlayEditor?.focus();
    });
    await page.waitForTimeout(400);
    const started = Date.now();
    await page.keyboard.type('twenty letters here ');
    // It takes 0.2 to 0.6 s on a Mac mini. The limit is for the slowest machine that runs this.
    expect(Date.now() - started).toBeLessThan(6_000);
    await expect.poll(() => content(page)).toContain('twenty letters here ');
  });
