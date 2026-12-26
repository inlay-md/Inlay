// SPDX-License-Identifier: Apache-2.0
import { expect, type Page, test } from '@playwright/test';
import { editorPage, editorPort } from '../playwright.config.ts';

const origin = `http://localhost:${editorPort}`;
const edit = (file: string, query = '') =>
  `${editorPage}?fixture=${encodeURIComponent(file)}&mode=wysiwyg${query}`;

interface Stats {
  blocks: number;
  exact: number;
  restyled: number;
  islands: number;
  inlineIslands: number;
  pending: number;
  loadMs: number;
  splice: {
    check: 'clean' | 'verified' | 'repaired' | 'unchecked' | 'mismatch';
    repaired: number;
    mismatches: number;
    unchecked: number;
  };
}

declare global {
  interface Window {
    inlayEditor?: {
      mode: 'source' | 'wysiwyg';
      setMode(mode: 'source' | 'wysiwyg'): void;
      getContent(): string;
      getPosition(): { line: number; cursorLine: number; cursorColumn: number };
      scrollToSourceLine(line: number): boolean;
      setCursorSourceLine(line: number): void;
      isDirty(): boolean;
      stats: { openMs: number; lineCount: number; wysiwyg: Stats | null };
      view: { state: { doc: { lines: number; length: number }; lineBreak: string } };
      wysiwygView: { state: { doc: { childCount: number } } } | null;
    };
    inlayMockHost?: {
      calls: Array<{ method: string; args: unknown[] }>;
      lastPosition: { line: number } | null;
      lastSavedText: string | null;
      saveDocument(): Promise<void>;
      simulateFileChanged(text?: string): void;
    };
  }
}

/** Puts the caret at the end of the text inside a WYSIWYG element (End is not a caret key on macOS). */
async function caretToEnd(page: Page, selector: string, text: string): Promise<void> {
  await page
    .locator(selector, { hasText: text })
    .first()
    .evaluate((el) => {
      const view = window.inlayEditor?.wysiwygView as unknown as {
        posAtDOM(node: Node, offset: number): number;
        state: {
          doc: { resolve(pos: number): unknown };
          selection: { constructor: { near(pos: unknown): unknown } };
          tr: { setSelection(sel: unknown): unknown };
        };
        dispatch(tr: unknown): void;
        focus(): void;
      };
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let last: Node | null = null;
      while (walker.nextNode()) last = walker.currentNode;
      const target = last ?? el;
      const pos = view.posAtDOM(target, target.textContent?.length ?? 0);
      const near = view.state.selection.constructor.near(view.state.doc.resolve(pos));
      view.dispatch(view.state.tr.setSelection(near));
      view.focus();
    });
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(
    () => window.inlayEditor?.mode === 'wysiwyg' && !!window.inlayEditor.wysiwygView,
  );
  await expect(page.locator('.inlay-wysiwyg .ProseMirror')).toBeVisible();
}

async function verified(page: Page): Promise<Stats> {
  await page.waitForFunction(() => (window.inlayEditor?.stats.wysiwyg?.pending ?? 1) === 0);
  return (await page.evaluate(() => window.inlayEditor?.stats.wysiwyg)) as Stats;
}

const content = (page: Page) => page.evaluate(() => window.inlayEditor?.getContent() ?? null);
const dirtyCalls = (page: Page) =>
  page.evaluate(() =>
    (window.inlayMockHost?.calls ?? [])
      .filter((c) => c.method === 'setDirty')
      .map((c) => c.args[0]),
  );

test.describe('WYSIWYG mode', () => {
  test('every fixture opens with its exact text and islands only where expected', async ({
    page,
    request,
  }) => {
    const manifest = (await (await request.get(`${origin}/__fixtures/manifest.json`)).json()) as {
      fixtures: Array<{ file: string; utf8?: boolean; islands?: boolean }>;
    };
    for (const f of manifest.fixtures) {
      if (f.utf8 === false) continue;
      const bytes = await (await request.get(`${origin}/__fixtures/md/${f.file}`)).body();
      const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      const expected = new TextDecoder('utf-8', { fatal: true }).decode(
        bom ? bytes.subarray(3) : bytes,
      );
      await page.goto(edit(f.file));
      await ready(page);
      expect(await content(page), f.file).toBe(expected);
      const stats = await verified(page);
      if (f.islands) expect(stats.islands + stats.inlineIslands, f.file).toBeGreaterThan(0);
      else expect(stats.islands + stats.inlineIslands, f.file).toBe(0);
      expect(await content(page), `${f.file} after verification`).toBe(expected);
      expect(await dirtyCalls(page), f.file).toEqual([]);
    }
  });

  test('typing into a paragraph changes only its block and save pulls the live text', async ({
    page,
  }) => {
    await page.goto(edit('gfm-basics.md'));
    await ready(page);
    const before = (await content(page)) ?? '';
    await caretToEnd(page, '.ProseMirror p', 'Final paragraph.');
    await page.keyboard.type(' Edited in WYSIWYG.');
    const after = (await content(page)) ?? '';
    const start = before.indexOf('Final paragraph.');
    const end = start + 'Final paragraph.'.length;
    expect(after).toBe(
      `${before.slice(0, start)}Final paragraph. Edited in WYSIWYG.${before.slice(end)}`,
    );
    await expect.poll(() => dirtyCalls(page)).toEqual([true]);
    await page.evaluate(() => window.inlayMockHost?.saveDocument());
    expect(await page.evaluate(() => window.inlayMockHost?.lastSavedText)).toBe(after);
    await expect.poll(() => dirtyCalls(page)).toEqual([true, false]);
    // Undo back to the saved text is clean again.
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => dirtyCalls(page)).toEqual([true, false, true]);
  });

  test('a restyled block keeps its bytes until it is edited', async ({ page }) => {
    await page.goto(edit('gfm-basics.md'));
    await ready(page);
    const before = (await content(page)) ?? '';
    expect(before).toContain('| a    |   b    |     c |');
    // Edit the heading above the table: the hand-padded table stays as it was.
    await caretToEnd(page, '.ProseMirror h2', 'Table with alignment');
    await page.keyboard.type('!');
    const after = (await content(page)) ?? '';
    expect(after).toContain('## Table with alignment!');
    expect(after).toContain('| a    |   b    |     c |');
    // Editing the table itself re-pads it, but only the table changes.
    await caretToEnd(page, '.ProseMirror td', 'long cell');
    await page.keyboard.type('s');
    const edited = (await content(page)) ?? '';
    expect(edited).toContain('long cells');
    expect(edited.split('## Code')[1]).toBe(after.split('## Code')[1]);
  });

  test('switching modes keeps the text, the caret line and the dirty state', async ({ page }) => {
    await page.goto(edit('gfm-basics.md'));
    await ready(page);
    await caretToEnd(page, '.ProseMirror h2', 'Task list');
    const wysiwygPos = await page.evaluate(() => window.inlayEditor?.getPosition());
    await page.evaluate(() => window.inlayEditor?.setMode('source'));
    await page.waitForFunction(() => window.inlayEditor?.mode === 'source');
    await expect(page.locator('.cm-content')).toBeVisible();
    const sourcePos = await page.evaluate(() => window.inlayEditor?.getPosition());
    expect(sourcePos?.cursorLine).toBe(wysiwygPos?.cursorLine);
    expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(false);
    // Edit in Source, switch back: WYSIWYG shows the edit and is dirty.
    await page.keyboard.press('End');
    await page.keyboard.type(' (edited in source)');
    await page.evaluate(() => window.inlayEditor?.setMode('wysiwyg'));
    await page.waitForFunction(() => window.inlayEditor?.mode === 'wysiwyg');
    await expect(page.locator('.ProseMirror h2', { hasText: '(edited in source)' })).toBeVisible();
    expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(true);
    const back = await page.evaluate(() => window.inlayEditor?.getPosition());
    expect(back?.cursorLine).toBe(sourcePos?.cursorLine);
    await expect.poll(() => dirtyCalls(page)).toEqual([true]);
  });

  test('a change on disk accepted by the host replaces the document', async ({ page }) => {
    await page.goto(edit('empty.md'));
    await ready(page);
    await page.evaluate(() => window.inlayMockHost?.simulateFileChanged('# From disk\n\ntext\n'));
    await expect.poll(() => content(page)).toBe('# From disk\n\ntext\n');
    await expect(page.locator('.ProseMirror h1')).toHaveText('From disk');
    expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(false);
  });

  test('deleting a heading one newline above a paragraph saves two paragraphs (C9)', async ({
    page,
  }) => {
    await page.goto(edit('empty.md'));
    await ready(page);
    const text = 'A\n\n# H\nB\n';
    await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
    await expect.poll(() => content(page)).toBe(text);
    await expect(page.locator('.ProseMirror h1')).toHaveText('H');
    await page.evaluate(() => {
      const view = window.inlayEditor?.wysiwygView as unknown as {
        state: {
          doc: { child(index: number): { nodeSize: number } };
          tr: { delete(from: number, to: number): unknown };
        };
        dispatch(tr: unknown): void;
      };
      const from = view.state.doc.child(0).nodeSize;
      view.dispatch(view.state.tr.delete(from, from + view.state.doc.child(1).nodeSize));
    });
    await expect(page.locator('.ProseMirror > p')).toHaveCount(2);
    // "A\nB\n" would be one paragraph on the next open: the pair's gap must be a blank line.
    expect(await content(page)).toBe('A\n\nB\n');
    expect(await page.evaluate(() => window.inlayEditor?.stats.wysiwyg?.splice)).toEqual({
      check: 'verified',
      repaired: 0,
      mismatches: 0,
      unchecked: 0,
    });
    await page.evaluate(() => window.inlayMockHost?.saveDocument());
    expect(await page.evaluate(() => window.inlayMockHost?.lastSavedText)).toBe('A\n\nB\n');
  });

  test('a lossy block edited before verification reaches it becomes its island (C10)', async ({
    page,
  }) => {
    await page.goto(edit('empty.md'));
    await ready(page);
    // The editor's code block holds a language, not the rest of this info string.
    const text = 'Intro\n\n```js {1,2} title="x"\ncode\n```\n\nOutro\n';
    const pendingAtEdit = await page.evaluate(async (t) => {
      const view = window.inlayEditor?.wysiwygView as unknown as {
        state: {
          doc: {
            childCount: number;
            descendants(
              f: (node: { isText: boolean; text?: string }, pos: number) => boolean,
            ): void;
          };
          tr: { insertText(text: string, pos: number): unknown };
        };
        dispatch(tr: unknown): void;
      };
      window.inlayMockHost?.simulateFileChanged(t);
      // The page reloads after a promise and verifies in timers: microtasks get there first.
      for (let i = 0; i < 1000 && view.state.doc.childCount !== 3; i++) await Promise.resolve();
      const pending = window.inlayEditor?.stats.wysiwyg?.pending ?? -1;
      let pos = -1;
      view.state.doc.descendants((node, p) => {
        if (pos < 0 && node.isText && node.text === 'code') pos = p + 4;
        return pos < 0;
      });
      view.dispatch(view.state.tr.insertText('!', pos));
      return pending;
    }, text);
    // The edit really came before any verification.
    expect(pendingAtEdit).toBe(3);
    expect(await content(page)).toBe(text);
    await verified(page);
    expect(await content(page)).toBe(text);
    const types = await page.evaluate(() => {
      const doc = window.inlayEditor?.wysiwygView?.state.doc as unknown as {
        childCount: number;
        child(i: number): { type: { name: string } };
      };
      return Array.from({ length: doc.childCount }, (_, i) => doc.child(i).type.name);
    });
    expect(types).toEqual(['paragraph', 'raw_island', 'paragraph']);
    expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(false);
    await page.evaluate(() => window.inlayMockHost?.saveDocument());
    expect(await page.evaluate(() => window.inlayMockHost?.lastSavedText)).toBe(text);
  });

  // Verification runs in 0 ms timers; holding them keeps every block pending while keys arrive.
  const holdIdleTimers = (page: Page) =>
    page.addInitScript(() => {
      const w = window as unknown as { held?: (() => void)[] | null; releaseTimers(): void };
      const real = window.setTimeout.bind(window);
      w.held = null;
      w.releaseTimers = () => {
        const held = w.held ?? [];
        w.held = null;
        for (const f of held) real(f, 0);
      };
      window.setTimeout = ((f: TimerHandler, ms?: number, ...args: unknown[]) => {
        if (w.held && !ms && typeof f === 'function') {
          w.held.push(() => f(...args));
          return 0;
        }
        return real(f, ms, ...args);
      }) as typeof window.setTimeout;
    });
  const openPending = async (page: Page, text: string) => {
    await holdIdleTimers(page);
    await page.goto(edit('empty.md'));
    await ready(page);
    await verified(page);
    await page.evaluate((t) => {
      (window as unknown as { held: unknown[] }).held = [];
      window.inlayMockHost?.simulateFileChanged(t);
    }, text);
    await expect.poll(() => content(page)).toBe(text);
  };
  const pending = (page: Page) =>
    page.evaluate(() => window.inlayEditor?.stats.wysiwyg?.pending ?? -1);
  const release = (page: Page) =>
    page.evaluate(() => (window as unknown as { releaseTimers(): void }).releaseTimers());

  test('keys typed into lossy blocks before verification change nothing (C10)', async ({
    page,
  }) => {
    const text = 'see [](http://x.y) here\n\n```js {1,2} title="x"\ncode\n```\n\nOutro\n';
    await openPending(page, text);
    expect(await pending(page)).toBe(3);

    await caretToEnd(page, '.ProseMirror p', 'here');
    await page.keyboard.type('word');
    await expect(page.locator('.inlay-island')).toHaveCount(1);
    expect(await content(page)).toBe(text);

    // The code block is a CodeMirror inside a node view: its own edits arrive as transactions.
    await page.locator('.ProseMirror .cm-content', { hasText: 'code' }).click();
    await page.keyboard.type('word');
    await expect(page.locator('.inlay-island')).toHaveCount(2);
    expect(await content(page)).toBe(text);
    expect(await pending(page)).toBe(1);

    // A faithful block takes the keys as usual.
    await caretToEnd(page, '.ProseMirror p', 'Outro');
    await page.keyboard.type('!');
    expect(await content(page)).toBe(text.replace('Outro', 'Outro!'));
    await release(page);
    await verified(page);
    expect(await content(page)).toBe(text.replace('Outro', 'Outro!'));
  });

  const LOSSY = 'see [](http://x.y) here';
  for (const [name, text] of [
    ['last', `Intro\n\n${LOSSY}\n`],
    ['alone', `${LOSSY}\n`],
    ['followed by a paragraph', `Intro\n\n${LOSSY}\n\nNext\n`],
  ] as const) {
    test(`a word typed into a lossy block that is ${name} changes nothing (C10)`, async ({
      page,
    }) => {
      await openPending(page, text);
      await caretToEnd(page, '.ProseMirror p', 'here');
      await page.keyboard.type('word', { delay: 30 });
      await expect(page.locator('.inlay-island')).toHaveCount(1);
      expect(await content(page)).toBe(text);

      // The idle pass takes the block from under a resting caret: the same must hold.
      await page.evaluate(() => window.inlayMockHost?.simulateFileChanged('# Other\n'));
      await expect.poll(() => content(page)).toBe('# Other\n');
      await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
      await expect.poll(() => content(page)).toBe(text);
      await caretToEnd(page, '.ProseMirror p', 'here');
      await release(page);
      await verified(page);
      await page.keyboard.type('word', { delay: 30 });
      expect(await content(page)).toBe(text);
    });

    test(`a syllable composed in a lossy block that is ${name} changes nothing (C10)`, async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'CDP only');
      await openPending(page, text);
      await caretToEnd(page, '.ProseMirror p', 'here');
      const cdp = await page.context().newCDPSession(page);
      for (const step of ['t', 'ti', 'tie', 'tieng', 'tiếng']) {
        await cdp.send('Input.imeSetComposition', {
          text: step,
          selectionStart: step.length,
          selectionEnd: step.length,
        });
      }
      await cdp.send('Input.insertText', { text: 'tiếng' });
      await cdp.detach();
      await page.keyboard.type(' word', { delay: 30 });
      await expect(page.locator('.inlay-island')).toHaveCount(1);
      expect(await content(page)).toBe(text);
    });
  }

  test('a pending lossy block survives a switch to Source with an equal block above it (C10)', async ({
    page,
  }) => {
    const fence = '```js {1,2} title="x"\ncode\n```';
    await openPending(page, `Intro\n\n${fence}\n\n---\n\nEnd\n`);
    await page.evaluate(() => {
      const view = window.inlayEditor?.wysiwygView as unknown as {
        state: {
          doc: { child(i: number): { nodeSize: number } };
          schema: { nodes: { hr: { create(): unknown } } };
          tr: { insert(pos: number, node: unknown): unknown };
        };
        dispatch(tr: unknown): void;
      };
      const { doc, schema, tr } = view.state;
      view.dispatch(tr.insert(doc.child(0).nodeSize, schema.nodes.hr.create()));
    });
    const expected = `Intro\n\n---\n\n${fence}\n\n---\n\nEnd\n`;
    expect(await pending(page)).toBe(4);
    expect(await content(page)).toBe(expected);
    await page.evaluate(() => window.inlayEditor?.setMode('source'));
    await page.waitForFunction(() => window.inlayEditor?.mode === 'source');
    expect(await content(page)).toBe(expected);
  });

  test('a block the parser fails on does not stop the verification of the rest', async ({
    page,
  }) => {
    const text = 'Intro\r\n\r\n- [ ]\r\nt\r\n\r\nsee [](http://x.y) here\r\n';
    await openPending(page, text);
    await release(page);
    await verified(page);
    expect(await content(page)).toBe(text);
    await expect(page.locator('.inlay-island').last()).toContainText('[](http://x.y)');
  });

  test('10k lines open in under a second and positions map to source lines', async ({ page }) => {
    // Opening is measured up to three times: parallel workers (and a concurrent Xcode build on a
    // developer machine) can double a single reading, and "feels instant" is about the steady state.
    // The one-second budget is the Mac target; GitHub's Linux WebKit runs the same open in 1.1–1.6 s,
    // so CI only guards against a gross regression.
    const budget = process.env.CI ? 2000 : 1000;
    const opens: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      await page.goto(edit('perf-10k-lines.md'));
      await ready(page);
      const stats = await page.evaluate(() => window.inlayEditor?.stats);
      expect(stats?.lineCount).toBeGreaterThanOrEqual(10_000);
      opens.push(Math.round(stats?.openMs ?? Number.POSITIVE_INFINITY));
      if ((opens[opens.length - 1] ?? Number.POSITIVE_INFINITY) < budget) break;
    }
    expect(Math.min(...opens), `open times ${opens.join(', ')} ms`).toBeLessThan(budget);
    await page.evaluate(() => window.inlayEditor?.scrollToSourceLine(5000));
    await expect
      .poll(() => page.evaluate(() => window.inlayEditor?.getPosition().line ?? 0))
      .toBeGreaterThanOrEqual(4990);
    await page.evaluate(() => window.inlayEditor?.setCursorSourceLine(7000));
    const pos = await page.evaluate(() => window.inlayEditor?.getPosition());
    expect(pos?.cursorLine).toBe(7000);
    const after = await verified(page);
    expect(after.islands).toBe(0);
  });
});

test.describe('Islands', () => {
  test('HTML and SVG islands render a sanitized preview; scripts stay inert', async ({ page }) => {
    await page.goto(edit('inline-svg.md'));
    await ready(page);
    const island = page.locator('.inlay-island[data-kind="svg"]').first();
    await expect(island).toBeVisible();
    await expect(island.locator('.inlay-island-kind')).toHaveText('SVG');
    await expect(island.locator('.inlay-island-body svg').first()).toBeVisible();
    await expect(island.locator('.inlay-island-meta')).toContainText('kept byte for byte');

    await page.goto(edit('chart-chartjs.md'));
    await ready(page);
    const script = page.locator('.inlay-island[data-kind="script"]').first();
    await expect(script).toBeVisible();
    await expect(script.locator('.inlay-island-kind')).toHaveText('Script');
    await expect(script.locator('.inlay-island-meta')).toContainText(
      'chart.js from the bundled copy',
    );
    await expect(script.locator('.inlay-island-read')).toBeVisible();
    expect(await page.locator('.inlay-wysiwyg script').count()).toBe(0);
    await script.locator('.inlay-island-read').click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window.inlayMockHost?.calls ?? [])
            .filter((c) => c.method === 'requestMode')
            .map((c) => c.args[0]),
        ),
      )
      .toEqual(['read']);
  });

  test('front matter, comments and directives are cards showing their source', async ({ page }) => {
    await page.goto(edit('front-matter.md'));
    await ready(page);
    const fm = page.locator('.inlay-island[data-kind="frontmatter"]');
    await expect(fm.locator('.inlay-island-kind')).toHaveText('Front matter');
    await expect(fm.locator('.inlay-island-source')).toContainText('title: Front matter fixture');
    await page.goto(edit('directives.md'));
    await ready(page);
    await expect(
      page.locator('.inlay-island[data-kind="directive"]').first().locator('.inlay-island-source'),
    ).toContainText(':::note');
    await page.goto(edit('html-comments.md'));
    await ready(page);
    await expect(page.locator('.inlay-island[data-kind="comment"]').first()).toBeVisible();
    await expect(page.locator('.inlay-inline-island-chip').first()).toHaveText(
      '<!-- inline comment -->',
    );
  });

  test('editing an island in place changes only its bytes', async ({ page }) => {
    await page.goto(edit('front-matter.md'));
    await ready(page);
    const before = (await content(page)) ?? '';
    const fm = page.locator('.inlay-island[data-kind="frontmatter"]');
    await fm.locator('.inlay-island-body').click();
    await expect(fm.locator('.inlay-in-place .cm-content')).toBeVisible();
    // The in-place editor holds the exact source; append a key to the last YAML line.
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('End');
    await page.keyboard.type('\nedited: true');
    const after = (await content(page)) ?? '';
    expect(after).toBe(
      before.replace('date: 2026-11-05\n---', 'date: 2026-11-05\nedited: true\n---'),
    );
    await expect.poll(() => dirtyCalls(page)).toEqual([true]);
    // Escape leaves the editor and keeps the island selected; the card shows the new source.
    await page.keyboard.press('Escape');
    await expect(fm.locator('.inlay-in-place .cm-content')).toBeHidden();
    await expect(fm.locator('.inlay-island-source')).toContainText('edited: true');
    await expect(fm).toHaveClass(/ProseMirror-selectednode/);
    // Enter re-opens it.
    await page.keyboard.press('Enter');
    await expect(fm.locator('.inlay-in-place .cm-content')).toBeVisible();
  });

  test('an inline island edits in place and math renders with KaTeX', async ({ page }) => {
    await page.goto(edit('html-comments.md'));
    await ready(page);
    const before = (await content(page)) ?? '';
    const chip = page.locator('.inlay-inline-island-chip', { hasText: 'inline comment' });
    await chip.click();
    const cm = page.locator('.inlay-inline-island .inlay-in-place .cm-content');
    await expect(cm).toBeVisible();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type(' edited');
    const after = (await content(page)) ?? '';
    expect(after).toBe(before.replace('<!-- inline comment -->', '<!-- inline comment edited -->'));
    await page.keyboard.press('Escape');
    await expect(cm).toBeHidden();

    await page.goto(edit('math.md'));
    await ready(page);
    await expect(page.locator('.inlay-math-inline .katex').first()).toBeVisible();
    await expect(page.locator('.inlay-math-block .katex-display').first()).toBeVisible();
    const mathBefore = (await content(page)) ?? '';
    await page.locator('.inlay-math-block').first().click();
    await expect(
      page.locator('.inlay-math-block .inlay-in-place .cm-content').first(),
    ).toBeVisible();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(' + 1');
    const mathAfter = (await content(page)) ?? '';
    const formula = '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}';
    // `$$` in a replacement string means one `$`: use a replacer function.
    expect(mathAfter).toBe(mathBefore.replace(`${formula}\n$$`, () => `${formula} + 1\n$$`));
  });
});

test.describe('HTML inside quotes and list items (C13)', () => {
  const CARD = '.ProseMirror li .inlay-island';
  const ITEM = '- one\n\n- two\n\n  <div>card</div>\n\n  after\n\n- [ ] three\n';
  const show = async (page: Page, text: string) => {
    await page.goto(edit('empty.md'));
    await ready(page);
    await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
    await expect.poll(() => content(page)).toBe(text);
    await verified(page);
  };
  const caretToStart = async (page: Page, text: string) => {
    await caretToEnd(page, '.ProseMirror p', text);
    for (let i = 0; i < text.length; i++) await page.keyboard.press('ArrowLeft');
  };

  test('each is a card with its preview where it stands', async ({ page }) => {
    await page.goto(edit('html-in-containers.md'));
    await ready(page);
    await verified(page);
    await expect(page.locator('.ProseMirror blockquote .inlay-island strong')).toHaveText('Note');
    await expect(page.locator('.ProseMirror ul .inlay-island svg text')).toHaveText('inlaid');
    await expect(page.locator('.ProseMirror ol .inlay-island summary')).toBeVisible();
    await expect(page.locator('.inlay-inline-island')).toHaveCount(0);
  });

  test('its source is edited in place', async ({ page }) => {
    await show(page, ITEM);
    await page.locator(`${CARD} .inlay-island-body`).click();
    await page.keyboard.press('ControlOrMeta+a');
    // Not typed key by key: the HTML editor closes tags by itself.
    await page.keyboard.insertText('<p>new</p>');
    await page.keyboard.press('Escape');
    expect(await content(page)).toBe(ITEM.replace('<div>card</div>', '<p>new</p>'));
  });

  test('list tools work beside it', async ({ page }) => {
    await show(page, ITEM);
    await expect(page.locator(CARD)).toHaveCount(1);
    await page.locator('.ProseMirror li input, .ProseMirror .inlay-li-checkbox').last().click();
    await expect.poll(() => content(page)).toContain('- [x] three');
    await caretToEnd(page, '.ProseMirror li p', 'two');
    await page.keyboard.press('Tab');
    expect(await content(page)).toContain('  - two\n\n    <div>card</div>\n');
    await page.keyboard.press('Shift+Tab');
    expect(await content(page)).toContain('\n- two\n\n  <div>card</div>\n');
    await caretToEnd(page, '.ProseMirror li p', 'after');
    await page.keyboard.press('Enter');
    await page.keyboard.type('added');
    expect(await content(page)).toContain('  <div>card</div>\n\n  after\n\n- added\n');
    await expect(page.locator(CARD)).toHaveCount(1);
  });

  test('Enter and Backspace above it leave nothing in the file', async ({ page }) => {
    const text = '- aaa\n  <div>card</div>\n- bee\n';
    await show(page, text);
    await caretToEnd(page, '.ProseMirror li p', 'aaa');
    await page.keyboard.press('Enter');
    expect(await content(page)).toBe('- aaa\n- <br />\n\n  <div>card</div>\n- bee\n');
    await page.keyboard.press('Backspace');
    expect(await content(page)).toBe(text);
    await page.keyboard.type('new');
    expect(await content(page)).toMatch(/^- aaa(new\n|\n\n {2}new\n)/);
    await expect(page.locator(CARD)).toHaveCount(1);
  });

  for (const [key, where, place] of [
    ['Backspace', 'at the start of the text after it', caretToStart],
    ['Delete', 'at the end of the text before it', null],
  ] as const) {
    test(`${key} ${where} selects the card first, then removes it`, async ({ page }) => {
      await show(page, ITEM);
      if (place) await place(page, 'after');
      else await caretToEnd(page, '.ProseMirror li p', 'two');
      await page.keyboard.press(key);
      expect(await content(page)).toBe(ITEM);
      await expect(page.locator(`${CARD}.ProseMirror-selectednode`)).toHaveCount(1);
      await page.keyboard.press(key);
      await expect(page.locator(CARD)).toHaveCount(0);
      const text = (await content(page)) ?? '';
      expect(text).toContain('- two\n\n  after\n');
    });
  }
});

test.describe('Images relative to the document', () => {
  const widths = (page: Page, selector: string) =>
    page
      .locator(selector)
      .evaluateAll((els) => els.map((e) => (e as HTMLImageElement).naturalWidth));
  const show = async (page: Page, text: string) => {
    await page.goto(edit('empty.md'));
    await ready(page);
    await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
    await expect.poll(() => content(page)).toBe(text);
    await verified(page);
  };

  test('images in paragraphs load, and their Markdown keeps its path', async ({ page }) => {
    const text =
      'A ![one](assets/sample.svg) B\n\n![two](./assets/pixel.png "T")\n\n![three](assets/with%20space.svg?v=1#x)\n';
    await show(page, text);
    await expect
      .poll(async () => (await widths(page, '.ProseMirror p img')).filter((w) => w > 0).length)
      .toBe(3);
    // Editing around an image re-serializes its paragraph: the path is the one in the file.
    await caretToEnd(page, '.ProseMirror p', 'B');
    await page.keyboard.type('!');
    expect(await content(page)).toBe(text.replace(' B\n', ' B!\n'));
    await page.evaluate(() => window.inlayMockHost?.saveDocument());
    expect(await page.evaluate(() => window.inlayMockHost?.lastSavedText)).toBe(
      text.replace(' B\n', ' B!\n'),
    );
  });

  test('copying an image copies the path from the document, not the address it loads from', async ({
    page,
  }) => {
    await show(page, 'A ![one](assets/sample.svg) B\n');
    await expect(page.locator('.ProseMirror p img')).toHaveAttribute('src', /^http/);
    const html = await page.evaluate(() => {
      const view = window.inlayEditor?.wysiwygView as unknown as { dom: HTMLElement };
      view.dom.focus();
      document.getSelection()?.selectAllChildren(view.dom);
      const data = new DataTransfer();
      return new Promise<string>((resolve) => {
        // ProseMirror reads the selection from the DOM a moment after it changes.
        setTimeout(() => {
          view.dom.dispatchEvent(
            new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }),
          );
          resolve(`${data.getData('text/html')}\n${data.getData('text/plain')}`);
        }, 100);
      });
    });
    expect(html).toContain('assets/sample.svg');
    expect(html).not.toContain('__fixtures');
  });

  // The browser edits the page itself in places ProseMirror does not handle, and copies elements
  // while it does. Whatever is read back from the page must be the document's path.
  const JOIN = 'First\n\n![one](assets/sample.svg) alpha\n';
  const JOINED = 'First![one](assets/sample.svg) alpha\n';

  test('an image the browser copies while joining paragraphs keeps its path', async ({ page }) => {
    await show(page, JOIN);
    await caretToEnd(page, '.ProseMirror p', 'First');
    await page.evaluate(() => document.execCommand('forwardDelete'));
    await expect.poll(() => content(page)).toBe(JOINED);
  });

  test('Ctrl+K above an image keeps its path', async ({ page }) => {
    test.skip(process.platform !== 'darwin', 'a macOS editing key');
    await show(page, JOIN);
    await caretToEnd(page, '.ProseMirror p', 'First');
    await page.keyboard.press('Control+k');
    await expect.poll(() => content(page)).toBe(JOINED);
  });

  /** Pastes HTML at the end of the paragraph holding `after`. */
  const paste = async (page: Page, after: string, html: string) => {
    await caretToEnd(page, '.ProseMirror p', after);
    await page.evaluate((h) => {
      const data = new DataTransfer();
      data.setData('text/html', h);
      window.inlayEditor?.wysiwygView &&
        (window.inlayEditor.wysiwygView as unknown as { dom: HTMLElement }).dom.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
    }, html);
  };

  test('an image pasted from an island preview keeps its path', async ({ page }) => {
    await show(page, 'First\n\n<div><img src="assets/with%20space.svg" alt="i"></div>\n');
    const html = page.locator('.inlay-island-body img');
    await expect(html).toHaveAttribute('src', /^http/);
    // What the browser puts on the clipboard when it copies the selection itself.
    await paste(page, 'First', await html.evaluate((el) => el.outerHTML));
    await expect.poll(() => content(page)).toContain('](assets/with%20space.svg');
    expect(await content(page)).not.toContain('__fixtures');
  });

  test("an image copied with the browser's own menu is pasted with its path", async ({ page }) => {
    // "Copy Image" writes an element of its own, with nothing but the address.
    await show(page, 'First\n\n![one](assets/sample.svg)\n');
    const src = await page.locator('.ProseMirror p img[alt="one"]').getAttribute('src');
    await paste(page, 'First', `<img src="${src}" alt="one">`);
    await expect.poll(() => content(page)).toMatch(/^First!\[one\]\(assets\/sample\.svg/);
    expect(await content(page)).not.toContain('__fixtures');
  });

  test('an image that is cut and pasted gets no title', async ({ page }) => {
    const text = 'First\n\n![one](assets/sample.svg) and ![two](./assets/pixel.png "T") end\n';
    await show(page, text);
    await page.evaluate(async () => {
      const view = window.inlayEditor?.wysiwygView as unknown as { dom: HTMLElement };
      const { dom } = view;
      const data = new DataTransfer();
      const send = (type: 'cut' | 'paste') =>
        dom.dispatchEvent(
          new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }),
        );
      dom.focus();
      document.getSelection()?.selectAllChildren(dom.querySelectorAll('p')[1] as HTMLElement);
      // ProseMirror reads the selection from the DOM a moment after it changes.
      await new Promise((resolve) => setTimeout(resolve, 100));
      send('cut');
      send('paste');
    });
    await expect.poll(() => content(page)).toBe(text);
  });

  test('an image pasted from a web page has the title it has there', async ({ page }) => {
    await show(page, 'First\n');
    await paste(
      page,
      'First',
      '<img src="missing/a.png" alt="one"><img src="missing/b.png" alt="two" title="T">',
    );
    await expect
      .poll(() => content(page))
      .toBe('First![one](missing/a.png)![two](missing/b.png "T")\n');
  });

  test('no run of editing keys writes a display address', async ({ page }) => {
    const text =
      'First words\n\n![one](assets/sample.svg) alpha\n\n- item ![two](./assets/pixel.png "T")\n- b\n\n> ![three](assets/with%20space.svg) q\n\n<div><img src="assets/sample.svg"></div>\n\nLast\n';
    // Fixed seeds: the same keys every time.
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      await show(page, text);
      let state = seed * 7919;
      const next = (n: number) => {
        state = (state * 48271) % 2147483647;
        return state % n;
      };
      for (let i = 0; i < 40; i++) {
        const step = next(12);
        if (step < 4) {
          await page.evaluate((k) => {
            // A caret at the end of some paragraph, as a click would put it.
            document.querySelector<HTMLElement>('.ProseMirror')?.focus();
            const all = document.querySelectorAll('.ProseMirror p');
            const at = all[k % all.length];
            if (at) document.getSelection()?.collapse(at, at.childNodes.length);
          }, next(20));
        } else if (step < 8) {
          await page.evaluate(
            (c) => document.execCommand(c),
            ['forwardDelete', 'delete', 'insertParagraph', 'forwardDelete'][step - 4] ?? '',
          );
        } else {
          const keys = ['Control+k', 'Control+d', 'Backspace', 'ArrowUp', 'ArrowLeft', 'x'];
          const key = keys[next(keys.length)] ?? 'x';
          // With the focus elsewhere Backspace is the browser's "back".
          const focused = await page.evaluate(
            () => document.activeElement?.closest('.ProseMirror') != null,
          );
          if (focused) await page.keyboard.press(key);
        }
        const now = (await content(page)) ?? '';
        expect(now, `seed ${seed}, step ${i}`).not.toMatch(/__fixtures|localhost/);
      }
    }
  });

  test('images in an island preview load, and the island keeps its bytes', async ({ page }) => {
    const text = [
      '<div>',
      '<img src="assets/sample.svg" alt="plain">',
      '<img srcset="assets/pixel.png 1x, assets/sample.svg 2x" alt="set">',
      '<picture><source srcset="assets/sample.svg"><img src="missing.png" alt="picture"></picture>',
      '<svg width="20" height="20"><image href="assets/pixel.png" width="20" height="20"/></svg>',
      '</div>',
      '',
    ].join('\n');
    await show(page, text);
    await expect
      .poll(async () => (await widths(page, '.inlay-island-body img')).filter((w) => w > 0).length)
      .toBe(3);
    await expect(page.locator('.inlay-island-body svg image')).toHaveAttribute(
      'href',
      `${origin}/__fixtures/md/assets/pixel.png`,
    );
    expect(await content(page)).toBe(text);
  });

  test('a path that leaves the document folder is not requested', async ({ page }) => {
    const asked: string[] = [];
    page.on('request', (r) => asked.push(r.url()));
    const text =
      '![a](../manifest.json)\n\n![b](assets/%2e%2e/%2e%2e/outside.svg)\n\n![c](a%2f..%2f..%2foutside.svg)\n\n<img src="../outside.svg">\n';
    await show(page, text);
    await page.waitForTimeout(200);
    expect(asked.filter((u) => /outside|manifest/.test(u))).toEqual([]);
    expect(await content(page)).toBe(text);
  });
});

test.describe('Typing in a table (MH-40)', () => {
  for (const [name, text, from, to] of [
    [
      'a row longer than the header adds no column',
      '| a | b |\n|---|---|\n| one | 2 | 3 |\n| x | y |\n',
      'one',
      'oneQ',
    ],
    [
      'Japanese text lined up by width stays so',
      '| 名前   | 値  |\n| ------ | --- |\n| りんご | one |\n| 梨     | two |\n',
      '梨 ',
      '梨Q',
    ],
  ] as const) {
    test(name, async ({ page }) => {
      await page.goto(edit('empty.md'));
      await ready(page);
      await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
      await expect.poll(() => content(page)).toBe(text);
      await verified(page);
      await caretToEnd(page, '.ProseMirror td p', from.trim());
      await page.keyboard.type('Q');
      expect(await content(page)).toBe(text.replace(from, to));
      await expect(page.locator('.ProseMirror th').first()).toHaveText(text.slice(2, 4).trim());
    });
  }
});

test.describe('Large documents', () => {
  test('above the safety net the page opens in Source with a one-click way into WYSIWYG', async ({
    page,
  }) => {
    await page.goto(edit('perf-10k-lines.md', '&safetyLines=5000'));
    await page.waitForFunction(() => window.inlayEditor?.mode === 'source');
    await expect(page.locator('.cm-content')).toBeVisible();
    const banner = page.locator('.inlay-safety-banner');
    await expect(banner).toContainText('Large document');
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window.inlayMockHost?.calls ?? [])
            .filter((c) => c.method === 'requestMode')
            .map((c) => c.args[0]),
        ),
      )
      .toEqual(['source']);
    await banner.getByRole('button', { name: 'Open in WYSIWYG anyway' }).click();
    await page.waitForFunction(
      () => window.inlayEditor?.mode === 'wysiwyg' && !!window.inlayEditor.wysiwygView,
    );
    await expect(banner).toHaveCount(0);
    expect(await page.evaluate(() => window.inlayEditor?.stats.lineCount)).toBeGreaterThanOrEqual(
      10_000,
    );
  });
});
