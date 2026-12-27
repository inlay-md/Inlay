// SPDX-License-Identifier: Apache-2.0
/**
 * Text that is nested thousands of levels deep, in every place where CodeMirror colours it. Its
 * parser calls itself for each level and runs out of stack in Chromium, sometimes while a key is
 * handled: what is typed is then lost or lands in the wrong place (ADR-0073).
 */
import { expect, type Page, test } from '@playwright/test';
import { editorPage } from '../playwright.config.ts';

const DEEP = 6_000;
const TYPED = 'Typed text here ';
const tags = (depth: number) => `${'<b>'.repeat(depth)}deep${'</b>'.repeat(depth)}`;
const html = (depth: number) => `<div>\n${tags(depth)}\n</div>`;
const code = (language: string, depth: number) => `\`\`\`${language}\n${tags(depth)}\n\`\`\``;
const around = (block: string) => `First.\n\n${block}\n\nLast.\n`;

const content = (page: Page) => page.evaluate(() => window.inlayEditor?.getContent());

async function open(page: Page, mode: 'wysiwyg' | 'source', text: string): Promise<void> {
  await page.goto(`${editorPage}?fixture=empty.md&mode=${mode}`);
  await page.waitForFunction(
    (wysiwyg) =>
      wysiwyg ? window.inlayEditor?.stats?.wysiwyg : window.inlayEditor?.mode === 'source',
    mode === 'wysiwyg',
  );
  await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
  await expect.poll(() => content(page)).toBe(text);
}

/** Puts the caret at the start of a line in Source. */
const toLine = (page: Page, line: number) =>
  page.evaluate((l) => {
    window.inlayEditor?.setCursorSourceLine(l);
    window.inlayEditor?.focus();
  }, line);

/** Each brings the text to a place where it is edited as source, with the caret before the tags. */
const places: Record<string, (page: Page, depth: number) => Promise<void>> = {
  'a document opened in Source': async (page, depth) => {
    await open(page, 'source', around(html(depth)));
    await toLine(page, 4);
  },
  'a switch from WYSIWYG to Source': async (page, depth) => {
    await open(page, 'wysiwyg', around(html(depth)));
    await page.evaluate(() => window.inlayEditor?.setMode('source'));
    await page.waitForFunction(() => window.inlayEditor?.mode === 'source');
    await toLine(page, 4);
  },
  'a paste into Source': async (page, depth) => {
    await open(page, 'source', around('x'));
    await toLine(page, 3);
    await page.evaluate((text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      const init = { bubbles: true, cancelable: true, clipboardData: data };
      document.querySelector('.cm-content')?.dispatchEvent(new ClipboardEvent('paste', init));
    }, html(depth));
    await expect.poll(() => content(page)).toBe(around(`${html(depth)}x`));
    await toLine(page, 4);
  },
  'the source of a card': async (page, depth) => {
    await open(page, 'wysiwyg', around(html(depth)));
    await page.waitForFunction(() => window.inlayEditor?.stats.wysiwyg?.pending === 0);
    const card = page.locator('.inlay-island');
    await card.locator('.inlay-island-body').click({ position: { x: 20, y: 10 } });
    await expect(card.locator('.inlay-in-place .cm-content')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+Home');
    await page.keyboard.press('ArrowDown');
  },
  'HTML in a code block in Source': async (page, depth) => {
    await open(page, 'source', around(code('html', depth)));
    await toLine(page, 4);
  },
  'XML in a code block in Source': async (page, depth) => {
    await open(page, 'source', around(code('xml', depth)));
    await toLine(page, 4);
  },
  'HTML in a code block in WYSIWYG': async (page, depth) => {
    await open(page, 'wysiwyg', around(code('html', depth)));
    await page.waitForFunction(() => window.inlayEditor?.stats.wysiwyg?.pending === 0);
    await page.locator('.milkdown-code-block .cm-line').first().click();
    await page.keyboard.press('ControlOrMeta+Home');
  },
};

/** Pieces with a colour in the line with the tags, in the editor that has the focus. */
const coloured = (page: Page) =>
  page.evaluate(() => {
    const lines = document.activeElement?.closest('.cm-content')?.querySelectorAll('.cm-line');
    const nested = [...(lines ?? [])].find((line) => line.textContent?.includes('<b><b>'));
    return nested ? nested.querySelectorAll('span[class]').length : -1;
  });

test.describe('Text that is nested very deeply', () => {
  for (const [name, bring] of Object.entries(places)) {
    test(`is shown without colours and takes what is typed: ${name}`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await bring(page, DEEP);
      // Colours come in idle time, and a language for a code block when it is loaded.
      await page.waitForTimeout(700);
      // Code has one style of its own, over the whole line.
      expect([0, 1]).toContain(await coloured(page));
      const before = (await content(page)) ?? '';
      await page.keyboard.type(TYPED);
      await expect.poll(() => content(page)).toBe(before.replace('<b>', `${TYPED}<b>`));
      expect(errors).toEqual([]);
    });

    test(`keeps its colours when it is nested as people do it: ${name}`, async ({ page }) => {
      await bring(page, 50);
      await expect.poll(() => coloured(page)).toBeGreaterThan(50);
    });
  }

  test('takes what is typed where only the Markdown is nested', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WebKit has the stack for it and takes 13 s');
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const text = `${'*a '.repeat(DEEP)}deep${' a*'.repeat(DEEP)}`;
    await open(page, 'source', around(text));
    await toLine(page, 3);
    await page.waitForTimeout(700);
    // The parser starts anew for every key, which takes it about 0.3 s here.
    await page.keyboard.type('Few');
    await expect.poll(() => content(page)).toBe(around(`Few${text}`));
    expect(errors).toEqual([]);
  });
});
