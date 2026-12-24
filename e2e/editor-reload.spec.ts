// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { editorPort } from '../playwright.config.ts';

const origin = `http://localhost:${editorPort}`;

interface Probe {
  inlayEditor?: { mode: string; wysiwygView: unknown; getContent(): string; isDirty(): boolean };
  inlayMockHost?: { simulateFileChanged(text?: string): void };
}

test.describe('Editor page: reload from disk', () => {
  // The host counts the page as behind from a reload until the page opens the document again
  // (ADR-0045). WYSIWYG loads asynchronously; a reload asked for in that gap must not be lost.
  test('a reload asked for while WYSIWYG is still loading is applied once it is up', async ({
    page,
  }) => {
    await page.goto(`${origin}/__inlay/editor/?fixture=gfm-basics.md&mode=wysiwyg`);
    // Fire as soon as the host exists: the document is open, the WYSIWYG bundle is not.
    const handle = await page.waitForFunction(() => {
      const w = window as unknown as Probe;
      if (!w.inlayMockHost) return null;
      const state = w.inlayEditor ? 'loaded' : 'loading';
      w.inlayMockHost.simulateFileChanged('# From disk\n\ntext\n');
      return state;
    });
    expect(await handle.jsonValue(), 'the request arrived before the editor was up').toBe(
      'loading',
    );
    await page.waitForFunction(() => {
      const w = window as unknown as Probe;
      return w.inlayEditor?.mode === 'wysiwyg' && !!w.inlayEditor.wysiwygView;
    });
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Probe).inlayEditor?.getContent()))
      .toBe('# From disk\n\ntext\n');
    await expect(page.locator('.ProseMirror h1')).toHaveText('From disk');
    expect(await page.evaluate(() => (window as unknown as Probe).inlayEditor?.isDirty())).toBe(
      false,
    );
  });
});
