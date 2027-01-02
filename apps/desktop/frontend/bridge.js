/**
 * Desktop bridge: the only desktop-specific front-end code that exists.
 *
 * the development repository's sync-web mirrors the development repository's dist into the development repository's dist and appends a
 * `<script src="/bridge.js">` tag to the copied `index.html`, so this file runs inside the
 * real application document. Rust knows nothing about documents beyond their path, and
 * everything crossing the boundary is either a path or a command name:
 *
 *   Rust -> web   `opub://open-path` event, payload = absolute path string
 *                 (file association, CLI argument, or the cold-start queue)
 *                 `opub://close-requested` event, no payload: the user tried to close a window
 *                 with unsaved edits and the shell refused it (#464)
 *   web  -> Rust  commands: pick_document, pick_save_path(suggestedName),
 *                 pick_pdf_save_path(suggestedName),
 *                 pick_image_save_path(suggestedName, format),
 *                 pick_zip_save_path(suggestedName),
 *                 pick_template_open, pick_template_save_path(suggestedName),
 *                 read_document(path), read_template(path),
 *                 write_document(raw bytes + x-opub-path header), print_window,
 *                 frontend_ready, take_pending_document, set_document_dirty(dirty),
 *                 resolve_close_request(action), list_recent_documents,
 *                 open_recent_document(path), forget_recent_document(path),
 *                 clear_recent_documents
 *
 * The app receives open requests two ways:
 *   window.addEventListener("opub:open-document", (event) => event.detail.path)
 *   window.opubDesktop.onOpen((path) => ...)
 * Parsing, layout, autosave and PDF output stay in the web layer — this file only forwards.
 *
 * This file also owns the page's view of the Tauri global: it captures `window.__TAURI__` once
 * and replaces the global with a frozen title-only facade, so `core.invoke` is not left lying
 * around for any script that runs after the bridge (#230). See `narrowGlobalTauri`.
 */

const OPEN_PATH_EVENT = "opub://open-path";
/**
 * Fired by Rust when the user tried to close a window whose document has unsaved edits (#464).
 * The shell refused the close; the page raises Save / Discard / Cancel and answers with
 * `resolveClose`.
 */
const CLOSE_REQUESTED_EVENT = "opub://close-requested";
/** Fired when a newer release is published; `event.detail` is `{ version, current_version, notes }`. */
const UPDATE_AVAILABLE_EVENT = "opub:update-available";
/** localStorage key for the user's opt-out. Absent means auto-update is on. */
const UPDATE_ENABLED_KEY = "opub.autoUpdate.enabled";
/** The app dispatches this with `{ version }` when the user closes the update prompt. */
const UPDATE_DISMISSED_EVENT = "opub:update-dismissed";
/** Periodic re-check cadence, measured from the boot check. */
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A window regaining focus may re-check, but no more often than this. */
const UPDATE_FOCUS_FLOOR_MS = 60 * 60 * 1000;
const shell = window.__TAURI__;

/**
 * The one piece of the shell the web app itself uses: `window.getCurrentWindow().setTitle`.
 *
 * `apps/web/src/shell/windowTitle.ts` reads `window.__TAURI__` lazily on every title change, so
 * the global cannot simply be deleted — the editor would lose its native window title. What it
 * can be replaced with is this facade, which forwards `setTitle` to the real API and exposes
 * nothing else.
 */
function titleOnlyShell(full) {
  const windowApi = Object.freeze({
    getCurrentWindow: () => {
      const target = full?.window?.getCurrentWindow?.();
      if (!target || typeof target.setTitle !== "function") return null;
      return Object.freeze({ setTitle: (title) => target.setTitle(title) });
    },
  });
  return Object.freeze({ window: windowApi });
}

/**
 * Replaces the global `window.__TAURI__` with the facade above (#230).
 *
 * `withGlobalTauri: true` in `tauri.conf.json` is what makes the plugin API available to this
 * script at all, but it also leaves `window.__TAURI__.core.invoke` — the whole IPC surface —
 * reachable by any script in the document, even after `window.opubDesktop` is frozen. The bridge
 * captures the full object into `shell` here and then narrows the global to the title call, so a
 * later script that looks for `window.__TAURI__` finds neither `core` nor `event`.
 *
 * Tauri's own bundle ends with `window.__TAURI__ = __TAURI_IIFE__` (a plain assignment in
 * `bundle.global.js`), so the property is writable and this replacement lands. If a future
 * release freezes it, this fails soft: the editor keeps working and the reason is logged. This
 * is defense in depth, not the trust boundary — a page that reaches `__TAURI_INTERNALS__`
 * directly still only gets the commands in the capability grant, and the Rust allowlist is what
 * refuses a path the user never chose.
 */
function narrowGlobalTauri() {
  if (!shell) return false;
  try {
    Object.defineProperty(window, "__TAURI__", {
      value: titleOnlyShell(shell),
      writable: false,
      configurable: false,
      enumerable: false,
    });
    return true;
  } catch (error) {
    console.warn(
      "opubDesktop: window.__TAURI__ is not replaceable in this shell; the full global stays",
      error,
    );
    return false;
  }
}

narrowGlobalTauri();

/** Last path handed to the app, replayed when listeners attach late. */
let lastPath = null;
const openedCallbacks = new Set();
/** Registered `onCloseRequest` listeners. */
const closeCallbacks = new Set();

/** When the current session started; the periodic schedule counts from here, not from midnight. */
let updateBootedAt = null;
/** Completion time of the most recent check (success or failure), in epoch ms. */
let lastUpdateCheckAt = null;
/** Version currently on screen, so a re-check does not re-announce it. */
let announcedUpdateVersion = null;
/** Version the user dismissed, so a re-check stays quiet about it. */
let dismissedUpdateVersion = null;
/** `setTimeout` handle for the next periodic check; null when no check is armed. */
let updateTimer = null;
/** True once `startUpdateWatcher` has run, so boot cannot arm a second chain or focus listener. */
let updateWatching = false;
/** In-flight scheduled check, so a focus event cannot start a second one alongside the timer. */
let updateCheckInFlight = null;

function announce(path) {
  lastPath = path;
  const detail = { path };
  // One throwing listener must not starve the rest: a render error in the app's own open
  // handler would otherwise swallow the event for every other subscriber, including the one
  // that actually opens the document.
  for (const callback of openedCallbacks) {
    try {
      callback(path);
    } catch (error) {
      console.error("opubDesktop: an onOpen listener threw", error);
    }
  }
  window.dispatchEvent(new window.CustomEvent("opub:open-document", { detail }));
}

/** Forwards a path to the app; ignores anything that is not a real path. */
function forwardOpen(path) {
  if (typeof path !== "string" || path.trim().length === 0) return null;
  announce(path);
  return path;
}

/**
 * Tells every `onCloseRequest` listener that the shell refused a close and the page must ask.
 *
 * Same guard as `announce`: one throwing listener must not starve the others, and the app's own
 * handler is the one that raises the dialog.
 */
function announceCloseRequested() {
  for (const callback of closeCallbacks) {
    try {
      callback();
    } catch (error) {
      console.error("opubDesktop: an onCloseRequest listener threw", error);
    }
  }
}

function invoke(command, args, options) {
  if (!shell?.core?.invoke) throw new Error("Tauri IPC is unavailable outside the desktop shell");
  return shell.core.invoke(command, args, options);
}

/**
 * True unless the user turned auto-update off.
 *
 * The opt-out lives in localStorage so it is per-user and survives upgrades without a settings
 * file. Storage can throw in some embedding contexts (private mode, a locked profile); a read
 * failure must not crash boot, so the product default (on) wins.
 */
function updatesEnabled() {
  try {
    const stored = window.localStorage?.getItem(UPDATE_ENABLED_KEY);
    return stored !== "false";
  } catch (error) {
    console.warn("opubDesktop: could not read the auto-update preference", error);
    return true;
  }
}

/** Persists the opt-out. Returns the value it stored, so callers can render the new state. */
function setUpdatesEnabled(enabled) {
  const on = enabled !== false;
  try {
    window.localStorage?.setItem(UPDATE_ENABLED_KEY, on ? "true" : "false");
  } catch (error) {
    console.error("opubDesktop: could not store the auto-update preference", error);
  }
  // Opting out stops the timer outright rather than letting an armed chain wake up and no-op.
  if (on) {
    if (updateWatching) armUpdateTimer();
  } else {
    stopUpdateWatcher();
  }
  return on;
}

/**
 * True when a *scheduled* check is due. Pure: no clock, no storage, no timers, so the policy can
 * be exercised without a webview.
 *
 * `interval` (the 24 h loop) counts from the last check, or from `bootedAt` when this session has
 * not checked yet — anchoring to launch rather than to wall-clock time keeps the first periodic
 * check exactly 24 h after boot and keeps the cadence steady across timezone and DST changes.
 * `focus` is the cheap "user came back to the laptop" path: it may run at any time, but never
 * within `focusFloorMs` of the previous check, because focus events arrive in bursts.
 */
function shouldCheckUpdate(lastCheckAt, now, options = {}) {
  const {
    bootedAt = now,
    enabled = true,
    reason = "interval",
    intervalMs = UPDATE_INTERVAL_MS,
    focusFloorMs = UPDATE_FOCUS_FLOOR_MS,
  } = options ?? {};
  if (!enabled) return false;
  const last = Number.isFinite(lastCheckAt) ? lastCheckAt : null;
  if (reason === "focus") {
    // Unknown last check: a focus is as good a moment as any, and it is rate-limited from then on.
    return last === null || now - last >= focusFloorMs;
  }
  const from = last ?? (Number.isFinite(bootedAt) ? bootedAt : now);
  return now - from >= intervalMs;
}

/**
 * Asks the shell whether a newer release exists. Resolves to null when there is none.
 *
 * The answer is a plain `{ version, current_version, notes }`; the download URL and its
 * signature never leave Rust, so the page cannot redirect the updater at another host.
 */
async function checkForUpdates() {
  const update = await invoke("check_for_updates");
  if (!update || typeof update.version !== "string") return null;
  return update;
}

/**
 * The startup check: honours the stored opt-out and never throws into boot.
 *
 * Checking is not installing. Installing on Windows exits the process so the MSI can replace it,
 * which must never happen behind the user's back while a document may be unsaved — the app's UI
 * decides what to do with `opub:update-available`.
 */
async function announceUpdate() {
  if (!updatesEnabled()) return null;
  try {
    const update = await checkForUpdates();
    if (!update) return null;
    // A long session re-checks the same release every day. Once the user has seen that version —
    // it is on screen, or they dismissed it — repeating the announcement is nagging, not news.
    if (update.version === announcedUpdateVersion || update.version === dismissedUpdateVersion) {
      return update;
    }
    announcedUpdateVersion = update.version;
    window.dispatchEvent(new window.CustomEvent(UPDATE_AVAILABLE_EVENT, { detail: update }));
    return update;
  } catch (error) {
    // Offline, endpoint moved, manifest not published yet: a failed check is not a startup
    // failure, and the user did not ask for this log line to be fatal.
    console.warn("opubDesktop: update check failed", error);
    return null;
  } finally {
    // Record the attempt, not just the success: a dead endpoint reached through focus events
    // would otherwise be retried on every window switch.
    lastUpdateCheckAt = Date.now();
  }
}

/** Remembers that the user closed the prompt for `version`, so re-checks stay quiet about it. */
function dismissUpdate(version) {
  if (typeof version === "string" && version.length > 0) dismissedUpdateVersion = version;
  return dismissedUpdateVersion;
}

/**
 * Downloads and installs the offered update, because the user asked for it (#458).
 *
 * The one call in this file that is not read-only. On Windows the installer replaces the binary
 * by exiting this process, so it is never scheduled, never retried, and never reached from boot:
 * the notice asks first and passes its own unsaved-changes guard before calling this. The answer
 * is the version that was installed, or null when the endpoint no longer offers one.
 */
async function installUpdate() {
  const version = await invoke("install_update");
  return typeof version === "string" && version.length > 0 ? version : null;
}

/**
 * Runs one scheduled check without ever overlapping another.
 *
 * `announceUpdate` already swallows its own failures; this wrapper exists so a rejection from
 * anywhere else in the chain cannot leave `updateCheckInFlight` set and stall every later check.
 */
function runScheduledCheck() {
  if (updateCheckInFlight) return updateCheckInFlight;
  updateCheckInFlight = Promise.resolve()
    .then(() => announceUpdate())
    .catch((error) => {
      console.warn("opubDesktop: scheduled update check failed", error);
      return null;
    })
    .then((update) => {
      updateCheckInFlight = null;
      armUpdateTimer();
      return update;
    });
  return updateCheckInFlight;
}

/** Milliseconds until the next periodic check, counted from the last one (or from launch). */
function nextUpdateDelay(now) {
  const from = lastUpdateCheckAt ?? updateBootedAt ?? now;
  return Math.max(0, from + UPDATE_INTERVAL_MS - now);
}

/**
 * Arms the single pending 24 h check.
 *
 * A `setTimeout` chain rather than `setInterval`: the next delay is computed *after* the previous
 * check settles, so a slow or offline check cannot queue a burst of overlapping requests when the
 * network returns. The timer stops rather than re-arming when the user opts out.
 */
function armUpdateTimer() {
  if (updateTimer !== null) {
    window.clearTimeout?.(updateTimer);
    updateTimer = null;
  }
  if (!updateWatching || !updatesEnabled()) return;
  updateTimer = window.setTimeout(() => {
    updateTimer = null;
    if (!updateWatching || !updatesEnabled()) return;
    runScheduledCheck();
  }, nextUpdateDelay(Date.now()));
}

/** Stops the periodic chain and the focus re-check; called on opt-out and at teardown. */
function stopUpdateWatcher() {
  updateWatching = false;
  if (updateTimer !== null) {
    window.clearTimeout?.(updateTimer);
    updateTimer = null;
  }
}

/**
 * Keeps update checking alive for a session that stays open for days.
 *
 * Called once from `boot` after the startup check. Never awaited by boot: the timers are the
 * only effect, and a scheduling failure must not stop the app from opening documents.
 */
function startUpdateWatcher(options = {}) {
  if (updateWatching) return;
  const bootedAt = Number.isFinite(options.bootedAt) ? options.bootedAt : Date.now();
  updateWatching = true;
  updateBootedAt = bootedAt;
  // The boot check counts as this session's last check, so the first periodic one lands 24 h in.
  if (lastUpdateCheckAt === null) lastUpdateCheckAt = bootedAt;
  if (!updatesEnabled()) {
    updateWatching = false;
    return;
  }

  window.addEventListener("focus", () => {
    if (!updateWatching) return;
    if (updateCheckInFlight) return;
    const due = shouldCheckUpdate(lastUpdateCheckAt, Date.now(), {
      bootedAt: updateBootedAt,
      enabled: updatesEnabled(),
      reason: "focus",
    });
    if (due) runScheduledCheck();
  });
  window.addEventListener(UPDATE_DISMISSED_EVENT, (event) => {
    dismissUpdate(event?.detail?.version);
  });

  armUpdateTimer();
}

function showBrowserNotice() {
  const notice = document.createElement("p");
  notice.textContent =
    "Desktop shell inactive: file dialogs and .opub associations need the Tauri window (cd apps/desktop && pnpm dev).";
  notice.style.cssText =
    "position:fixed;inset:auto 12px 12px 12px;z-index:2147483647;margin:0;padding:10px 14px;border-radius:8px;" +
    "background:#1e293b;color:#e2e8f0;font:13px/1.4 system-ui,sans-serif";
  notice.style.transition = "opacity .4s";
  document.body.appendChild(notice);
  // Browser previews are for layout work only: get out of the way, do not nag.
  window.setTimeout(() => {
    notice.style.opacity = "0";
    window.setTimeout(() => notice.remove(), 500);
  }, 8000);
}

const desktop = {
  /** True when running inside the Tauri window (as opposed to a plain browser). */
  get isDesktop() {
    return Boolean(shell?.core?.invoke);
  },
  /** Path of the document the shell opened last, if any. */
  get currentPath() {
    return lastPath;
  },
  /**
   * Shows the native open dialog. Resolves to the chosen path or null.
   *
   * Deliberately does **not** announce the choice: `open()` answers the caller, and the caller
   * opens the document. Announcing it too made the path the "last opened" one, so the replay in
   * `onOpen` re-opened the user's previous file on every remount.
   */
  async open() {
    const picked = await invoke("pick_document");
    if (typeof picked !== "string" || picked.trim().length === 0) return null;
    return picked;
  },
  /** Shows the native save dialog. Resolves to the chosen path or null; writing stays in web. */
  async saveAs(suggestedName = "document.opub") {
    return invoke("pick_save_path", { suggestedName });
  },
  /**
   * Shows the native save dialog filtered to `.pdf`, for Export PDF. Resolves to the chosen
   * path or null; `@opub/pdf` produces the bytes and the web layer writes them.
   */
  async savePdfAs(suggestedName = "document.pdf") {
    return invoke("pick_pdf_save_path", { suggestedName });
  },
  /**
   * Shows the native save dialog filtered to the raster `format` the caller asked for.
   *
   * `format` is `"png"` or `"jpg"`/`"jpeg"`; the shell refuses anything else rather than
   * widening the dialog's filter, and the path it returns is granted only for that format's
   * extensions. Resolves to the chosen path or null; rasterising the page and writing the bytes
   * stay in the web layer.
   */
  async saveImageAs(suggestedName = "image.png", format = "png") {
    return invoke("pick_image_save_path", { suggestedName, format });
  },
  /**
   * Shows the native save dialog filtered to `.zip`, for a mail-merge or print-package bundle
   * (#463). Resolves to the chosen path or null; serializing the archive and writing the bytes
   * stay in the web layer.
   */
  async saveZipAs(suggestedName = "export.zip") {
    return invoke("pick_zip_save_path", { suggestedName });
  },
  /**
   * Shows the native open dialog filtered to `.opub-template` (#463). Resolves to
   * `{ path, bytes }`, or null when the user cancelled.
   *
   * Two commands, one answer: the dialog grants the path, `read_template` re-authorizes it and
   * returns its bytes. Only the bytes cross — the template container is parsed and validated in
   * the web layer, exactly as a `.opub` is.
   */
  async openTemplate() {
    const picked = await invoke("pick_template_open");
    if (typeof picked !== "string" || picked.trim().length === 0) return null;
    const bytes = await invoke("read_template", { path: picked });
    const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : Uint8Array.from(bytes);
    return { path: picked, bytes: view };
  },
  /**
   * Shows the native save dialog filtered to `.opub-template` (#463). Resolves to the chosen
   * path or null; serializing the template and writing the bytes stay in the web layer (through
   * `writeDocument`, which accepts the path this dialog granted).
   */
  async saveTemplateAs(suggestedName = "template.opub-template") {
    return invoke("pick_template_save_path", { suggestedName });
  },
  /**
   * Reads a `.opub` the user picked with `open()`. Resolves to its bytes; parsing and validation
   * stay in the web layer, so a damaged archive fails there with the editor's own error copy.
   * The command answers with a raw body in Tauri v2, but a JSON number array is accepted too:
   * both are turned into a `Uint8Array` here so callers see one type.
   */
  async readDocument(path) {
    const bytes = await invoke("read_document", { path });
    return bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : Uint8Array.from(bytes);
  },
  /**
   * Writes serialized `.opub` bytes to a path from `saveAs`. Nothing is parsed here.
   *
   * The bytes cross as a raw IPC body (`Uint8Array` -> `tauri::ipc::Request`), not as a JSON
   * number array: a 40 MB document became ~120 MB of decimal digits that the webview had to
   * stringify and Rust had to re-parse. A raw body cannot also carry the path, so the path
   * travels in the request header and is percent-encoded (headers are ASCII).
   */
  async writeDocument(path, bytes) {
    let body;
    if (bytes instanceof Uint8Array) {
      body = bytes;
    } else if (bytes instanceof ArrayBuffer) {
      body = new Uint8Array(bytes);
    } else if (ArrayBuffer.isView(bytes)) {
      body = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } else {
      throw new TypeError("writeDocument expects a Uint8Array or ArrayBuffer");
    }
    return invoke("write_document", body, {
      headers: { "x-opub-path": encodeURIComponent(path) },
    });
  },
  /**
   * Paths the shell remembers (issue #478), newest first and already pruned of files that no
   * longer exist. Read-only by construction: the shell is the only component that may put a path
   * in this list, and `openRecent` re-authorizes whatever it returns.
   */
  async listRecent() {
    const listed = await invoke("list_recent_documents");
    if (!Array.isArray(listed)) return null;
    return listed.filter((path) => typeof path === "string" && path.trim().length > 0);
  },
  /**
   * Re-opens a path from `listRecent()`. Resolves to the canonical path the shell re-authorized,
   * or null when it refused (not listed, gone, or not a `.opub`).
   */
  async openRecent(path) {
    if (typeof path !== "string" || path.trim().length === 0) return null;
    const opened = await invoke("open_recent_document", { path });
    return typeof opened === "string" && opened.trim().length > 0 ? opened : null;
  },
  /** Forgets one path in the shell's list (a file that no longer opens). */
  async forgetRecent(path) {
    return invoke("forget_recent_document", { path: String(path) });
  },
  /** Empties the shell's list, behind File → Open Recent → Clear. */
  async clearRecent() {
    return invoke("clear_recent_documents");
  },
  /** Opens the webview's own print dialog; pagination and print CSS stay in the web layer. */
  async print() {
    return invoke("print_window");
  },
  /**
   * Applies the editor's workspace theme to the native window (#465).
   *
   * Windows paints the title bar from the window theme, which the page's `data-theme` cannot
   * reach. The web layer owns the preference (`apps/web/src/App.tsx`, key `opub.theme`) and calls
   * this on every change; the shell refuses any value that is not `"dark"` or `"light"`.
   */
  async setWindowTheme(theme) {
    return invoke("set_window_theme", { theme });
  },
  /** Registers a callback for open requests. Returns a function that unsubscribes it. */
  onOpen(callback) {
    if (typeof callback !== "function") return () => {};
    openedCallbacks.add(callback);
    if (lastPath) callback(lastPath);
    return () => openedCallbacks.delete(callback);
  },
  /**
   * Records whether the document has unsaved edits (#464).
   *
   * The shell cannot ask the page a question from inside the platform's close callback, so it
   * keeps this flag and uses it to decide between closing immediately, refusing silently (a
   * prompt is already up) and refusing plus emitting `opub://close-requested`.
   */
  async setDocumentDirty(dirty) {
    return invoke("set_document_dirty", { dirty: Boolean(dirty) });
  },
  /**
   * Answers a refused close request (#464): `"close"` closes the window now, `"cancel"` keeps it
   * open. Rust refuses every other value, so a typo cannot close a window.
   */
  async resolveClose(action) {
    return invoke("resolve_close_request", { action: String(action) });
  },
  /**
   * Registers a callback for close requests the shell refused. Returns the unsubscribe function.
   *
   * No replay: unlike a document path, a close request is a one-shot the user just made, and
   * re-raising it for a listener that attaches late would put a dialog up nobody asked for.
   */
  onCloseRequest(callback) {
    if (typeof callback !== "function") return () => {};
    closeCallbacks.add(callback);
    return () => closeCallbacks.delete(callback);
  },
  /**
   * Auto-update controls: the stored opt-out and a manual check.
   *
   * `check()` resolves to `{ version, current_version, notes }` or null. The app subscribes to
   * `opub:update-available` for the startup result; `setEnabled(false)` silences later checks
   * and stops the periodic one. `dismiss(version)` — or dispatching `opub:update-dismissed`
   * with `{ version }` — keeps a re-check from announcing the release the user just closed.
   */
  updates: Object.freeze({
    isEnabled: updatesEnabled,
    setEnabled: setUpdatesEnabled,
    check: checkForUpdates,
    dismiss: dismissUpdate,
    install: installUpdate,
  }),
};

// Read-only on purpose: a later script (or a compromised dependency) must not be able to swap
// the bridge for one that reads arbitrary paths. `defineProperty` is what makes it
// non-writable and non-configurable; a plain assignment is both.
Object.freeze(desktop);
Object.defineProperty(window, "opubDesktop", {
  value: desktop,
  writable: false,
  configurable: false,
  enumerable: true,
});

async function boot() {
  if (!window.opubDesktop.isDesktop) {
    // Opened in a browser: keep the app usable, but say why nothing is native.
    showBrowserNotice();
    return;
  }
  await shell.event.listen(OPEN_PATH_EVENT, (event) => forwardOpen(event.payload));
  // The shell refused a close because the document has unsaved edits (#464): tell the app, which
  // raises Save / Discard / Cancel and answers through `resolveClose`. One targeted event, not a
  // second channel — the callbacks above are the only way the page sees it.
  await shell.event.listen(CLOSE_REQUESTED_EVENT, () => announceCloseRequested());
  // Tell the shell the page is listening before draining the cold-start queue: `deliver()` only
  // emits once this has run, so a path queued at startup is replayed exactly once — by the
  // `take_pending_document` below, never by a second emit that arrives before the listener.
  await invoke("frontend_ready");
  // Cold start: a CLI argument or association that arrived before this document existed.
  forwardOpen(await invoke("take_pending_document"));
  // Auto-update: one read-only check, skipped when the user opted out. Never installs.
  await announceUpdate();
  // Then keep checking for a session that stays open for days: every 24 h from launch, plus a
  // focus re-check no more often than hourly. Not awaited and never throws into boot — the timers
  // are the only effect, and a check that fails simply retries on the next tick.
  try {
    startUpdateWatcher();
  } catch (error) {
    console.warn("opubDesktop: update watcher could not start", error);
  }
}

boot().catch((error) => {
  console.error("desktop bridge failed to start", error);
});
