// SPDX-License-Identifier: Apache-2.0
// MH-32: a block typed above front matter cannot be written so that it reopens as it looked: front
// matter is only front matter on the first line. The save goes through and Source shows the text.
import { expect, type Page, test } from '@playwright/test';
import { editorPort } from '../playwright.config.ts';

interface Probe {
  inlayEditor?: {
    mode: string;
    getContent(): string;
    isDirty(): boolean;
    setMode(mode: string): void;
    setCursorSourceLine(line: number): void;
    focus(): void;
    stats: { wysiwyg: { splice: { check: string }; pending: number } | null };
    wysiwygView: {
      state: {
        doc: { firstChild: { type: { name: string } } };
        schema: {
          nodes: Record<string, { create(attrs: null, content: unknown): unknown }>;
          text(t: string): unknown;
        };
        tr: { insert(pos: number, node: unknown): unknown };
      };
      dispatch(tr: unknown): void;
    } | null;
  };
  inlayMockHost?: {
    calls: Array<{ method: string; args: unknown[] }>;
    lastSavedText: string | null;
    saveDocument(): Promise<void>;
  };
}

const probe = <T>(page: Page, read: (w: Probe) => T) =>
  page.evaluate(`(${read.toString()})(window)`) as Promise<T>;
const notices = (page: Page) =>
  probe(page, (w) =>
    (w.inlayMockHost?.calls ?? [])
      .filter((c) => c.method === 'notifyUnconfirmedSave')
      .map((c) => c.args[0]),
  );

test('a save WYSIWYG cannot confirm goes through and shows its text in Source', async ({
  page,
}) => {
  test.fail(true, 'nothing acts on the verdict (fixed in the next commit)');
  await page.goto(
    `http://localhost:${editorPort}/__inlay/editor/?fixture=front-matter.md&mode=wysiwyg`,
  );
  await page.waitForFunction(() => {
    const w = window as unknown as Probe;
    return w.inlayEditor?.mode === 'wysiwyg' && w.inlayEditor.stats.wysiwyg?.pending === 0;
  });
  const before = (await probe(page, (w) => w.inlayEditor?.getContent())) ?? '';
  await probe(page, (w) => {
    const view = w.inlayEditor?.wysiwygView;
    if (!view) return;
    const { schema, tr } = view.state;
    view.dispatch(tr.insert(0, schema.nodes.paragraph?.create(null, schema.text('Typed above'))));
  });
  await probe(page, (w) => w.inlayMockHost?.saveDocument());
  const saved = (await probe(page, (w) => w.inlayMockHost?.lastSavedText)) ?? '';
  expect(saved, 'the save is not refused').toContain('Typed above');
  expect(saved).toContain(before.trim().split('\n').at(-1) ?? '');

  await page.waitForFunction(
    () => (window as unknown as Probe).inlayEditor?.mode === 'source',
    null,
    { timeout: 5000 },
  );
  expect(await notices(page)).toEqual(['mismatch']);
  expect(await probe(page, (w) => w.inlayEditor?.getContent())).toBe(saved);
  await expect(page.locator('.cm-content')).toContainText('Typed above');

  // Going on in Source and saving again says nothing new.
  await probe(page, (w) => w.inlayEditor?.focus());
  await page.keyboard.type('more ');
  await probe(page, (w) => w.inlayMockHost?.saveDocument());
  expect(await notices(page)).toHaveLength(1);

  // Back in WYSIWYG the document is what the file says: the fence is no front matter any more.
  await probe(page, (w) => w.inlayEditor?.setMode('wysiwyg'));
  await page.waitForFunction(() => (window as unknown as Probe).inlayEditor?.mode === 'wysiwyg');
  expect(await probe(page, (w) => w.inlayEditor?.stats.wysiwyg?.splice.check)).toBe('clean');
  expect(await probe(page, (w) => w.inlayEditor?.getContent())).toBe(
    await probe(page, (w) => w.inlayMockHost?.lastSavedText),
  );
});
