/**
 * The web layer's only view of the desktop shell.
 *
 * `apps/desktop/frontend/bridge.js` defines `window.opubDesktop` inside the Tauri window; a plain
 * browser build has no such object at all, and the desktop build's own bridge is also loaded in a
 * browser preview (where `isDesktop` is false) so the page can say why nothing is native. Both
 * facts are why "the bridge exists" is not the same question as "this is the desktop app": only
 * `isDesktop === true` with the byte commands present switches the editor onto the native path.
 *
 * Nothing here touches the DOM or Tauri APIs directly, so Vitest can drive every branch by
 * assigning a fake object to `globalThis.opubDesktop`.
 */

/** Path plus bytes; the shape `bridge.js` exposes. Kept structural so a fake is trivial to write. */
export interface OpubDesktopBridge {
  /** True inside the Tauri window; false in a browser that merely loaded the bridge script. */
  readonly isDesktop: boolean;
  /** Absolute path of the document the shell opened last, if any. */
  readonly currentPath?: string | null;
  /** Native open dialog. Resolves to the chosen absolute path, or `null` when cancelled. */
  open: () => Promise<string | null>;
  /** Native `.opub` save dialog. Resolves to the chosen path, or `null` when cancelled. */
  saveAs: (suggestedName?: string) => Promise<string | null>;
  /** Bytes of a picked `.opub`. */
  readDocument: (path: string) => Promise<Uint8Array | ArrayBuffer | number[]>;
  /** Writes serialized bytes to a path from `saveAs`. */
  writeDocument: (path: string, bytes: Uint8Array) => Promise<void>;
  /** Native `.pdf` save dialog, for Export PDF. */
  savePdfAs?: (suggestedName?: string) => Promise<string | null>;
  /**
   * Native image save dialog, filtered to `format` (`"png"` or `"jpg"`/`"jpeg"`), for a raster
   * export (#463). Resolves to the chosen path, or `null` when cancelled.
   */
  saveImageAs?: (suggestedName?: string, format?: string) => Promise<string | null>;
  /**
   * Native `.zip` save dialog, for a mail-merge or print-package bundle (#463). Resolves to the
   * chosen path, or `null` when cancelled.
   */
  saveZipAs?: (suggestedName?: string) => Promise<string | null>;
  /**
   * Native `.opub-template` save dialog, for exporting a custom template card (#463). Resolves to
   * the chosen path, or `null` when cancelled.
   */
  saveTemplateAs?: (suggestedName?: string) => Promise<string | null>;
  /**
   * Native `.opub-template` open dialog, for importing a template from disk (#463). Resolves to the
   * chosen path and its bytes, or `null` when cancelled; the bytes arrive in whichever array form
   * the shell's IPC returns, so the caller normalizes them before validation.
   */
  openTemplate?: () => Promise<{
    path: string;
    bytes: Uint8Array | ArrayBuffer | number[];
  } | null>;
  /** Native print trigger. */
  print?: () => Promise<void>;
  /** Registry for `opub://open-path` requests (file association, CLI argument). */
  onOpen?: (callback: (path: string) => void) => () => void;
  /**
   * Records whether the document has unsaved edits (issue #464). The shell keeps the flag so its
   * synchronous `CloseRequested` callback can decide whether closing needs a prompt.
   */
  setDocumentDirty?: (dirty: boolean) => Promise<unknown> | unknown;
  /**
   * Answers a close request the shell refused in order to prompt (issue #464): `"close"` closes
   * the window now (Save succeeded, or the user chose Discard), `"cancel"` keeps it open.
   */
  resolveClose?: (action: "close" | "cancel") => Promise<unknown> | unknown;
  /** Registry for close requests the shell refused (`opub://close-requested`, issue #464). */
  onCloseRequest?: (callback: () => void) => () => void;
  /**
   * Paths the *shell* remembers (issue #478): the bounded list it keeps on disk, already pruned of
   * files that no longer exist. The web layer never builds this list — it can only be read — so a
   * compromised page cannot put an arbitrary path into the recent menu, and anything it shows is
   * still refused by `open_recent_document` unless the shell granted it.
   */
  listRecent?: () => Promise<string[] | null>;
  /**
   * Re-opens a path from the shell's recent list. Resolves to the canonical path when the shell
   * re-authorized it as a regular `.opub` file, and rejects (or resolves `null`) when it did not.
   */
  openRecent?: (path: string) => Promise<string | null>;
  /** Forgets one path in the shell's list (a file that no longer opens). */
  forgetRecent?: (path: string) => Promise<unknown> | unknown;
  /** Empties the shell's list, behind File → Open Recent → Clear. */
  clearRecent?: () => Promise<unknown> | unknown;
}

/** The object under test: whatever the page put on `globalThis.opubDesktop`, unvalidated. */
type BridgeCandidate = Partial<OpubDesktopBridge> & { isDesktop?: unknown };

/**
 * Returns the desktop bridge when this page really is the Tauri window and can move bytes.
 *
 * Returns `null` for a plain browser (no object), for a browser preview that loaded `bridge.js`
 * (`isDesktop === false`), and for a bridge missing the byte commands — in every one of those
 * cases the editor must keep the `<input type="file">` / download path rather than fail at the
 * first click. `isDesktop` is additionally checked because a cancelled dialog resolves to `null`
 * and must not be confused with "no bridge".
 */
export function desktopBridge(): OpubDesktopBridge | null {
  const candidate = (globalThis as { opubDesktop?: unknown }).opubDesktop;
  if (typeof candidate !== "object" || candidate === null) return null;

  const bridge = candidate as BridgeCandidate;
  if (bridge.isDesktop !== true) return null;
  if (
    typeof bridge.open !== "function" ||
    typeof bridge.saveAs !== "function" ||
    typeof bridge.readDocument !== "function" ||
    typeof bridge.writeDocument !== "function"
  ) {
    return null;
  }
  return bridge as OpubDesktopBridge;
}

/**
 * The recent-documents half of the bridge (issue #478), normalized: a shell that predates the
 * protocol yields `null`, and one that has the two read/write calls but not the two forget calls
 * gets no-op wrappers rather than a second shape for callers to branch on.
 *
 * Reading and re-opening are the load-bearing pair; forgetting is bookkeeping, so a build that
 * cannot forget is still a build that can show and open a recent document.
 */
export interface DesktopRecentBridge {
  /** Paths the shell remembers, already pruned of files it could not stat. */
  readonly listRecent: () => Promise<string[] | null>;
  /** Re-authorizes one path; resolves to its canonical form, or `null` when refused. */
  readonly openRecent: (path: string) => Promise<string | null>;
  readonly forgetRecent: (path: string) => Promise<unknown>;
  readonly clearRecent: () => Promise<unknown>;
}

/** `desktopRecentBridge()`, or `null` outside the shell or on a bridge without the protocol. */
export function desktopRecentBridge(): DesktopRecentBridge | null {
  const bridge = desktopBridge();
  if (bridge === null) return null;
  if (typeof bridge.listRecent !== "function" || typeof bridge.openRecent !== "function") {
    return null;
  }
  const forgetRecent = bridge.forgetRecent;
  const clearRecent = bridge.clearRecent;
  return {
    listRecent: bridge.listRecent.bind(bridge),
    openRecent: bridge.openRecent.bind(bridge),
    forgetRecent:
      typeof forgetRecent === "function"
        ? async (path: string) => Promise.resolve(forgetRecent.call(bridge, path))
        : async () => undefined,
    clearRecent:
      typeof clearRecent === "function"
        ? async () => Promise.resolve(clearRecent.call(bridge))
        : async () => undefined,
  };
}

/** Replaces the bridge (tests, or an explicit teardown). `null` restores the browser path. */
export function setDesktopBridgeForTests(bridge: OpubDesktopBridge | null): void {
  (globalThis as { opubDesktop?: unknown }).opubDesktop = bridge ?? undefined;
}

/**
 * Subscribes to "open this path" requests the shell raises for a `.opub` it was handed — an
 * Explorer double-click on an associated file, a command-line argument, or the cold-start queue
 * `take_pending_document` drains. Returns the unsubscribe function.
 *
 * `bridge.js` announces on two channels on purpose (`frontend/bridge.js`: an `onOpen` callback
 * registry *and* a `window` `opub:open-document` event). Exactly one is used here, never both, so
 * a single hand-off cannot open the same file twice:
 *
 *   - the bridge is present → `onOpen`, which also replays the last path for a listener that
 *     attaches after the shell already announced one (cold start);
 *   - the bridge is not there yet (it is a separate `<script type="module">` appended after the app
 *     bundle, and `boot()` may not have run) → the DOM event, which reaches a listener attached
 *     before the announce.
 *
 * A path that is not a non-empty string is dropped, so a malformed payload cannot reach the reader.
 * `bus` exists so a Node test can pass an `EventTarget`; a browser uses `window`.
 */
export function watchDesktopOpenRequests(
  handler: (path: string) => void,
  bus: EventTarget | undefined = (globalThis as { window?: EventTarget }).window,
): () => void {
  const bridge = desktopBridge();
  if (bridge !== null && typeof bridge.onOpen === "function") {
    return bridge.onOpen((path) => {
      if (isOpenablePath(path)) handler(path);
    });
  }

  if (bus === undefined) return () => {};
  const onEvent = (event: Event) => {
    const path = (event as CustomEvent<{ path?: unknown }>).detail?.path;
    if (isOpenablePath(path)) handler(path);
  };
  bus.addEventListener("opub:open-document", onEvent);
  return () => bus.removeEventListener("opub:open-document", onEvent);
}

/** The shell's payload is untrusted: only a non-blank string can name a file. */
function isOpenablePath(path: unknown): path is string {
  return typeof path === "string" && path.trim().length > 0;
}

/**
 * Subscribes to close requests the shell refused because the document has unsaved edits
 * (issue #464). Returns the unsubscribe function.
 *
 * The shell cannot ask a question from inside the platform's `CloseRequested` callback, so it
 * refuses the close and emits `opub://close-requested`; `bridge.js` forwards it to
 * `onCloseRequest`, which is the only channel used here — no second, parallel subscription.
 * Outside the shell, or with a bridge that predates #464, this is inert: a browser closes a tab
 * through `beforeunload`, and a desktop build without the command simply keeps its old behaviour.
 */
export function watchDesktopCloseRequests(handler: () => void): () => void {
  const bridge = desktopBridge();
  if (bridge === null || typeof bridge.onCloseRequest !== "function") return () => {};
  return bridge.onCloseRequest(handler);
}

/**
 * Last segment of an absolute path — `C:\docs\Q3.opub` and `/docs/Q3.opub` both give `Q3.opub`.
 * Used only for dialog copy, never to build a save path, so a Windows backslash needs no
 * special casing beyond splitting on both separators.
 */
export function fileNameFromPath(path: string): string {
  const name = path.split(/[\\/]/).pop()?.trim() ?? "";
  return name === "" ? path : name;
}
