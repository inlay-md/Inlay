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
    // The gap is made, not hoped for: the first script requested after the host exists is the
    // WYSIWYG bundle (a dynamic import), and it is held until the reload has been asked for.
    let stateWhenAsked: string | null = null;
    await page.route('**/*.js', async (route) => {
      if (stateWhenAsked === null) {
        const state = await page
          .evaluate(() => {
            const w = window as unknown as Probe;
            if (!w.inlayMockHost) return null;
            const s = w.inlayEditor ? 'loaded' : 'loading';
            w.inlayMockHost.simulateFileChanged('# From disk\n\ntext\n');
            return s;
          })
          .catch(() => null);
        if (state !== null) stateWhenAsked = state;
      }
      await route.continue();
    });
    await page.goto(`${origin}/__inlay/editor/?fixture=gfm-basics.md&mode=wysiwyg`);
    await page.waitForFunction(() => {
      const w = window as unknown as Probe;
      return w.inlayEditor?.mode === 'wysiwyg' && !!w.inlayEditor.wysiwygView;
    });
    expect(stateWhenAsked, 'the request arrived while the WYSIWYG bundle was held').toBe('loading');
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Probe).inlayEditor?.getContent()))
      .toBe('# From disk\n\ntext\n');
    await expect(page.locator('.ProseMirror h1')).toHaveText('From disk');
    expect(await page.evaluate(() => (window as unknown as Probe).inlayEditor?.isDirty())).toBe(
      false,
    );
  });
});
