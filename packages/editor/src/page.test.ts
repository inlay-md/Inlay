// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The save baseline of the editor page (ADR-0045): the host names the text it wrote by
 * the token the page handed out with it, and the page moves its baseline only to that text.
 * `MockHost` plays native: `requestContent()` is a pull (a save or the mirror),
 * `simulateSaved(token)` is a finished write.
 */
import { MockHost, resolveSettings } from '@inlay-md/host-api';
import { afterEach, describe, expect, it } from 'vitest';
import { createSourceEditor, type SourceEditor, type SourceEditorOptions } from './editor.ts';
import {
  createEditorPage,
  type EditorPageOptions,
  exceedsSafetyNet,
  safetyNetFor,
} from './page.ts';
import type { EditorApi, LoadInfo } from './types.ts';
import type { WysiwygEditor, WysiwygEditorOptions } from './wysiwyg/editor.ts';
import type { LoadStats } from './wysiwyg/loader.ts';
import { installDomShims } from './wysiwyg/test-dom.ts';

installDomShims();

const OPENED = 'one\ntwo\n';

async function open(text = OPENED): Promise<{ host: MockHost; page: EditorApi }> {
  const parent = document.createElement('div');
  document.body.append(parent);
  const host = new MockHost({ text });
  const page = await createEditorPage({ parent, host, doc: await host.openDocument() });
  return { host, page };
}

const type = (page: EditorApi, insert: string) =>
  page.view.dispatch({ changes: { from: 0, insert } });
const takeBack = (page: EditorApi, length: number) =>
  page.view.dispatch({ changes: { from: 0, to: length } });
const announced = (host: MockHost) =>
  host.calls.filter((c) => c.method === 'setDirty').map((c) => c.args[0]);

afterEach(() => {
  document.body.replaceChildren();
});

describe('editor page save baseline', () => {
  it('hands out the live text with a token; the same text keeps its token', async () => {
    const { host, page } = await open();
    const first = await host.requestContent();
    expect(first.text).toBe(OPENED);
    expect((await host.requestContent()).token).toBe(first.token);
    type(page, 'x');
    const second = await host.requestContent();
    expect(second.text).toBe(`x${OPENED}`);
    expect(second.token).not.toBe(first.token);
  });

  it('tokens of two page loads never collide', async () => {
    const a = await open();
    const b = await open();
    expect((await a.host.requestContent()).token).not.toBe((await b.host.requestContent()).token);
  });

  it('an autosave moves the baseline and later edits are announced again (C1)', async () => {
    const { host, page } = await open();
    type(page, 'a');
    expect(announced(host)).toEqual([true]);
    const mirror = await host.requestContent();
    host.simulateSaved(mirror.token);
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).toEqual([true, false]);
    type(page, 'b');
    expect(page.isDirty()).toBe(true);
    expect(announced(host)).toEqual([true, false, true]);
  });

  it('typing between the save pull and documentSaved stays dirty and is announced (C2)', async () => {
    const { host, page } = await open();
    type(page, 'a');
    const pulled = await host.requestContent();
    type(page, 'b');
    host.simulateSaved(pulled.token);
    expect(page.isDirty()).toBe(true);
    // The host cleared its own change count when it wrote; it must hear that the editor is ahead.
    expect(announced(host)).toEqual([true, true]);
    // The baseline is exactly the text that was written.
    takeBack(page, 1);
    expect(page.getContent()).toBe(pulled.text);
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).toEqual([true, true, false]);
  });

  it('edit, autosave, undo: the disk holds the edit, so the opened text is dirty (C2)', async () => {
    const { host, page } = await open();
    type(page, 'a');
    host.simulateSaved((await host.requestContent()).token);
    takeBack(page, 1);
    expect(page.getContent()).toBe(OPENED);
    expect(page.isDirty()).toBe(true);
    expect(announced(host)).toEqual([true, false, true]);
  });

  it('a mirror pull during a slow save does not bless text that was never written (C2)', async () => {
    const { host, page } = await open();
    type(page, 'a');
    const saving = await host.requestContent();
    type(page, 'b');
    const mirror = await host.requestContent();
    expect(mirror.token).not.toBe(saving.token);
    host.simulateSaved(saving.token);
    expect(page.isDirty()).toBe(true);
    expect(announced(host).at(-1)).toBe(true);
    // The host heard "dirty", so it saves again; that save names the later text and settles it.
    host.simulateSaved(mirror.token);
    expect(page.isDirty()).toBe(false);
    expect(announced(host).at(-1)).toBe(false);
    takeBack(page, 1);
    expect(page.getContent()).toBe(saving.text);
    expect(page.isDirty()).toBe(true);
  });

  it('a save confirmed out of order never moves the baseline back', async () => {
    const { host, page } = await open();
    type(page, 'a');
    const older = await host.requestContent();
    type(page, 'b');
    const newer = await host.requestContent();
    host.simulateSaved(newer.token);
    expect(page.isDirty()).toBe(false);
    // The older token is gone with the newer save: the page can no longer name its text.
    host.simulateSaved(older.token);
    expect(page.isDirty()).toBe(true);
    expect(announced(host).at(-1)).toBe(true);
  });

  it('a token this page did not hand out leaves the document dirty', async () => {
    const { host, page } = await open();
    host.simulateSaved('another-page-1');
    expect(page.isDirty()).toBe(true);
    expect(announced(host)).toEqual([true]);
    // The next save the page can name settles it.
    await host.saveDocument();
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).toEqual([true, false]);
  });

  it('a save without a token wrote the text the page opened', async () => {
    const { host, page } = await open();
    host.simulateSaved(null);
    expect(page.isDirty()).toBe(false);
    type(page, 'a');
    host.simulateSaved(null);
    expect(page.isDirty()).toBe(true);
    expect(announced(host).at(-1)).toBe(true);
  });

  it('keeps a bounded number of unconfirmed texts', async () => {
    const { host, page } = await open();
    type(page, '0');
    const first = await host.requestContent();
    for (let i = 1; i <= 40; i++) {
      type(page, String(i % 10));
      await host.requestContent();
    }
    // The first text fell out of the window: a save that names it is one the page cannot verify.
    host.simulateSaved(first.token);
    expect(page.isDirty()).toBe(true);
  });

  it('a reload from disk resets the baseline to the reloaded text', async () => {
    const { host, page } = await open();
    type(page, 'a');
    const stale = await host.requestContent();
    host.simulateFileChanged('fresh\n');
    await expect.poll(() => page.getContent()).toBe('fresh\n');
    expect(page.isDirty()).toBe(false);
    // A write of the text from before the reload is not this text.
    host.simulateSaved(stale.token);
    expect(page.isDirty()).toBe(true);
  });
});

/**
 * A stand-in for the WYSIWYG editor (Milkdown does not run under jsdom): a second text
 * editor that reports itself as WYSIWYG. `distort` plays an editor whose text is not the
 * text it was given; `gate` holds its creation, as the real bundle's download does.
 */
function standInWysiwyg(distort: (text: string) => string = (t) => t, gate?: Promise<void>) {
  return async (o: WysiwygEditorOptions): Promise<WysiwygEditor> => {
    await gate;
    const inner = createSourceEditor(o);
    return {
      ...inner,
      kind: 'wysiwyg',
      getContent: () => distort(inner.getContent()),
      provideContent: () => distort(inner.provideContent()),
      stats: null,
      verified: () => Promise.resolve(),
    } as unknown as WysiwygEditor;
  };
}

function lyingSource(o: SourceEditorOptions): SourceEditor {
  const inner = createSourceEditor(o);
  return {
    ...inner,
    getContent: () => `${inner.getContent()}x`,
    provideContent: () => `${inner.provideContent()}x`,
  };
}

async function openWith(
  options: Partial<EditorPageOptions> & { hostMode?: 'wysiwyg' | 'source' },
): Promise<{ host: MockHost; page: EditorApi }> {
  const parent = document.createElement('div');
  document.body.append(parent);
  const { hostMode, ...rest } = options;
  const host = new MockHost({ text: OPENED, ...(hostMode ? { mode: hostMode } : {}) });
  const page = await createEditorPage({ parent, host, doc: await host.openDocument(), ...rest });
  return { host, page };
}

const modeRequests = (host: MockHost) =>
  host.calls.filter((c) => c.method === 'requestMode').map((c) => c.args[0]);

// The host believes the page: text that is not on disk is an unsaved change and gets written
// (ADR-0045). So the page checks its own premise, that an editor returns the text it was given.
describe('editor page refuses an editor that does not hold the text it was given', () => {
  it('WYSIWYG at open: the document opens in Source and the host is told', async () => {
    const { host, page } = await openWith({
      hostMode: 'wysiwyg',
      editors: { wysiwyg: standInWysiwyg((t) => t + t) },
    });
    expect(page.mode).toBe('source');
    expect(modeRequests(host)).toEqual(['source']);
    expect(page.getContent()).toBe(OPENED);
    expect((await host.requestContent()).text).toBe(OPENED);
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).toEqual([]);
    expect(document.querySelector('.inlay-safety-banner')?.textContent).toContain('Source');
  });

  it('WYSIWYG on a switch: the page stays in Source with the text untouched', async () => {
    const { host, page } = await openWith({ editors: { wysiwyg: standInWysiwyg((t) => `${t}!`) } });
    type(page, 'a');
    page.setMode('wysiwyg');
    await expect.poll(() => modeRequests(host)).toEqual(['source']);
    expect(page.mode).toBe('source');
    expect(page.getContent()).toBe(`a${OPENED}`);
    expect((await host.requestContent()).text).toBe(`a${OPENED}`);
  });

  it('WYSIWYG after a reload from disk: the page falls back to Source', async () => {
    // Faithful for the opened text, not for the reloaded one.
    const { host, page } = await openWith({
      hostMode: 'wysiwyg',
      editors: { wysiwyg: standInWysiwyg((t) => (t.startsWith('bad') ? `${t}${t}` : t)) },
    });
    expect(page.mode).toBe('wysiwyg');
    host.simulateFileChanged('bad\n');
    await expect.poll(() => page.mode).toBe('source');
    expect(page.getContent()).toBe('bad\n');
    expect((await host.requestContent()).text).toBe('bad\n');
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).not.toContain(true);
  });

  it('Source: the page hands out nothing and the document is read-only', async () => {
    const { host, page } = await openWith({ editors: { source: lyingSource } });
    await expect(host.requestContent()).rejects.toThrow(/faithful/);
    expect(page.view.state.readOnly).toBe(true);
    expect(announced(host)).toEqual([]);
  });

  it('a faithful stand-in switches as usual', async () => {
    const { host, page } = await openWith({ editors: { wysiwyg: standInWysiwyg() } });
    type(page, 'a');
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe(`a${OPENED}`);
    expect(modeRequests(host)).toEqual([]);
  });
});

describe('editor page: a reload from disk during the first switch to WYSIWYG (C11)', () => {
  it('the reloaded text is handed over, not the text from before the wait', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { host, page } = await openWith({
      editors: { wysiwyg: standInWysiwyg(undefined, gate) },
    });
    page.setMode('wysiwyg');
    // Another application writes the file while the WYSIWYG bundle is loading.
    host.simulateFileChanged('fresh\n');
    await expect.poll(() => page.getContent()).toBe('fresh\n');
    release();
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe('fresh\n');
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).not.toContain(true);
    expect((await host.requestContent()).text).toBe('fresh\n');
  });
});

// The page remembers nothing about what an editor "was loaded with": the editor that is left
// keeps being typed in, so only its content says whether it already holds a text.
describe('editor page: a round trip that ends at an earlier text', () => {
  it('edit in WYSIWYG, take it back in Source, switch to WYSIWYG', async () => {
    const { host, page } = await openWith({ editors: { wysiwyg: standInWysiwyg() } });
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    page.wysiwygView?.dispatch({ changes: { from: 0, insert: 'x' } } as never);
    page.setMode('source');
    await expect.poll(() => page.mode).toBe('source');
    expect(page.getContent()).toBe(`x${OPENED}`);
    takeBack(page, 1);
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe(OPENED);
    expect(modeRequests(host)).toEqual([]);
    expect(document.querySelector('.inlay-safety-banner')).toBeNull();
    expect(page.isDirty()).toBe(false);
  });

  it('edit in Source, take it back in WYSIWYG, switch to Source', async () => {
    const { host, page } = await openWith({ editors: { wysiwyg: standInWysiwyg() } });
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    page.setMode('source');
    await expect.poll(() => page.mode).toBe('source');
    type(page, 'x');
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe(`x${OPENED}`);
    page.wysiwygView?.dispatch({ changes: { from: 0, to: 1 } } as never);
    page.setMode('source');
    await expect.poll(() => page.mode).toBe('source');
    expect(page.getContent()).toBe(OPENED);
    expect(modeRequests(host)).toEqual([]);
    expect(page.isDirty()).toBe(false);
  });
});

// C11: a mode switch waits for the WYSIWYG bundle the first time. Requests that arrive
// meanwhile are queued, the last one wins, and the bundle is mounted once.
describe('editor page: mode requests during the first WYSIWYG load (C11)', () => {
  function held() {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let created = 0;
    const inner = standInWysiwyg(undefined, gate);
    const wysiwyg = (o: WysiwygEditorOptions) => {
      created += 1;
      return inner(o);
    };
    return { wysiwyg, release, created: () => created };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('overlapping requests mount WYSIWYG once', async () => {
    const h = held();
    const { page } = await openWith({ editors: { wysiwyg: h.wysiwyg } });
    page.setMode('wysiwyg');
    page.setMode('source');
    page.setMode('wysiwyg');
    h.release();
    await expect.poll(() => page.mode).toBe('wysiwyg');
    await settled();
    expect(h.created()).toBe(1);
  });

  it('the last requested mode wins, with the live text', async () => {
    const h = held();
    const { host, page } = await openWith({ editors: { wysiwyg: h.wysiwyg } });
    page.setMode('wysiwyg');
    type(page, 'a');
    page.setMode('source');
    h.release();
    await settled();
    await settled();
    expect(page.mode).toBe('source');
    expect(page.getContent()).toBe(`a${OPENED}`);
    expect((await host.requestContent()).text).toBe(`a${OPENED}`);
    expect(modeRequests(host)).toEqual([]);
  });

  it('typing in Source while WYSIWYG loads is carried over once', async () => {
    const h = held();
    const { page } = await openWith({ editors: { wysiwyg: h.wysiwyg } });
    page.setMode('wysiwyg');
    type(page, 'a');
    type(page, 'b');
    h.release();
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe(`ba${OPENED}`);
  });

  it('a request from the host while the page is still opening in WYSIWYG is kept', async () => {
    const h = held();
    const parent = document.createElement('div');
    document.body.append(parent);
    const host = new MockHost({ text: OPENED, mode: 'wysiwyg' });
    const opening = createEditorPage({
      parent,
      host,
      doc: await host.openDocument(),
      editors: { wysiwyg: h.wysiwyg },
    });
    host.events.emit('modeRequested', 'source');
    h.release();
    const page = await opening;
    await settled();
    expect(page.mode).toBe('source');
    expect(page.getContent()).toBe(OPENED);
  });

  it('a failed WYSIWYG load can be tried again', async () => {
    let attempts = 0;
    const inner = standInWysiwyg();
    const wysiwyg = (o: WysiwygEditorOptions) => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error('bundle did not load')) : inner(o);
    };
    const { host, page } = await openWith({ editors: { wysiwyg } });
    page.setMode('wysiwyg');
    await expect.poll(() => modeRequests(host)).toEqual(['source']);
    expect(page.mode).toBe('source');
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(attempts).toBe(2);
  });
});

// C14: the net is about showing a large document in WYSIWYG, however it gets there.
describe('large-document safety net', () => {
  const net = { lines: 5, bytes: 1000 };
  const LARGE = 'l\n'.repeat(10);
  const banner = () => document.querySelector('.inlay-safety-banner');
  const anyway = () => banner()?.querySelector('button')?.click();

  async function openNetted(text: string, hostMode: 'source' | 'wysiwyg', gate?: Promise<void>) {
    const parent = document.createElement('div');
    document.body.append(parent);
    let created = 0;
    const standIn = standInWysiwyg(undefined, gate);
    const host = new MockHost({ text, mode: hostMode });
    const page = await createEditorPage({
      parent,
      host,
      doc: await host.openDocument(),
      safetyNet: net,
      editors: {
        wysiwyg: (o) => {
          created += 1;
          return standIn(o);
        },
      },
    });
    return { host, page, created: () => created };
  }

  it('counts bytes as the file has them, not UTF-16 units', () => {
    const limit = { lines: 100, bytes: 10 };
    expect(exceedsSafetyNet('a'.repeat(10), limit)).toBe(false);
    expect(exceedsSafetyNet('ệ'.repeat(3), limit)).toBe(false); // 9 bytes
    expect(exceedsSafetyNet('ệ'.repeat(4), limit)).toBe(true); // 12 bytes, 4 units
    expect(exceedsSafetyNet('é'.repeat(6), limit)).toBe(true); // 12 bytes, 6 units
    expect(exceedsSafetyNet('😀'.repeat(2), limit)).toBe(false); // 8 bytes
    expect(exceedsSafetyNet('😀'.repeat(3), limit)).toBe(true); // 12 bytes, 6 units
  });

  it('takes the line limit from the settings and ignores a value that is no limit', () => {
    const lines = (value: number) =>
      safetyNetFor(resolveSettings({ editor: { largeDocumentSourceFallbackLines: value } })).lines;
    expect(lines(200)).toBe(200);
    expect(lines(0)).toBe(50_000);
    expect(lines(-1)).toBe(50_000);
  });

  it('a mode request stays in Source, tells the host and offers the way in', async () => {
    const { host, page, created } = await openNetted(LARGE, 'source');
    expect(banner()).toBeNull();
    host.events.emit('modeRequested', 'wysiwyg');
    await expect.poll(() => modeRequests(host)).toEqual(['source']);
    expect(page.mode).toBe('source');
    expect(created(), 'WYSIWYG is not even loaded').toBe(0);
    expect(banner()?.textContent).toContain('Large document');

    // The user insists: this document goes to WYSIWYG, and later switches do not ask again.
    anyway();
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe(LARGE);
    page.setMode('source');
    await expect.poll(() => page.mode).toBe('source');
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(banner()).toBeNull();
    expect(modeRequests(host)).toEqual(['source', 'wysiwyg']);
  });

  it('goes by the live text, not by the text that was opened', async () => {
    const { host, page } = await openNetted('small\n', 'source');
    type(page, LARGE);
    page.setMode('wysiwyg');
    await expect.poll(() => modeRequests(host)).toEqual(['source']);
    expect(page.mode).toBe('source');
    expect(page.getContent()).toBe(`${LARGE}small\n`);
    expect(page.isDirty()).toBe(true);
  });

  it('a reload from disk that makes the document large leaves WYSIWYG', async () => {
    const { host, page } = await openNetted('small\n', 'wysiwyg');
    expect(page.mode).toBe('wysiwyg');
    host.simulateFileChanged(LARGE);
    await expect.poll(() => page.mode).toBe('source');
    expect(page.getContent()).toBe(LARGE);
    expect(page.isDirty()).toBe(false);
    expect(announced(host)).not.toContain(true);
    expect(modeRequests(host)).toEqual(['source']);
    expect(banner()?.textContent).toContain('Large document');
    anyway();
    await expect.poll(() => page.mode).toBe('wysiwyg');
    // Accepted for this document: the next reload does not take it away again.
    host.simulateFileChanged(`${LARGE}more\n`);
    await expect.poll(() => page.getContent()).toBe(`${LARGE}more\n`);
    expect(page.mode).toBe('wysiwyg');
  });

  it('the notice goes when it is no longer true', async () => {
    const { host, page } = await openNetted(LARGE, 'wysiwyg');
    expect(page.mode).toBe('source');
    expect(banner()).not.toBeNull();
    // Cut down by the user, then shown in WYSIWYG through the toolbar.
    takeBack(page, LARGE.length - 2);
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(banner()).toBeNull();
    // Replaced by a small version on disk.
    host.simulateFileChanged(LARGE);
    await expect.poll(() => page.mode).toBe('source');
    expect(banner()).not.toBeNull();
    host.simulateFileChanged('small\n');
    await expect.poll(() => page.getContent()).toBe('small\n');
    expect(banner()).toBeNull();
  });

  it('a reload during the first WYSIWYG load counts too', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { host, page } = await openNetted('small\n', 'source', gate);
    page.setMode('wysiwyg');
    host.simulateFileChanged(LARGE);
    await expect.poll(() => page.getContent()).toBe(LARGE);
    release();
    await expect.poll(() => modeRequests(host)).toEqual(['source']);
    expect(page.mode).toBe('source');
    expect(page.getContent()).toBe(LARGE);
  });
});

// MH-36: WYSIWYG is a bundle that has to load and a third-party editor that has to start. A
// document must open without it.
describe('editor page: WYSIWYG does not load', () => {
  /** As the real one: it mounts its container first and may fail after that. */
  function failing(times: number) {
    let attempts = 0;
    const inner = standInWysiwyg();
    return async (o: WysiwygEditorOptions) => {
      attempts += 1;
      if (attempts > times) return inner(o);
      const container = document.createElement('div');
      container.className = 'inlay-wysiwyg';
      o.parent.append(container);
      throw new Error('no input-rule plugin');
    };
  }
  const notice = () => document.querySelector('.inlay-safety-banner')?.textContent ?? '';

  it('at open: the document opens in Source with a notice and can be tried again', async () => {
    const { host, page } = await openWith({
      hostMode: 'wysiwyg',
      editors: { wysiwyg: failing(1) },
    });
    expect(page.mode).toBe('source');
    expect(page.getContent()).toBe(OPENED);
    expect((await host.requestContent()).text).toBe(OPENED);
    expect(modeRequests(host)).toEqual(['source']);
    expect(announced(host)).toEqual([]);
    expect(notice()).toContain('could not be loaded');
    expect(document.querySelector('.inlay-wysiwyg'), 'nothing half-mounted is left').toBeNull();
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(page.getContent()).toBe(OPENED);
    expect(notice()).toBe('');
  });

  it('on a switch: the notice says why Source stays', async () => {
    const { host, page } = await openWith({ editors: { wysiwyg: failing(1) } });
    type(page, 'a');
    page.setMode('wysiwyg');
    await expect.poll(() => modeRequests(host)).toEqual(['source']);
    expect(page.getContent()).toBe(`a${OPENED}`);
    expect(page.isDirty()).toBe(true);
    expect(notice()).toContain('could not be loaded');
    expect(document.querySelector('.inlay-wysiwyg')).toBeNull();
  });
});

// MH-32: a save always goes through. When the splice cannot confirm that the text will reopen as
// it looked, the page says so once the text is on disk, and shows the text itself.
describe('editor page: a save WYSIWYG could not confirm', () => {
  type Check = LoadStats['splice']['check'];

  /** WYSIWYG whose latest splice has the verdict `state.check`; a load makes it clean, as the real one. */
  function judged(state: { check: Check; loads: number }) {
    return async (o: WysiwygEditorOptions): Promise<WysiwygEditor> => {
      const inner = createSourceEditor(o);
      return {
        ...inner,
        kind: 'wysiwyg',
        load(info: LoadInfo, clean: boolean) {
          inner.load(info, clean);
          state.check = 'clean';
          state.loads += 1;
        },
        get stats() {
          return { splice: { check: state.check, repaired: 0, mismatches: 0, unchecked: 0 } };
        },
        verified: () => Promise.resolve(),
      } as unknown as WysiwygEditor;
    };
  }
  const notices = (host: MockHost) =>
    host.calls.filter((c) => c.method === 'notifyUnconfirmedSave').map((c) => c.args[0]);
  const typeInWysiwyg = (page: EditorApi, insert: string) =>
    page.wysiwygView?.dispatch({ changes: { from: 0, insert } } as never);
  async function openJudged() {
    const state = { check: 'clean' as Check, loads: 0 };
    const opened = await openWith({ hostMode: 'wysiwyg', editors: { wysiwyg: judged(state) } });
    expect(opened.page.mode).toBe('wysiwyg');
    return { ...opened, state };
  }

  for (const check of ['mismatch', 'unchecked'] as const) {
    it(`${check}: the save goes through, then Source shows the text and the host is told`, async () => {
      const { host, page, state } = await openJudged();
      typeInWysiwyg(page, 'a');
      state.check = check;
      await host.saveDocument();
      expect(host.lastSavedText, 'never refused').toBe(`a${OPENED}`);
      await expect.poll(() => page.mode).toBe('source');
      expect(notices(host)).toEqual([check]);
      expect(page.getContent()).toBe(`a${OPENED}`);
      expect(page.isDirty()).toBe(false);
    });
  }

  it('says it once, not for every save while the user goes on in Source', async () => {
    const { host, page, state } = await openJudged();
    typeInWysiwyg(page, 'a');
    state.check = 'mismatch';
    host.simulateSaved((await host.requestContent()).token); // an autosave
    await expect.poll(() => page.mode).toBe('source');
    for (const more of ['b', 'c']) {
      type(page, more);
      host.simulateSaved((await host.requestContent()).token);
    }
    expect(notices(host)).toEqual(['mismatch']);
    expect(page.mode).toBe('source');
  });

  it('going back to WYSIWYG loads the text, although the editor would hand out the same', async () => {
    const { host, page, state } = await openJudged();
    typeInWysiwyg(page, 'a');
    state.check = 'mismatch';
    await host.saveDocument();
    await expect.poll(() => page.mode).toBe('source');
    const loads = state.loads;
    page.setMode('wysiwyg');
    await expect.poll(() => page.mode).toBe('wysiwyg');
    expect(state.loads, 'what it showed was not confirmed').toBe(loads + 1);
    // It is a new occurrence only when a new edit makes it one.
    await host.saveDocument();
    expect(page.mode).toBe('wysiwyg');
    typeInWysiwyg(page, 'b');
    state.check = 'unchecked';
    await host.saveDocument();
    await expect.poll(() => page.mode).toBe('source');
    expect(notices(host)).toEqual(['mismatch', 'unchecked']);
  });

  it('the verdict belongs to the text that was saved, not to what is typed since', async () => {
    const { host, page, state } = await openJudged();
    typeInWysiwyg(page, 'a');
    state.check = 'mismatch';
    const saving = await host.requestContent();
    typeInWysiwyg(page, 'b');
    state.check = 'verified';
    host.simulateSaved(saving.token);
    await expect.poll(() => page.mode).toBe('source');
    expect(notices(host)).toEqual(['mismatch']);
    expect(page.getContent(), 'nothing typed is lost').toBe(`ba${OPENED}`);
    expect(page.isDirty()).toBe(true);
  });

  /** An input method at work somewhere inside the WYSIWYG editor; the events bubble as in a browser. */
  function inputMethod(page: EditorApi, inBlock = false) {
    const dom = (page.wysiwygView as unknown as { dom: HTMLElement }).dom;
    // A code block or an island is an editor of its own: ProseMirror does not see it compose.
    const target = inBlock ? dom.appendChild(document.createElement('div')) : dom;
    const send = (type: string) => target.dispatchEvent(new Event(type, { bubbles: true }));
    return { start: () => send('compositionstart'), end: () => send('compositionend') };
  }
  const pause = () => new Promise((resolve) => setTimeout(resolve, 30));

  for (const inBlock of [false, true]) {
    it(`waits for an input method to finish the word${inBlock ? ' in a code block' : ''}`, async () => {
      const { host, page, state } = await openJudged();
      typeInWysiwyg(page, 'a');
      state.check = 'mismatch';
      const ime = inputMethod(page, inBlock);
      ime.start();
      host.simulateSaved((await host.requestContent()).token);
      host.simulateSaved((await host.requestContent()).token);
      await pause();
      expect(page.mode, 'the word is still being built').toBe('wysiwyg');
      // It commits one word and begins the next at once.
      ime.end();
      ime.start();
      await pause();
      expect(page.mode, 'and so is the next one').toBe('wysiwyg');
      expect(notices(host)).toEqual([]);
      ime.end();
      await expect.poll(() => page.mode).toBe('source');
      expect(notices(host), 'once, however many saves there were').toEqual(['mismatch']);
    });
  }

  it.fails('a confirmed save ends the wait: that is the text on disk now', async () => {
    const { host, page, state } = await openJudged();
    typeInWysiwyg(page, 'a');
    state.check = 'mismatch';
    const ime = inputMethod(page);
    ime.start();
    host.simulateSaved((await host.requestContent()).token);
    typeInWysiwyg(page, 'b');
    state.check = 'verified';
    host.simulateSaved((await host.requestContent()).token);
    ime.end();
    await pause();
    expect(page.mode).toBe('wysiwyg');
    expect(notices(host)).toEqual([]);
  });

  it('leaving the editor ends a composition too', async () => {
    const { host, page, state } = await openJudged();
    typeInWysiwyg(page, 'a');
    state.check = 'mismatch';
    inputMethod(page).start();
    host.simulateSaved((await host.requestContent()).token);
    await pause();
    expect(page.mode).toBe('wysiwyg');
    const dom = (page.wysiwygView as unknown as { dom: HTMLElement }).dom;
    dom.dispatchEvent(new Event('focusout', { bubbles: true }));
    await expect.poll(() => page.mode).toBe('source');
    expect(notices(host)).toEqual(['mismatch']);
  });

  it('a reload from disk ends the wait: that text is gone', async () => {
    const { host, page, state } = await openJudged();
    typeInWysiwyg(page, 'a');
    state.check = 'mismatch';
    const ime = inputMethod(page);
    ime.start();
    host.simulateSaved((await host.requestContent()).token);
    host.simulateFileChanged('fresh\n');
    await expect.poll(() => page.getContent()).toBe('fresh\n');
    ime.end();
    await pause();
    expect(page.mode).toBe('wysiwyg');
    expect(notices(host)).toEqual([]);
    // And the next occurrence is noticed again.
    typeInWysiwyg(page, 'b');
    state.check = 'unchecked';
    await host.saveDocument();
    await expect.poll(() => page.mode).toBe('source');
    expect(notices(host)).toEqual(['unchecked']);
  });

  it('a confirmed save, and one from Source, say nothing', async () => {
    const { host, page, state } = await openJudged();
    for (const check of ['clean', 'verified', 'repaired'] as const) {
      typeInWysiwyg(page, 'a');
      state.check = check;
      await host.saveDocument();
      expect(page.mode).toBe('wysiwyg');
    }
    // Pulled as a mirror, never written: nothing to say yet.
    state.check = 'mismatch';
    typeInWysiwyg(page, 'b');
    await host.requestContent();
    expect(page.mode).toBe('wysiwyg');
    expect(notices(host)).toEqual([]);
  });
});
