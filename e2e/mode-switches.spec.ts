// SPDX-License-Identifier: Apache-2.0
// C11: the first switch to WYSIWYG waits for its bundle. What is typed and what is asked for
// meanwhile must not be lost, duplicated or answered with a second editor.
import { expect, type Page, test } from '@playwright/test';
import { editorPort } from '../playwright.config.ts';

const origin = `http://localhost:${editorPort}`;

interface Probe {
  inlayEditor?: {
    mode: string;
    wysiwygView: unknown;
    setMode(mode: string): void;
    setCursorSourceLine(line: number): void;
    focus(): void;
    getContent(): string;
  };
}

/** Holds every script requested while `hold()` is in force: the WYSIWYG bundle is a dynamic import. */
async function scriptGate(page: Page) {
  let gate: Promise<void> | null = null;
  let open: () => void = () => {};
  let held = 0;
  await page.route('**/*.js', async (route) => {
    if (gate) {
      held += 1;
      await gate;
    }
    await route.continue();
  });
  return {
    hold() {
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    release() {
      gate = null;
      open();
    },
    held: () => held,
  };
}

async function openInSource(page: Page): Promise<string> {
  await page.goto(`${origin}/__inlay/editor/?fixture=gfm-basics.md`);
  await page.waitForFunction(() => !!(window as unknown as Probe).inlayEditor);
  await expect(page.locator('.cm-content')).toBeVisible();
  return page.evaluate(() => (window as unknown as Probe).inlayEditor?.getContent() ?? '');
}

const content = (page: Page) =>
  page.evaluate(() => (window as unknown as Probe).inlayEditor?.getContent() ?? '');
const mode = (page: Page) => page.evaluate(() => (window as unknown as Probe).inlayEditor?.mode);

/** Types at the end of the first line (the heading), through the keyboard. */
async function typeOnFirstLine(page: Page, text: string): Promise<void> {
  await page.evaluate(() => {
    const editor = (window as unknown as Probe).inlayEditor;
    editor?.setCursorSourceLine(1);
    editor?.focus();
  });
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

const withTyped = (before: string, text: string) => {
  const firstBreak = before.indexOf('\n');
  return `${before.slice(0, firstBreak)}${text}${before.slice(firstBreak)}`;
};

test.describe('mode switches', () => {
  test('typing in Source during the first WYSIWYG load is neither lost nor duplicated', async ({
    page,
  }) => {
    const gate = await scriptGate(page);
    const before = await openInSource(page);
    gate.hold();
    await page.evaluate(() => (window as unknown as Probe).inlayEditor?.setMode('wysiwyg'));
    await expect.poll(() => gate.held()).toBeGreaterThan(0);
    await typeOnFirstLine(page, ' typed');
    expect(await mode(page)).toBe('source');
    gate.release();
    await page.waitForFunction(() => {
      const editor = (window as unknown as Probe).inlayEditor;
      return editor?.mode === 'wysiwyg' && !!editor.wysiwygView;
    });
    expect(await content(page)).toBe(withTyped(before, ' typed'));
    await expect(page.locator('.ProseMirror h1')).toHaveText('GFM basics typed');
  });

  test('rapid mode requests end in the last requested mode, with one WYSIWYG editor and the live text', async ({
    page,
  }) => {
    test.fail(
      true,
      'C11: every request starts its own load and nothing is queued (fixed in the next commit)',
    );
    const gate = await scriptGate(page);
    const before = await openInSource(page);
    gate.hold();
    await page.evaluate(() => {
      const editor = (window as unknown as Probe).inlayEditor;
      for (const next of ['wysiwyg', 'source', 'wysiwyg', 'source', 'wysiwyg'])
        editor?.setMode(next);
    });
    await expect.poll(() => gate.held()).toBeGreaterThan(0);
    await typeOnFirstLine(page, ' typed');
    gate.release();
    await page.waitForFunction(() => {
      const editor = (window as unknown as Probe).inlayEditor;
      return editor?.mode === 'wysiwyg' && !!editor.wysiwygView;
    });
    await expect(page.locator('.ProseMirror h1')).toHaveText('GFM basics typed');
    expect(await content(page)).toBe(withTyped(before, ' typed'));
    // Give a second, stray load the time to mount if there is one.
    await page.waitForTimeout(500);
    await expect(page.locator('.inlay-wysiwyg')).toHaveCount(1);

    // With the bundle loaded: the last request still wins.
    await page.evaluate(() => {
      const editor = (window as unknown as Probe).inlayEditor;
      for (const next of ['source', 'wysiwyg', 'source']) editor?.setMode(next);
    });
    await expect.poll(() => mode(page)).toBe('source');
    await page.waitForTimeout(200);
    expect(await mode(page)).toBe('source');
    expect(await content(page)).toBe(withTyped(before, ' typed'));
    await expect(page.locator('.cm-content')).toBeVisible();
  });
});
