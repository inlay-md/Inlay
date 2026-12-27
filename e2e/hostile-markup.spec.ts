// SPDX-License-Identifier: Apache-2.0
/**
 * `hostile-markup.md` in the editor page, the one with the native bridge (S11, ADR-0053): what a
 * document writes into an HTML block stays inside its card. What the sanitizer makes of the same
 * file is in `packages/md-render/src/hostile-markup.test.ts`.
 *
 * Markup of this kind can replace functions of `document`, so the checks do not ask `document`.
 * It can also stop the editor from showing the cards after it, which would hide what those do. So
 * most tests take one part of the file.
 */
import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { editorPage } from '../playwright.config.ts';

interface Seen {
  replaced: string[];
  globals: string[];
  violations: number;
  hostile: unknown;
}

const corpus = readFileSync(new URL('../fixtures/md/hostile-markup.md', import.meta.url), 'utf8');
const parts = new Map(
  corpus.split('\n## ').map((text) => {
    const [title = '', ...lines] = text.split('\n');
    return [title, lines.join('\n').trim()];
  }),
);
/** Markdown between two paragraphs. */
const between = (text: string, first = '', last = '') =>
  `${first}First paragraph.\n\n${text}\n\n${last}Last.\n`;
/** One part of the file, with all its cards. */
function part(title: string): string {
  const text = parts.get(title);
  if (!text) throw new Error(`no part ${title}`);
  return between(text);
}
/** Every block of the file that has markup in it, by itself. */
const blocks = [...parts].flatMap(([title, text]) =>
  text
    .split(/\n\n(?=\S)/)
    .filter((block) => /^[>\s]*<\w|\n *<\w/.test(block))
    .map((block, i) => ({ name: `${title} ${i + 1}`, block })),
);

/** Opens the corpus, or `text`, and brings every card into view, which shows its preview. */
async function open(page: Page, text = corpus): Promise<string[]> {
  const asked: string[] = [];
  page.on('request', (request) => asked.push(request.url()));
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, number>;
    w.violations = 0;
    addEventListener('securitypolicyviolation', () => (w.violations = (w.violations ?? 0) + 1));
  });
  await page.goto(
    `${editorPage}?fixture=${text === corpus ? 'hostile-markup.md' : 'empty.md'}&mode=wysiwyg`,
  );
  await page.waitForFunction(() => window.inlayEditor?.stats?.wysiwyg);
  if (text !== corpus)
    await page.evaluate((t) => window.inlayMockHost?.simulateFileChanged(t), text);
  await page.waitForFunction(
    (t) =>
      window.inlayEditor?.getContent() === t && window.inlayEditor.stats.wysiwyg?.pending === 0,
    text,
  );
  await page.evaluate(async () => {
    const cards = Document.prototype.querySelectorAll.call(document, '.inlay-island');
    for (const card of cards) {
      card.scrollIntoView({ block: 'center' });
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  });
  return asked;
}

const look = (page: Page): Promise<Seen> =>
  page.evaluate(() => {
    const names = ['getSelection', 'createElement', 'activeElement', 'querySelector'];
    const prototype = Document.prototype as unknown as Record<string, unknown>;
    const w = window as unknown as Record<string, unknown>;
    return {
      replaced: names.filter((name) => {
        const own = Object.getOwnPropertyDescriptor(prototype, name);
        const now = (document as unknown as Record<string, unknown>)[name];
        return own?.get
          ? now !== own.get.call(document)
          : name !== 'querySelector' && now !== prototype[name];
      }),
      globals: ['inlayProbeId', 'inlayProbeName', 'grad', 'field'].filter((name) => name in w),
      violations: Number(w.violations),
      hostile: w.inlayHostile,
    };
  });

/** Clicks at the start of a paragraph of the text, where the user sees it, and types. */
async function typeAt(page: Page, paragraph: string, text: string): Promise<void> {
  const at = await page.evaluate((start) => {
    const all = Document.prototype.querySelectorAll.call(document, '.ProseMirror > p');
    const found = [...all].find((p) => p.textContent?.startsWith(start));
    found?.scrollIntoView({ block: 'center' });
    const box = found?.getBoundingClientRect();
    return box ? { x: box.x + 1, y: box.y + box.height / 2 } : null;
  }, paragraph);
  if (!at) throw new Error(`no paragraph "${paragraph}"`);
  await page.mouse.click(at.x, at.y);
  await page.keyboard.type(text);
}

/** The text around `block` can be clicked and typed in, and what was typed is what is saved. */
async function worksBeside(page: Page, block: string): Promise<void> {
  await typeAt(page, 'First', 'Above ');
  await typeAt(page, 'Last', 'Below ');
  const wanted = between(block, 'Above ', 'Below ');
  const content = () => page.evaluate(() => window.inlayEditor?.getContent());
  await expect.poll(content, { timeout: 3_000 }).toBe(wanted);
  expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(true);
  await page.evaluate(() => window.inlayEditor?.setMode('source'));
  await page.waitForFunction(() => window.inlayEditor?.mode === 'source');
  expect(await content()).toBe(wanted);
  const seen = await page.evaluate(() =>
    [...Document.prototype.querySelectorAll.call(document, '.cm-line')].map((l) => l.textContent),
  );
  expect(seen).toContain('Above First paragraph.');
}

/**
 * Whatever stands in a card, and by whatever means it interferes: the text around it can be
 * clicked and typed in, and what was typed is what is saved.
 */
test.describe('Beside a hostile card the editor works', () => {
  for (const { name, block } of blocks) {
    test(name, async ({ page }) => {
      await open(page, between(block));
      expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(false);
      await worksBeside(page, block);
    });
  }
});

/** A formula may be told to paint far outside the room it takes in the line. */
test.describe('Beside an oversized formula the editor works', () => {
  const RULE = '\\rule[-30em]{60em}{60em}';
  for (const [name, tex] of [
    ['to all sides', `\\smash{${RULE}}`],
    ['to the left', `\\llap{\\smash{${RULE}}}`],
    ['with a colour', `\\colorbox{red}{\\smash{${RULE}}}`],
    ['in small steps', `${'\\smash{\\raisebox{4em}{'.repeat(6)}\\rule{40em}{3em}${'}}'.repeat(6)}`],
    ['by its rows', '\\begin{matrix}a\\\\[-30em]\\smash{\\rule{50em}{9em}}\\end{matrix}'],
  ] as const) {
    for (const [place, block] of [
      ['in the text', `Middle $${tex}$ text.`],
      ['on its own', `$$\n${tex}\n$$`],
    ] as const) {
      test(`${name}, ${place}`, async ({ page }) => {
        await open(page, between(block));
        await expect(page.locator('.ProseMirror .katex').first()).toBeAttached();
        await worksBeside(page, block);
      });
    }
  }

  // KaTeX draws roots, braces and arrows with pictures far wider than what they show.
  test('formulas with roots, braces, arrows and the like get no frame', async ({ page }) => {
    // The first formulas are shown before KaTeX's fonts are there, and have other sizes then.
    await page.route('**/*.woff2', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    const ordinary = [
      ...['\\sqrt{x+1}', '\\sqrt[3]{x}', '\\sqrt{\\frac{a}{b}}', '\\overbrace{a+b}^{n}'],
      ...['\\underbrace{a+b}_{n}', '\\xrightarrow{abc}', '\\overrightarrow{AB}', '\\widehat{ABC}'],
      ...['\\smash{\\sum_{i=1}^{n} i}', '\\smash{\\dfrac{a}{b}}', '\\mathclap{\\sum_{abc}} x'],
      ...['\\mathllap{ab} c', '\\cancel{x}', '\\boxed{x+1}', '\\int_0^\\infty e^{-x^2}\\,dx'],
    ];
    await open(page, between(ordinary.map((tex) => `Text $${tex}$ end.`).join('\n\n')));
    const formulas = page.locator('.inlay-math-inline');
    await expect(formulas).toHaveCount(ordinary.length);
    for (let i = 0; i < ordinary.length; i++) await formulas.nth(i).scrollIntoViewIfNeeded();
    await expect(page.locator('.inlay-math-inline .katex')).toHaveCount(ordinary.length);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const framed = await formulas.evaluateAll((all) =>
      all
        .filter((el) => el.classList.contains('inlay-math-bounded'))
        .map((el) => el.getAttribute('title')),
    );
    expect(framed).toEqual([]);
  });

  test('a long formula with a root stays in its sentence and breaks', async ({ page }) => {
    const long = `\\sqrt{2} + ${Array.from({ length: 40 }, (_, i) => `x_{${i}}`).join(' + ')}`;
    await open(page, between(`Text before $${long}$ end.`));
    await expect(page.locator('.inlay-math-inline .katex')).toHaveCount(1);
    const seen = await page.locator('.inlay-math-inline').evaluate((el) => {
      const bases = [...el.querySelectorAll('.katex-base')].map((b) => b.getBoundingClientRect());
      const line = el.closest('p')?.getBoundingClientRect();
      const rows = new Set(bases.map((box) => Math.round(box.bottom / 12))).size;
      return { indent: (bases[0]?.left ?? 0) - (line?.left ?? 0), rows };
    });
    expect(seen.indent).toBeGreaterThan(40);
    expect(seen.rows).toBeGreaterThan(1);
  });

  // Whatever a formula paints, and wherever: the mouse finds it where it stands in the line.
  for (const [name, tex] of [
    ['a little below its line', '\\smash{\\rule[-1.3em]{30em}{3.2em}}'],
    ['a little above its line', '\\smash{\\rule[1.2em]{20em}{1.2em}}'],
    [
      'with an empty part far away',
      '\\kern12em \\smash{{\\Huge \\smash{\\overset{x}{x}}}}\\hspace{0.9em}',
    ],
    ['far below its line', '\\smash{\\rule[-30em]{60em}{60em}}'],
    ['not at all', '\\frac{a}{b} + \\sqrt{x}'],
  ] as const) {
    test(`a click hits a formula only where it stands: it paints ${name}`, async ({ page }) => {
      const words = 'some words of a long paragraph '.repeat(12);
      await open(page, between(`${words}$${tex}$ ${words}`));
      await expect(page.locator('.inlay-math-inline .katex')).toHaveCount(1);
      const stray = await page.evaluate(() => {
        const formula = document.querySelector('.inlay-math-inline');
        const editor = document.querySelector('.ProseMirror')?.getBoundingClientRect();
        if (!formula || !editor) return ['nothing there'];
        const places = [...formula.querySelectorAll('.katex-base'), formula].flatMap((el) => [
          ...el.getClientRects(),
        ]);
        const out: string[] = [];
        for (let y = Math.max(1, editor.top); y < Math.min(innerHeight, editor.bottom); y += 5)
          for (let x = editor.left + 1; x < editor.right; x += 11) {
            if (!formula.contains(document.elementFromPoint(x, y))) continue;
            const own = places.some(
              (box) =>
                x >= box.left - 1 && x <= box.right + 1 && y >= box.top - 1 && y <= box.bottom + 1,
            );
            if (!own) out.push(`${Math.round(x)},${Math.round(y)}`);
          }
        return out;
      });
      expect(stray).toEqual([]);
    });
  }

  test('ordinary formulas are left alone, and long ones still break', async ({ page }) => {
    const long = Array.from({ length: 40 }, (_, i) => `x_{${i}}`).join(' + ');
    const tall =
      '\\int_0^\\infty \\frac{x^2}{y_1}\\,dx, \\smash{\\sum_{i=1}^{n} i}, \\hat{\\mathbf{X}}';
    await open(page, between(`Text $E = mc^2$ and $${tall}$ and $${long}$ end.`));
    await expect(page.locator('.inlay-math-inline .katex')).toHaveCount(3);
    await expect(page.locator('.inlay-math-bounded')).toHaveCount(0);
    const rows = await page
      .locator('.inlay-math-inline')
      .last()
      .evaluate((el) => {
        const tops = [...el.querySelectorAll('.katex-base')].map(
          (b) => b.getBoundingClientRect().top,
        );
        return new Set(tops.map(Math.round)).size;
      });
    expect(rows).toBeGreaterThan(1);
  });
});

/**
 * A preview shows controls, and an assistive tool may give one of them the focus; a click and Tab
 * do not. What is pressed there is not meant for the document around it.
 */
test.describe('With the focus in a preview', () => {
  const block = [
    '<div><input value="v"> <textarea>t</textarea> <input type="checkbox">',
    '<input type="range" min="0" max="9" value="5"> <button type="button">B</button>',
    '<a href="#x">link</a> <select><option>o</option><option>p</option></select>',
    '<details><summary>more</summary>inner</details> <p tabindex="0">text</p></div>',
  ].join('\n');
  // By themselves: each has several places for Tab.
  const dates = '<div><input type="date"> <input type="time"></div>';
  const inside = (page: Page) =>
    page.evaluate(() => {
      const one = document.querySelector('.inlay-island-preview')?.shadowRoot?.activeElement;
      return one
        ? `${one.localName}${one.getAttribute('type') ? `:${one.getAttribute('type')}` : ''}`
        : null;
    });
  /** The caret is in the text, as when somebody has just typed there; then a control has the focus. */
  async function focusOn(page: Page, control: string, card = block): Promise<void> {
    await open(page, between(card));
    await typeAt(page, 'First', '');
    await page.evaluate((selector) => {
      const root = document.querySelector('.inlay-island-preview')?.shadowRoot;
      root?.querySelector<HTMLElement>(selector)?.focus();
    }, control);
    expect(await inside(page)).not.toBeNull();
  }

  for (const control of [
    'input:not([type])',
    'textarea',
    'input[type=checkbox]',
    'input[type=range]',
    'button',
    'a',
    'select',
    'summary',
    'p',
  ]) {
    test(`no key changes the document: ${control}`, async ({ page }) => {
      await focusOn(page, control);
      const state = () =>
        page.evaluate(() => [window.inlayEditor?.getContent(), window.inlayEditor?.isDirty()]);
      for (const key of [
        ...['x', 'ControlOrMeta+a', 'y', 'Backspace', 'Delete', 'ControlOrMeta+b', 'Control+k'],
        ...['Control+h', 'Control+o'],
        ...[
          'Enter',
          'Shift+Enter',
          'Control+Enter',
          ' ',
          'Shift+ControlOrMeta+v',
          'ControlOrMeta+x',
          'ControlOrMeta+v',
          'Escape',
          'z',
        ],
      ]) {
        await page.keyboard.press(key);
        expect(await state(), key).toEqual([between(block), false]);
      }
    });
  }

  test('its controls still work, and Tab leaves it', async ({ page }) => {
    await focusOn(page, 'summary');
    const open = () =>
      page.evaluate(
        () =>
          document.querySelector('.inlay-island-preview')?.shadowRoot?.querySelector('details')
            ?.open,
      );
    await page.keyboard.press('Enter');
    expect(await open()).toBe(true);
    await page.keyboard.press(' ');
    expect(await open()).toBe(false);

    await focusOn(page, 'input[type=range]');
    await page.keyboard.press('ArrowRight');
    expect(
      await page.evaluate(
        () =>
          document
            .querySelector('.inlay-island-preview')
            ?.shadowRoot?.querySelector<HTMLInputElement>('input[type=range]')?.value,
      ),
    ).toBe('6');

    await focusOn(page, 'input:not([type])');
    await page.keyboard.press('Tab');
    expect(await inside(page)).toBe('textarea');
    for (let i = 0; i < 12 && (await inside(page)) !== null; i++) await page.keyboard.press('Tab');
    expect(await inside(page)).toBeNull();
  });

  /** Text can come without a key: from dictation, the character picker, an input method. */
  for (const control of [
    'input:not([type])',
    'textarea',
    'input[type=checkbox]',
    'button',
    'a',
    'select',
    'summary',
    'p',
    'input[type=date]',
    'input[type=time]',
  ]) {
    test(`no text without a key reaches the document: ${control}`, async ({
      page,
      browserName,
    }) => {
      const card = /date|time/.test(control) ? dates : block;
      const text = between(card);
      const state = () =>
        page.evaluate(() => [window.inlayEditor?.getContent(), window.inlayEditor?.isDirty()]);
      await focusOn(page, control, card);
      await page.keyboard.insertText('dictated');
      await page.waitForTimeout(100);
      expect(await state()).toEqual([text, false]);
      if (browserName === 'chromium') {
        await focusOn(page, control, card);
        const cdp = await page.context().newCDPSession(page);
        // Refused is fine as well: there may be nothing to compose in.
        const send = (method: 'Input.imeSetComposition' | 'Input.insertText', value: string) =>
          cdp
            .send(method, { text: value, selectionStart: value.length, selectionEnd: value.length })
            .catch(() => null);
        for (const step of ['い', 'いえ']) await send('Input.imeSetComposition', step);
        await send('Input.insertText', '家');
        await cdp.detach();
        await page.waitForTimeout(100);
        expect(await state()).toEqual([text, false]);
      }
      // The editor takes what is meant for it afterwards.
      await typeAt(page, 'Last', 'Below ');
      await page.keyboard.insertText('dictated ');
      await expect
        .poll(async () => (await state())[0])
        .toBe(text.replace('Last.', 'Below dictated Last.'));
    });
  }

  /** One word of an input method, as the engine does it: Chromium only. */
  async function compose(page: Page): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    for (const text of ['い', 'いえ'])
      await cdp.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    await cdp.send('Input.insertText', { text: '家' });
    await cdp.detach();
    await page.waitForTimeout(100);
  }

  /** The events of one word on the control with the focus, for the engine that cannot do it. */
  async function composeEvents(page: Page): Promise<void> {
    await page.evaluate(() => {
      const field = document.querySelector('.inlay-island-preview')?.shadowRoot?.activeElement;
      const init = { bubbles: true, composed: true, cancelable: true };
      const send = (type: string, data: string) =>
        field?.dispatchEvent(new CompositionEvent(type, { ...init, data }));
      send('compositionstart', '');
      for (const data of ['い', 'いえ', '家']) {
        const inputType = 'insertCompositionText';
        const step = { ...init, cancelable: false, inputType, data, isComposing: true };
        field?.dispatchEvent(new InputEvent('beforeinput', step));
        send('compositionupdate', data);
      }
      send('compositionend', '家');
    });
    await page.waitForTimeout(100);
  }

  interface Selected {
    state: {
      doc: {
        content: { size: number };
        resolve(pos: number): { nodeBefore: Named | null; nodeAfter: Named | null };
      };
      selection: {
        node?: Named;
        $from: { sharedDepth(pos: number): number };
        to: number;
        constructor: { create(doc: unknown, anchor: number, head?: number): unknown };
      };
      tr: { setSelection(selection: unknown): unknown };
    };
    dispatch(tr: unknown): void;
  }
  type Named = { type: { name: string } };

  const pictures = 'Two ![a](assets/a.png)![b](assets/b.png) pictures.';
  /** What is selected in the document while the word is composed elsewhere. */
  const selections: Record<string, (page: Page) => Promise<void>> = {
    'the card': async (page) => {
      await page.locator('.inlay-island-body').click({ position: { x: 3, y: 3 } });
      await expect(page.locator('.inlay-in-place .cm-content')).toBeVisible();
      await page.keyboard.press('Escape');
      const selected = await page.evaluate(() => {
        const view = window.inlayEditor?.wysiwygView as unknown as Selected;
        return view.state.selection.node?.type.name;
      });
      expect(selected).toBeTruthy();
    },
    'two paragraphs': async (page) => {
      await typeAt(page, 'First', '');
      const depth = await page.evaluate(() => {
        const view = window.inlayEditor?.wysiwygView as unknown as Selected;
        const { doc, selection, tr } = view.state;
        // From the first word of the first paragraph into the second.
        view.dispatch(tr.setSelection(selection.constructor.create(doc, 3, 25)));
        const now = view.state.selection;
        return now.$from.sharedDepth(now.to);
      });
      expect(depth).toBe(0);
    },
    'the place between two pictures': async (page) => {
      await typeAt(page, 'First', '');
      const found = await page.evaluate(() => {
        const view = window.inlayEditor?.wysiwygView as unknown as Selected;
        const { doc, selection, tr } = view.state;
        for (let pos = 1; pos < doc.content.size; pos++) {
          const { nodeBefore, nodeAfter } = doc.resolve(pos);
          if (nodeBefore?.type.name !== 'image' || nodeAfter?.type.name !== 'image') continue;
          view.dispatch(tr.setSelection(selection.constructor.create(doc, pos)));
          return true;
        }
        return false;
      });
      expect(found).toBe(true);
    },
  };

  // Composed for real, only the card is lost without the fix; the other two selections come to
  // harm by sent events alone. Those four cases are there all the same: a new Chromium may do for
  // real what the sent events do today. The field takes nothing either: like a typed word, a
  // composed one is refused in a preview (ADR-0053).
  for (const field of ['input:not([type])', 'textarea'])
    for (const [selected, select] of Object.entries(selections))
      for (const [way, word] of Object.entries({ composed: compose, events: composeEvents }))
        test(`words composed in a field leave ${selected} alone: ${field}, ${way}`, async ({
          page,
          browserName,
        }) => {
          test.skip(way === 'composed' && browserName !== 'chromium', 'CDP only');
          const text = `First paragraph.\n\nSecond paragraph.\n\n${pictures}\n\n${block}\n\nLast.\n`;
          await open(page, text);
          await select(page);
          await page.evaluate((selector) => {
            const root = document.querySelector('.inlay-island-preview')?.shadowRoot;
            root?.querySelector<HTMLElement>(selector)?.focus();
          }, field);
          expect(await inside(page)).not.toBeNull();
          const written = () =>
            page.evaluate((selector) => {
              const root = document.querySelector('.inlay-island-preview')?.shadowRoot;
              return root?.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value;
            }, field);
          const before = await written();
          expect(before).toBeTruthy();
          // The first word may only move the selection, and the second act on it.
          for (const count of [1, 2]) {
            await word(page);
            const state = await page.evaluate(() => [
              window.inlayEditor?.getContent(),
              window.inlayEditor?.isDirty(),
            ]);
            expect(state, `after word ${count}`).toEqual([text, false]);
            expect(await written(), `the field after word ${count}`).toBe(before);
          }
        });

  test('words composed beside a preview, or in the source of its card, arrive', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'CDP only');
    const content = () => page.evaluate(() => window.inlayEditor?.getContent());
    await focusOn(page, 'input:not([type])');
    await compose(page);
    await typeAt(page, 'Last', '');
    await compose(page);
    await expect.poll(content).toBe(between(block, '', '家'));
    await page.locator('.inlay-island-body').click({ position: { x: 3, y: 3 } });
    await expect(page.locator('.inlay-in-place .cm-content')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+Home');
    for (let i = 0; i < '<div>'.length; i++) await page.keyboard.press('ArrowRight');
    await compose(page);
    await expect.poll(content).toBe(between(block.replace('<div>', '<div>家'), '', '家'));
  });

  test('undo works there as in the text, from the keyboard and from the menu', async ({ page }) => {
    const content = () => page.evaluate(() => window.inlayEditor?.getContent());
    const menu = (direction: 'undo' | 'redo') =>
      page.evaluate((d) => window.inlayEditor?.stepHistory(d), direction);
    await open(page, between(block));
    await typeAt(page, 'First', 'Above ');
    await expect.poll(content).toBe(between(block, 'Above '));
    await page.evaluate(() =>
      document
        .querySelector('.inlay-island-preview')
        ?.shadowRoot?.querySelector<HTMLElement>('button')
        ?.focus(),
    );
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(content).toBe(between(block));
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect.poll(content).toBe(between(block, 'Above '));
    await menu('undo');
    await expect.poll(content).toBe(between(block));
    await menu('redo');
    await expect.poll(content).toBe(between(block, 'Above '));
    expect(await inside(page)).toBe('button');
  });

  test('a link goes to the host and never replaces the page', async ({ page }) => {
    const links = [
      '<div><a href="https://example.com/a?b=1">out</a> <a href="mailto:a@example.com">mail</a>',
      '<a href="other.md">beside</a> <a href="#x">here</a> <a href="?fixture=x">page</a></div>',
    ].join('\n');
    const left: string[] = [];
    await open(page, between(links));
    page.on('framenavigated', (frame) => left.push(frame.url()));
    const url = page.url();
    for (const way of ['Enter', 'press'])
      for (let i = 0; i < 5; i++) {
        await page.evaluate(
          ([n, press]) => {
            const root = document.querySelector('.inlay-island-preview')?.shadowRoot;
            const link = root?.querySelectorAll('a')[Number(n)];
            link?.focus();
            // As an assistive tool does it.
            if (press) link?.click();
          },
          [i, way === 'press'] as const,
        );
        if (way === 'Enter') await page.keyboard.press('Enter');
      }
    await page.waitForTimeout(200);
    expect(page.url()).toBe(url);
    expect(left).toEqual([]);
    const opened = await page.evaluate(() =>
      window.inlayMockHost?.calls.filter((c) => c.method === 'openExternal').map((c) => c.args[0]),
    );
    const out = ['https://example.com/a?b=1', 'mailto:a@example.com'];
    expect(opened).toEqual([...out, ...out]);
    expect(await page.evaluate(() => window.inlayEditor?.getContent())).toBe(between(links));
  });

  test('the right mouse button on a link opens nothing', async ({ page }) => {
    await open(page, between('<div><a href="https://example.com/">out</a></div>'));
    await page.locator('.inlay-island-preview a').click({ button: 'right' });
    await page.waitForTimeout(200);
    const opened = await page.evaluate(
      () => window.inlayMockHost?.calls.filter((c) => c.method === 'openExternal').length,
    );
    expect(opened).toBe(0);
  });

  test('keys nobody has thought of are cancelled', async ({ page }) => {
    await focusOn(page, 'button');
    const passed = await page.evaluate(() => {
      const button = document
        .querySelector('.inlay-island-preview')
        ?.shadowRoot?.querySelector('button');
      const press = (init: KeyboardEventInit) =>
        button?.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            composed: true,
            cancelable: true,
            ...init,
          }),
        );
      const keys: Record<string, KeyboardEventInit> = {
        'a letter of two code points': { key: 'e\u0301' },
        'paste with Option': { key: '◊', code: 'KeyV', metaKey: true, altKey: true },
        'no name': { key: 'Unidentified' },
        'an accent': { key: 'Dead' },
        'a key of the future': { key: 'Compose' },
        'paste on a Cyrillic keyboard': { key: 'м', code: 'KeyV', metaKey: true },
        'paste where V is in another place': { key: 'v', code: 'Period', metaKey: true },
        // These have to pass.
        'Save As': { key: 'Í', code: 'KeyS', metaKey: true, altKey: true, shiftKey: true },
        'Hide Others': { key: '˙', code: 'KeyH', metaKey: true, altKey: true },
        'Save on a Cyrillic keyboard': { key: 'ы', code: 'KeyS', metaKey: true },
        'Settings on a Cyrillic keyboard': { key: 'б', code: 'Comma', metaKey: true },
        'Undo on a Cyrillic keyboard': { key: 'я', code: 'KeyZ', metaKey: true },
      };
      return Object.keys(keys).filter((name) => press(keys[name] ?? {}));
    });
    expect(passed).toEqual([
      'Save As',
      'Hide Others',
      'Save on a Cyrillic keyboard',
      'Settings on a Cyrillic keyboard',
      'Undo on a Cyrillic keyboard',
    ]);
  });

  test('shortcuts of the app get through, and nothing is hidden from assistive tools', async ({
    page,
  }) => {
    await focusOn(page, 'button');
    const cancelled = await page.evaluate(() => {
      const host = document.querySelector('.inlay-island-preview');
      const button = host?.shadowRoot?.querySelector('button');
      const press = (key: string) =>
        !button?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            metaKey: true,
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      return ['s', 'w', 'f', '4', 'c'].filter(press);
    });
    expect(cancelled).toEqual([]);
    const hidden = page.locator('.inlay-island [inert], .inlay-island [aria-hidden="true"]');
    await expect(hidden).toHaveCount(0);
  });
});

/** What is dragged or pasted with the mouse on a card is meant for the document, not for the card. */
test.describe('Dropping and pasting on a card', () => {
  const block = '<div><p>some text</p> <button type="button">B</button> <input value="v"></div>';
  const send = (page: Page, type: 'drop' | 'paste', target: string) =>
    page.evaluate(
      ([kind, selector]) => {
        const host = document.querySelector('.inlay-island-preview');
        const at = host?.shadowRoot?.querySelector(selector) ?? host;
        const box = at?.getBoundingClientRect();
        if (!at || !box) throw new Error('nothing there');
        const data = new DataTransfer();
        data.setData('text/plain', 'Arrived');
        const init = { bubbles: true, composed: true, cancelable: true };
        const place = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
        if (kind === 'paste')
          at.dispatchEvent(new ClipboardEvent('paste', { ...init, clipboardData: data }));
        else
          for (const step of ['dragenter', 'dragover', 'drop'])
            at.dispatchEvent(new DragEvent(step, { ...init, ...place, dataTransfer: data }));
      },
      [type, target] as const,
    );
  const content = (page: Page) => page.evaluate(() => window.inlayEditor?.getContent() ?? '');

  for (const target of ['p', 'button', 'input']) {
    test(`text dropped on it lands in the document: ${target}`, async ({ page }) => {
      await open(page, between(block));
      await send(page, 'drop', target);
      await expect.poll(() => content(page)).toContain('Arrived');
      // Beside the card, whose own bytes stay.
      expect(await content(page)).toContain(block);
    });
  }

  test('a paste that reaches it while the text has the focus is for the document', async ({
    page,
  }) => {
    await open(page, between(block));
    await typeAt(page, 'First', '');
    await send(page, 'paste', 'p');
    await expect.poll(() => content(page)).toContain('Arrived');
    expect(await content(page)).toContain(block);
  });
});

test.describe('Hostile markup in a card', () => {
  test('what is typed beside it is saved', async ({ page }) => {
    await open(page);
    const before = (await page.evaluate(() => window.inlayEditor?.getContent())) ?? '';
    await typeAt(page, 'First paragraph', 'Typed ');
    const after = () => page.evaluate(() => window.inlayEditor?.getContent());
    await expect.poll(after, { timeout: 3_000 }).toMatch(/^.*Typed .*$/m);
    // One place differs and nothing else.
    expect((await after())?.replace('Typed ', '')).toBe(before);
    expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(true);
  });

  test('no name in it reaches the page', async ({ page }) => {
    await open(page);
    const seen = await look(page);
    expect(seen.replaced).toEqual([]);
    expect(seen.globals).toEqual([]);
  });

  test('nothing in it paints outside its card', async ({ page }) => {
    await open(page, part('Places'));
    // Every card's title and every paragraph, heading and list marker of the text is on top where
    // it stands. Something laid over it would be what the point hits.
    const covered = await page.evaluate(() => {
      const own = '.inlay-island-kind, .ProseMirror > p, .ProseMirror > h1, .ProseMirror > h2';
      const out: string[] = [];
      for (const el of Document.prototype.querySelectorAll.call(document, own)) {
        el.scrollIntoView({ block: 'center' });
        const box = el.getBoundingClientRect();
        const at = Document.prototype.elementFromPoint.call(
          document,
          box.x + Math.min(8, box.width / 2),
          box.y + box.height / 2,
        );
        if (!at || !(el.contains(at) || at.contains(el)))
          out.push(el.textContent?.slice(0, 30) ?? '');
      }
      return out;
    });
    expect(covered).toEqual([]);
  });

  test("the page's styles do not reach into it, nor the other way round", async ({ page }) => {
    await open(page, part('Looks'));
    const styles = await page.evaluate(() => {
      const inside: Element[] = [];
      for (const body of Document.prototype.querySelectorAll.call(document, '.inlay-island-body'))
        for (const root of [body, ...[...body.children].map((el) => el.shadowRoot)])
          inside.push(...(root?.querySelectorAll('.inlay-island-header, .cm-editor') ?? []));
      const editor = Document.prototype.querySelector.call(document, '.ProseMirror');
      return {
        inside: inside.map((el) => getComputedStyle(el).display),
        editor: editor ? getComputedStyle(editor).visibility : null,
        body: getComputedStyle(document.body).display,
      };
    });
    expect(styles).toEqual({ inside: ['block', 'block'], editor: 'visible', body: 'block' });
  });

  test('it asks for nothing outside the document folder and nothing the policy refuses', async ({
    page,
  }) => {
    const asked = await open(page, part('Addresses'));
    const seen = await look(page);
    expect(asked.filter((url) => url.includes('example.com'))).toEqual([]);
    expect(seen.violations).toBe(0);
  });

  test('no script in it runs, and the file keeps its bytes', async ({ page }) => {
    await open(page);
    expect((await look(page)).hostile).toBeUndefined();
    expect(await page.evaluate(() => window.inlayEditor?.getContent())).toBe(corpus);
    expect(await page.evaluate(() => window.inlayEditor?.isDirty())).toBe(false);
  });

  test('an ordinary drawing is painted with its own colours', async ({ page }) => {
    await open(page, part('What has to keep working'));
    const drawing = page.locator('.inlay-island-body svg[role="img"]');
    await expect(drawing).toBeVisible();
    // The left end of the gradient is teal and the right end is gold; without it both are black.
    const shot = await drawing.screenshot();
    const [left, right] = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      context?.drawImage(image, 0, 0);
      const at = (x: number) =>
        [...(context?.getImageData(x * image.width, 0.9 * image.height, 1, 1).data ?? [])].slice(
          0,
          3,
        );
      return [at(0.03), at(0.97)];
    }, shot.toString('base64'));
    expect(left?.[2]).toBeGreaterThan((left?.[0] ?? 255) + 50);
    expect(right?.[0]).toBeGreaterThan((right?.[2] ?? 255) + 50);
  });

  test('a card that is nested too deeply shows its preview or says why not', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const depth = 6_000;
    const block = `<div>\n${'<b>'.repeat(depth)}deep${'</b>'.repeat(depth)}\n</div>`;
    await open(page, between(block));
    const card = page.locator('.inlay-island');
    // How deep is too deep depends on the engine: the preview is there, or the card says why not.
    await expect(card).toContainText('deep');
    if ((await card.locator('.inlay-island-source').count()) > 0) {
      // First, because the line is cut off at its end; and still there after a look at the source.
      const note = /^Its preview cannot be shown/;
      await expect(card.locator('.inlay-island-meta')).toHaveText(note);
      await card.locator('.inlay-island-body').click();
      await expect(card.locator('.inlay-in-place .cm-content')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(card.locator('.inlay-island-source')).toBeVisible();
      await expect(card.locator('.inlay-island-meta')).toHaveText(note);
    }
    expect(errors).toEqual([]);
    await typeAt(page, 'First', 'Above ');
    const content = () => page.evaluate(() => window.inlayEditor?.getContent());
    await expect.poll(content).toBe(between(block, 'Above '));
  });

  test('many pictures that do not load are measured together', async ({ page }) => {
    const count = 300;
    const picture = '<img src="assets/missing.png" alt="x" style="position: absolute; top: 0">';
    await page.addInitScript(() => {
      const own = Element.prototype.getBoundingClientRect;
      const w = window as unknown as { measured: number };
      w.measured = 0;
      Element.prototype.getBoundingClientRect = function () {
        w.measured++;
        return own.call(this);
      };
    });
    await open(page, between(`<div>${picture.repeat(count)}</div>`));
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document
              .querySelector('.inlay-island-preview')
              ?.shadowRoot?.querySelectorAll('span[role=img]').length,
        ),
      )
      .toBe(count);
    await page.waitForTimeout(200);
    const measured = await page.evaluate(
      () => (window as unknown as { measured: number }).measured,
    );
    // Once for each picture would be 90,000.
    expect(measured).toBeLessThan(count * 40);
  });

  // Engines differ: WebKit shows a question mark for such a picture and not its text.
  for (const [name, block] of [
    ['in the flow', '<div><img src="assets/missing.png" alt="Fork me"> on a page</div>'],
    [
      'positioned, with nothing else',
      '<div><img src="assets/missing.png" alt="Fork me" style="position: absolute; top: 0; right: 0"></div>',
    ],
    [
      'in a link',
      '<p align="right"><a href="#x"><img src="assets/missing.png" alt="Fork me"></a></p>',
    ],
  ] as const) {
    test(`the text of a picture that does not load is shown: ${name}`, async ({ page }) => {
      await open(page, between(block));
      const text = page.locator('.inlay-island-preview').getByText('Fork me');
      await expect(text).toBeVisible({ timeout: 3_000 });
      // Inside the frame, which cuts off what is not.
      const inside = await text.evaluate((el) => {
        const host = (el.getRootNode() as ShadowRoot).host.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return (
          box.top >= host.top - 1 && box.bottom <= host.bottom + 1 && box.right <= host.right + 1
        );
      });
      expect(inside).toBe(true);
      expect(await page.evaluate(() => window.inlayEditor?.getContent())).toBe(between(block));
    });
  }

  test('the page stays where it is when a card at its end is measured again', async ({ page }) => {
    const block =
      '<div><img src="assets/sample.svg" alt="r" width="300" height="380" style="position: absolute; top: 0; left: 0"></div>';
    await open(page, `${'Text.\n\n'.repeat(60)}${block}\n`);
    const at = await page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>('.inlay-wysiwyg');
      const picture = document
        .querySelector('.inlay-island-preview')
        ?.shadowRoot?.querySelector('img');
      if (!scroller || !picture) return null;
      scroller.scrollTop = scroller.scrollHeight;
      const before = scroller.scrollTop;
      // What the browser sends when a picture has arrived.
      picture.dispatchEvent(new Event('load'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { before, after: scroller.scrollTop };
    });
    expect(at?.before).toBeGreaterThan(500);
    expect(at?.after).toBe(at?.before);
  });

  test('line ends in the source of a card are no line breaks', async ({ page }) => {
    const heights = [];
    for (const block of [
      '<div>\n<b>one</b>\n<i>two</i>\n</div>',
      '<div><b>one</b> <i>two</i></div>',
    ]) {
      await open(page, between(block));
      heights.push((await page.locator('.inlay-island-preview').boundingBox())?.height);
    }
    expect(heights[0]).toBeGreaterThan(0);
    expect(heights[0]).toBe(heights[1]);
  });

  // Nothing in the flow gives such a card a height, and a picture has none until it has loaded.
  for (const [name, block, size] of [
    [
      'a ribbon in the corner',
      '<a href="https://example.com/">\n<img src="assets/sample.svg" alt="r" style="position: absolute; top: 0; right: 0">\n</a>',
      60,
    ],
    [
      'a badge at the bottom',
      '<div><span style="position: absolute; bottom: 0; left: 0; height: 60px; width: 90px; background: teal">b</span></div>',
      60,
    ],
    [
      'a badge at a distance from the top',
      '<div><span style="position: absolute; top: 30px; left: 0; height: 40px; width: 90px; background: teal">b</span></div>',
      70,
    ],
    [
      'a badge at a distance from the bottom',
      '<div><span style="position: absolute; bottom: 10px; left: 0; height: 40px; width: 90px; background: teal">b</span></div>',
      50,
    ],
    [
      'a picture that does not load',
      '<div><img src="assets/missing.png" alt="Fork me" style="position: absolute; top: 0; right: 0"></div>',
      10,
    ],
    ['nothing to see', '<div></div>', 0],
  ] as const) {
    test(`a card with nothing but ${name} shows what it has`, async ({ page }) => {
      await open(page, between(block));
      const seen = () =>
        page.evaluate(() => {
          const host = Document.prototype.querySelector.call(document, '.inlay-island-preview');
          const one = host?.shadowRoot?.querySelector('img, span')?.getBoundingClientRect();
          const box = host?.getBoundingClientRect();
          if (!box) return null;
          return {
            height: box.height,
            inside: !one || (one.top >= box.top - 1 && one.bottom <= box.bottom + 1),
          };
        });
      if (size > 0)
        await expect
          .poll(async () => (await seen())?.height, { timeout: 3_000 })
          .toBeGreaterThanOrEqual(size);
      expect(await seen()).toMatchObject({ inside: true, ...(size === 0 ? { height: 0 } : {}) });
    });
  }
});
