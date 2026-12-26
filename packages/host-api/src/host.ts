// SPDX-License-Identifier: Apache-2.0
/**
 * The Host boundary: every web ↔ native call goes through this interface.
 * Web code never touches `window.webkit` or hardcodes custom-scheme URLs;
 * the platform adapter (`WebKitHost`, later a Tauri adapter) implements it,
 * and `MockHost` implements it for the browser and tests.
 */
import type { Settings } from './settings.ts';

export type Mode = 'wysiwyg' | 'source' | 'split' | 'read';

/** Line ending styles a document may use. `eol` is the dominant one. */
export type Eol = '\n' | '\r\n' | '\r';

export interface DocumentInfo {
  /** Opaque id assigned by the host; also the host part of the document base URL. */
  docId: string;
  /** Absolute path on disk, or null for an unsaved document. */
  path: string | null;
  /** Losslessly decoded UTF-8 text without BOM. Offsets into it are UTF-16 code units. */
  text: string;
  /** Whether the file started with a UTF-8 BOM (re-added by the host on save). */
  bom: boolean;
  /** Dominant line ending. */
  eol: Eol;
  /** The file carried `com.apple.quarantine` and is not yet trusted: scripts stay off. */
  quarantined: boolean;
  /** Base URL for resolving relative assets; ends with '/'. Never hardcode its scheme. */
  baseURL: string;
  /**
   * Base URL of the app's own files (runtime, bundled libraries); ends with '/'. Another origin
   * than `baseURL`, so that a policy can allow the app without the document's folder (ADR-0046).
   */
  runtimeBaseURL: string;
  /** True when the host cannot write the document back losslessly (e.g. non-UTF-8). */
  readOnly: boolean;
  /** Editing mode the host wants the editor page to start in (`wysiwyg` or `source`); defaults to source. */
  mode?: Mode;
}

export interface HostEvents {
  /** The file changed on disk. The web core decides whether to reload or show a conflict. */
  fileChanged: { path: string };
  /**
   * A write of the document finished (Save, Save As, autosave). `token` names the text that
   * reached the disk: the one the ContentProvider handed out with it, or null when the host
   * wrote its own copy (the text it opened or reloaded). The editor moves its baseline to
   * exactly that text and nothing newer (ADR-0045).
   */
  documentSaved: { path: string | null; token: string | null };
  settingsChanged: Settings;
  /** Native asks the web core to switch mode (menu, shortcut). */
  modeRequested: Mode;
  /** Appearance changed (system or user override). */
  themeChanged: 'light' | 'dark';
}

/** Where the editor is: pushed to the host for Split-mode scroll sync and the pane header. */
export interface EditorPosition {
  /** 1-based source line (remark numbering) at the top of the viewport. */
  line: number;
  /** Cursor, 1-based, in source numbering; column in UTF-16 code units from the line start. */
  cursorLine: number;
  cursorColumn: number;
}

/**
 * The live document text and a token that names it. The token is opaque to the host and
 * unique across page loads; the host returns it in `documentSaved` (ADR-0045).
 */
export interface ProvidedContent {
  text: string;
  token: string;
}

/** Supplies the live document text when the host saves or mirrors. Never a cached copy. */
export type ContentProvider = () => ProvidedContent | Promise<ProvidedContent>;

/**
 * Why WYSIWYG could not confirm that a text reopens as it looked: it parses to something else
 * (`mismatch`), or it could not be checked, which is no better (`unchecked`).
 */
export type UnconfirmedCheck = 'mismatch' | 'unchecked';

export interface Host {
  openDocument(): Promise<DocumentInfo>;
  /** Reads a file relative to the document folder. Rejects on traversal outside it. */
  readFile(relPath: string): Promise<Uint8Array>;
  /** Resolves a document-relative path against the document base URL. */
  resolveAssetURL(relPath: string): string;
  /** Asks the host to save; the host calls the registered ContentProvider for the text. */
  saveDocument(): Promise<void>;
  openExternal(url: string): Promise<void>;
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  /**
   * The editor's view of its own state: the live text differs from the last text it knows
   * was written. A hint; the host decides whether the document is edited (ADR-0045).
   */
  setDirty(dirty: boolean): void;
  requestMode(mode: Mode): void;
  /**
   * A save went through whose text WYSIWYG could not confirm. The page shows the text in Source
   * from here on; the host switches its window along and tells the user why (ADR-0066).
   */
  notifyUnconfirmedSave(check: UnconfirmedCheck): void;
  /** Debounced upstream; tells the host the live content changed (Read view refresh, crash mirror). */
  notifyContentChanged(): void;
  /** Debounced upstream; the editor viewport or cursor moved (source→read scroll sync, ADR-0010). */
  reportPosition(position: EditorPosition): void;
  provideContent(provider: ContentProvider): void;
  on<K extends keyof HostEvents>(event: K, handler: (payload: HostEvents[K]) => void): () => void;
}
