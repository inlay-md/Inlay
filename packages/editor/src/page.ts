// SPDX-License-Identifier: Apache-2.0
/**
 * The editor page hosts both editing modes in one webview (ADR-0033): Source mode
 * (CodeMirror) and WYSIWYG (Crepe). Native switches them with `modeRequested`;
 * the page hands the live text from one editor to the other and maps the caret by
 * UTF-16 index and the viewport by source line. The page owns the save baseline:
 * `savedText` is what the host last opened or wrote, each editor only compares
 * its own document against the baseline it was given. Every text handed to the
 * host carries a token, and the baseline moves only to the text whose token a
 * `documentSaved` names (ADR-0045).
 */
import {
  DEFAULT_SETTINGS,
  type DocumentInfo,
  type Host,
  type Mode,
  type Settings,
  type UnconfirmedCheck,
} from '@inlay-md/host-api';
import { createSourceEditor, type SourceEditor, type SourceEditorOptions } from './editor.ts';
import { applyTheme } from './theme.ts';
import type { EditorApi, EditorMode, LoadInfo, ModeEditor } from './types.ts';
import type { WysiwygEditor, WysiwygEditorOptions } from './wysiwyg/editor.ts';

export const EDITOR_VERSION = '0.2.0-m3';

export interface EditorPageOptions {
  parent: HTMLElement;
  host: Host;
  doc: DocumentInfo;
  theme?: 'light' | 'dark' | 'system';
  /** Overrides the mode the document info asks for (browser `?mode=`). */
  mode?: EditorMode;
  /** Large-document safety net (ADR-0016): above either limit WYSIWYG is shown only on request. */
  safetyNet?: SafetyNet;
  /** Test seam: stand-ins for the editors the page creates. */
  editors?: {
    source?: (o: SourceEditorOptions) => SourceEditor;
    wysiwyg?: (o: WysiwygEditorOptions) => Promise<WysiwygEditor>;
  };
}

export interface SafetyNet {
  lines: number;
  /** Size in the file, UTF-8. */
  bytes: number;
}

/** ~50k lines / 5 MB (ADR-0016); the 10k-line fixture stays well below. */
export const DEFAULT_SAFETY_NET: SafetyNet = {
  lines: DEFAULT_SETTINGS.editor.largeDocumentSourceFallbackLines,
  bytes: 5 * 1024 * 1024,
};

/** The net with the user's line limit; a value that is no limit (0, negative) leaves the default. */
export function safetyNetFor(settings: Settings): SafetyNet {
  const lines = settings.editor.largeDocumentSourceFallbackLines;
  return lines > 0 ? { ...DEFAULT_SAFETY_NET, lines } : DEFAULT_SAFETY_NET;
}

export function exceedsSafetyNet(text: string, net: SafetyNet): boolean {
  // A UTF-16 unit is one to three bytes of UTF-8, so most texts need no byte count.
  if (text.length > net.bytes) return true;
  let lines = 1;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || (c === 13 && text.charCodeAt(i + 1) !== 10)) lines++;
    // Each half of a surrogate pair counts two of the pair's four bytes.
    bytes += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 2 : 3;
    if (lines > net.lines || bytes > net.bytes) return true;
  }
  return false;
}

/**
 * How many handed-out texts the page remembers while the host has not named a newer
 * one as saved. The host holds two at most (its mirror and a write under way); a save
 * that names a text older than this window is treated as unknown, which errs to dirty.
 */
export const MAX_HANDED_OUT = 4;

/** Tokens must not repeat across page loads: a write begun before a reload may finish after it. */
function pageLoadId(): string {
  const words = crypto.getRandomValues(new Uint32Array(2));
  return Array.from(words, (word) => word.toString(16).padStart(8, '0')).join('');
}

export function editorModeFor(mode: Mode | undefined): EditorMode {
  return mode === 'wysiwyg' ? 'wysiwyg' : 'source';
}

const hideSafetyBanner = (parent: HTMLElement): void =>
  parent.querySelector('.inlay-safety-banner')?.remove();

/** A notice above the editor; with `onSwitch` it offers the way into WYSIWYG (the safety net). */
function showSafetyBanner(parent: HTMLElement, message: string, onSwitch?: () => void): void {
  hideSafetyBanner(parent);
  const banner = document.createElement('div');
  banner.className = 'inlay-safety-banner';
  banner.setAttribute('role', 'status');
  const text = document.createElement('span');
  text.textContent = message;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Open in WYSIWYG anyway';
  button.addEventListener('click', () => {
    banner.remove();
    onSwitch?.();
  });
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'inlay-safety-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.textContent = '×';
  dismiss.addEventListener('click', () => banner.remove());
  if (onSwitch) banner.append(text, button, dismiss);
  else banner.append(text, dismiss);
  parent.prepend(banner);
}

export async function createEditorPage(o: EditorPageOptions): Promise<EditorApi> {
  const started = performance.now();
  const { host } = o;
  let doc = o.doc;
  /** The text known to be on disk; null when a save named a text this page cannot identify. */
  let savedText: string | null = doc.text;
  const tokenPrefix = pageLoadId();
  let tokenCount = 0;
  /** Texts handed to the host by token, oldest first, from the last one named as saved onward. */
  const handedOut = new Map<string, { text: string; doubt: UnconfirmedCheck | null }>();
  let lastHandedOut: { token: string; text: string; editor: ModeEditor | null } | null = null;
  /** Source itself did not return the text it was given: the page hands out nothing (ADR-0045). */
  let refused = false;
  let mode: EditorMode = o.mode ?? editorModeFor(doc.mode);
  let dirty = false;
  /** While a save is being applied the page announces the outcome once, itself. */
  let applyingSave = false;
  const net = o.safetyNet ?? DEFAULT_SAFETY_NET;
  /** The user took the way in for this document; the net does not ask again. */
  let netWaived = false;
  // Safety net: a very large document is shown in Source with a one-click way into WYSIWYG,
  // whether it is opened that way, switched to or grows on disk (C14).
  const tooLarge = (text: string) => !netWaived && exceedsSafetyNet(text, net);
  const netted = mode === 'wysiwyg' && tooLarge(doc.text);
  if (netted) mode = 'source';

  const info = (): LoadInfo => ({ text: doc.text, eol: doc.eol, readOnly: doc.readOnly });

  const onDirty = (editor: () => ModeEditor | null) => (next: boolean) => {
    if (editor() !== active()) return;
    if (next !== dirty) {
      dirty = next;
      if (!applyingSave) host.setDirty(dirty);
    }
  };

  let wysiwyg: WysiwygEditor | null = null;
  let wysiwygLoading: Promise<WysiwygEditor> | null = null;
  const source: SourceEditor = (o.editors?.source ?? createSourceEditor)({
    parent: o.parent,
    host,
    doc: mode === 'source' ? info() : { text: '', eol: doc.eol, readOnly: doc.readOnly },
    onDirty: onDirty(() => source),
  });
  const active = (): ModeEditor => (mode === 'wysiwyg' && wysiwyg ? wysiwyg : source);

  applyTheme(o.theme ?? 'system');

  const ensureWysiwyg = (): Promise<WysiwygEditor> => {
    if (wysiwyg) return Promise.resolve(wysiwyg);
    // One load at a time (C11): a second caller waits for the first, it does not mount a second editor.
    wysiwygLoading ??= (async () => {
      try {
        // Milkdown, Vue and the block model load only when WYSIWYG is shown; Source stays light.
        const createWysiwygEditor =
          o.editors?.wysiwyg ?? (await import('./wysiwyg/editor.ts')).createWysiwygEditor;
        // The document may be reloaded while the editor is being created; whoever shows the
        // editor hands it the text of that moment (`handOver` goes by the editor's content).
        const given = info();
        const created = await createWysiwygEditor({
          parent: o.parent,
          host,
          doc: given,
          onDirty: onDirty(() => wysiwyg),
        });
        created.setClean(given.text === savedText);
        wysiwyg = created;
        return created;
      } catch (error) {
        // It mounts its container before it can fail.
        for (const left of o.parent.querySelectorAll(':scope > .inlay-wysiwyg')) left.remove();
        throw error;
      } finally {
        // A failed load may be tried again.
        wysiwygLoading = null;
      }
    })();
    return wysiwygLoading;
  };

  /**
   * Puts `text` into an editor unless it already holds it, and fixes its clean baseline.
   * "Already holds it" is decided by the editor's content, never by what the page remembers
   * loading: the editor that was left has been typed in since. `force` loads regardless (a
   * reload from disk may change the line ending or the read-only state with the same text).
   * False when the editor does not return the text it was given: the host takes what the page
   * hands out for the user's text and writes it (ADR-0045), so such an editor must not be shown.
   */
  const handOver = (to: ModeEditor, text: string, force = false): boolean => {
    if (force || to.getContent() !== text) {
      to.load({ text, eol: doc.eol, readOnly: doc.readOnly }, text === savedText);
      // The editor's own snapshot of what it handed out is gone with the load.
      if (lastHandedOut?.editor === to) lastHandedOut = { ...lastHandedOut, editor: null };
    } else {
      to.setClean(text === savedText);
    }
    return to.getContent() === text;
  };

  const UNFAITHFUL_WYSIWYG =
    'This document cannot be shown in WYSIWYG without changing it: opened in Source mode.';

  /** Source is the editor of last resort. If even it alters the text, nothing is handed out. */
  const refuseSource = () => {
    refused = true;
    source.load({ text: doc.text, eol: doc.eol, readOnly: true }, true);
    showSafetyBanner(o.parent, 'This document cannot be edited without changing it: read-only.');
  };

  const sayUnfaithful = () => showSafetyBanner(o.parent, UNFAITHFUL_WYSIWYG);
  const sayNotLoaded = () =>
    showSafetyBanner(o.parent, 'The WYSIWYG editor could not be loaded: opened in Source mode.');
  const sayTooLarge = () =>
    showSafetyBanner(o.parent, 'Large document: opened in Source mode to stay responsive.', () => {
      netWaived = true;
      host.requestMode('wysiwyg');
      requestSwitch('wysiwyg');
    });

  /**
   * WYSIWYG must not show `text` (it did not return it unchanged, or it is too large) or did not
   * load: Source takes the document, the host is told and the notice says why.
   */
  const fallBackToSource = (text: string, say: () => void) => {
    wysiwyg?.show(false);
    mode = 'source';
    host.requestMode('source');
    say();
    // A forced load: after a reload the line ending may have changed with the same text.
    if (!handOver(source, text, true)) refuseSource();
    source.show(true);
  };

  /** The verdict on the text WYSIWYG hands out now, when it could not confirm it (ADR-0052). */
  const doubtOf = (editor: ModeEditor): UnconfirmedCheck | null => {
    const check = editor === wysiwyg ? wysiwyg.stats?.splice.check : undefined;
    return check === 'mismatch' || check === 'unchecked' ? check : null;
  };

  /** A saved text WYSIWYG could not confirm, not acted on yet because a word is being composed. */
  let doubtOnDisk: UnconfirmedCheck | null = null;
  /**
   * An input method is building a word somewhere in WYSIWYG. Not `view.composing`: a code block or
   * an island is an editor of its own, and ProseMirror does not see it compose. The events bubble.
   */
  let isComposing = false;
  o.parent.addEventListener('compositionstart', () => {
    isComposing = true;
  });
  for (const type of ['compositionend', 'focusout'])
    o.parent.addEventListener(type, () => {
      isComposing = false;
      // The editor takes the word in first; and the next word may begin at once.
      setTimeout(showWhatWasSaved);
    });

  /**
   * A text went to disk that may not reopen as WYSIWYG showed it (ADR-0066). The save stands; what
   * is shown from now on is the text itself. Not in the middle of a composition: taking the editor
   * away would break the word.
   */
  function showWhatWasSaved(): void {
    if (doubtOnDisk === null || isComposing) return;
    const doubt = doubtOnDisk;
    doubtOnDisk = null;
    if (mode !== 'wysiwyg') return;
    host.notifyUnconfirmedSave(doubt);
    requestSwitch('source');
  }

  /** The mode asked for last and not served yet; requests are served one at a time (C11). */
  let wanted: EditorMode | null = null;
  let switching = false;

  /** One switch, start to end. Only `serveSwitches` calls it, so two never overlap. */
  const switchTo = async (next: EditorMode) => {
    if (next === mode) return;
    if (next === 'wysiwyg' && tooLarge(active().getContent())) {
      host.requestMode('source');
      sayTooLarge();
      return;
    }
    const to: ModeEditor = next === 'wysiwyg' ? await ensureWysiwyg() : source;
    // Everything is read only now, after the wait: meanwhile the user may have typed, the document
    // may have been reloaded from disk, and another mode may have been asked for (C11).
    const from = active();
    if (from === to) return;
    if (wanted !== null && wanted !== next) {
      // Superseded while WYSIWYG was loading: the newer request is served next.
      to.show(false);
      return;
    }
    const text = from.getContent();
    const caret = from.getCaretIndex();
    const topLine = from.getPosition().line;
    // Once more: the document may have grown while WYSIWYG was loading.
    const grown = to.kind === 'wysiwyg' && tooLarge(text);
    // What WYSIWYG showed when it could not confirm its text is not what the text says: load it anew,
    // although the editor would hand out the same.
    if (grown || !handOver(to, text, doubtOf(to) !== null)) {
      // The outgoing editor keeps the document; the host's toolbar follows.
      to.show(false);
      host.requestMode(from.kind);
      if (grown) sayTooLarge();
      else if (to.kind === 'wysiwyg') sayUnfaithful();
      return;
    }
    // A notice said why the other editor was showing.
    hideSafetyBanner(o.parent);
    from.show(false);
    to.show(true);
    mode = next;
    to.scrollToSourceLine(topLine);
    to.setCaretIndex(caret);
    to.focus();
    const nextDirty = to.isDirty();
    if (nextDirty !== dirty) {
      dirty = nextDirty;
      host.setDirty(dirty);
    }
    host.reportPosition(to.getPosition());
  };

  // The host counts the page as behind from a reload until the page opens the document again
  // (ADR-0045), so a reload asked for while WYSIWYG is still loading is kept, not dropped.
  let booting = true;
  let reloadAsked = false;
  host.on('fileChanged', () => {
    if (booting) reloadAsked = true;
    else reloadFromHost();
  });

  // Mode requests are queued and the latest one wins (C11). The first switch to WYSIWYG waits for
  // its bundle; a request that arrives meanwhile must not start a second load, must not be lost,
  // and must not be answered from the state before the wait. Requests during boot wait for it.
  const serveSwitches = async () => {
    if (switching || booting) return;
    switching = true;
    try {
      while (wanted !== null) {
        const next = wanted;
        wanted = null;
        try {
          await switchTo(next);
        } catch (error) {
          // WYSIWYG did not load: the shown editor keeps the document and the host's toolbar follows.
          console.error('inlay editor: mode switch failed', error);
          host.requestMode(mode);
          if (next === 'wysiwyg') sayNotLoaded();
        }
      }
    } finally {
      switching = false;
    }
  };
  const requestSwitch = (next: EditorMode) => {
    wanted = next;
    void serveSwitches();
  };
  host.on('modeRequested', (requested) => {
    if (requested === 'read') return;
    requestSwitch(editorModeFor(requested));
  });

  if (mode === 'wysiwyg') {
    source.show(false);
    // A document must open without WYSIWYG: a failure here must not end the page's boot (MH-36).
    const opened = await ensureWysiwyg().catch((error: unknown) => {
      console.error('inlay editor: WYSIWYG did not load', error);
      return null;
    });
    if (!opened) fallBackToSource(doc.text, sayNotLoaded);
    else if (!handOver(opened, doc.text)) fallBackToSource(doc.text, sayUnfaithful);
  } else if (source.getContent() !== doc.text) {
    refuseSource();
  }
  if (netted) {
    host.requestMode('source');
    sayTooLarge();
  }

  host.provideContent(() => {
    if (refused) throw new Error('the editor does not hold the document faithfully');
    const editor = active();
    const text = editor.provideContent();
    // The same text keeps its token, so a save pull right after a mirror pull names one text.
    const doubt = doubtOf(editor);
    if (lastHandedOut?.text === text && handedOut.has(lastHandedOut.token)) {
      handedOut.set(lastHandedOut.token, { text, doubt });
      lastHandedOut = { ...lastHandedOut, editor };
      return { text, token: lastHandedOut.token };
    }
    tokenCount += 1;
    const token = `${tokenPrefix}-${tokenCount}`;
    handedOut.set(token, { text, doubt });
    for (const oldest of handedOut.keys()) {
      if (handedOut.size <= MAX_HANDED_OUT) break;
      handedOut.delete(oldest);
    }
    lastHandedOut = { token, text, editor };
    return { text, token };
  });

  // A write finished. The host is clean as of the text the token names, which may be older
  // than the live text (typing during the save, a mirror pull during a slow save).
  host.on('documentSaved', ({ token }) => {
    const editor = active();
    // Without a token the host wrote its own copy: the text this page opened.
    const named = token == null ? undefined : handedOut.get(token);
    const written = token == null ? doc.text : named?.text;
    applyingSave = true;
    if (written === undefined) {
      // Another page load's token, or one that left the window: nothing is known to be on disk.
      savedText = null;
      editor.setClean(false);
    } else {
      savedText = written;
      if (token != null) {
        for (const older of handedOut.keys()) {
          if (older === token) break;
          handedOut.delete(older);
        }
      }
      // The editor kept the document it handed out last; only then is its snapshot the written text.
      if (lastHandedOut?.token === token && lastHandedOut.editor === editor) editor.markSaved();
      else editor.setClean(editor.getContent() === written);
    }
    applyingSave = false;
    dirty = editor.isDirty();
    // Always, not only on a flip: the host cleared its own change count when it wrote.
    host.setDirty(dirty);
    // What counts is the text on disk now: a confirmed save also ends the wait of an earlier one.
    doubtOnDisk = mode === 'wysiwyg' ? (named?.doubt ?? null) : null;
    showWhatWasSaved();
  });

  // The file changed on disk (or was reverted) and the host accepted it: reload the text, keep the viewport.
  function reloadFromHost(): void {
    void host.openDocument().then((next) => {
      doc = next;
      savedText = next.text;
      // Texts from before the reload are another document; a late save that names one is unknown.
      handedOut.clear();
      lastHandedOut = null;
      const line = active().getPosition().line;
      refused = false;
      doubtOnDisk = null; // it was about the text that is gone now
      hideSafetyBanner(o.parent);
      const shown = active();
      if (shown.kind === 'wysiwyg' && tooLarge(next.text)) {
        fallBackToSource(next.text, sayTooLarge);
      } else if (!handOver(shown, next.text, true)) {
        if (shown.kind === 'wysiwyg') fallBackToSource(next.text, sayUnfaithful);
        else refuseSource();
      }
      api.stats.lineCount = lineCount();
      active().scrollToSourceLine(line);
      if (dirty) {
        dirty = false;
        host.setDirty(false);
      }
    });
  }
  host.on('themeChanged', (theme) => applyTheme(theme));
  const lineCount = () =>
    active().kind === 'wysiwyg' && wysiwyg ? wysiwyg.lineCount() : source.lineCount();

  const api: EditorApi = {
    version: EDITOR_VERSION,
    docId: doc.docId,
    get mode() {
      return mode;
    },
    setMode: (next) => requestSwitch(next),
    view: source.view,
    get wysiwygView() {
      return wysiwyg?.view ?? null;
    },
    stats: {
      openMs: 0,
      lineCount: 0,
      get wysiwyg() {
        return wysiwyg?.stats ?? null;
      },
    },
    ready: Promise.resolve(),
    getContent: () => active().getContent(),
    isDirty: () => dirty,
    focus: () => active().focus(),
    stepHistory: (direction) => {
      const root = mode === 'wysiwyg' && wysiwyg ? wysiwyg.view.dom : source.view.contentDOM;
      // An editor inside a block (an island, a code block) has its own history.
      const focused = document.activeElement;
      const target = focused && root.contains(focused) ? focused : root;
      // What the browser sends for its own Undo; both editors answer it from their history.
      target.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: direction === 'undo' ? 'historyUndo' : 'historyRedo',
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    getPosition: () => active().getPosition(),
    scrollToSourceLine: (line) => active().scrollToSourceLine(line),
    setCursorSourceLine: (line) => active().setCursorSourceLine(line),
    setTheme: (theme) => applyTheme(theme),
  };
  api.stats.lineCount = lineCount();
  api.stats.openMs = performance.now() - started;
  window.inlayEditor = api;
  booting = false;
  if (reloadAsked) reloadFromHost();
  void serveSwitches();
  return api;
}
