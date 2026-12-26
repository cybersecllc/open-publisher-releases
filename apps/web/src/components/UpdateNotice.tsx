import { useEffect, useRef, useState } from "react";

import { useDocumentStore } from "../state/documentStore";
import { desktopUpdates, type DesktopUpdates } from "../updates/bridge";
import {
  availabilityMessage,
  installGuard,
  logUpdateErrorOnce,
  noticeFor,
  releaseNotesUrl,
  type UpdateNotice as UpdateNoticeState,
  type UpdateOutcome,
} from "../updates/notice";

/**
 * "A newer release exists" notice (issue #505 phase 1, install in #458).
 *
 * The shell checks the updater endpoint itself and also answers `updates.check()`, so this
 * component does both: one check scheduled after first paint (so a slow or offline endpoint can
 * never block boot) and a listener for `opub:update-available`, which the bridge dispatches for
 * its own startup check and for the daily/focus re-checks. Both paths go through the same pure
 * {@link noticeFor}, so they cannot disagree.
 *
 * Nothing installs itself. `Install & restart` is the user's explicit confirmation and is the only
 * call into the updater plugin's install path; it goes through {@link installGuard}, which refuses
 * while the document is unsaved — installing on Windows exits the process, and an unsaved edit must
 * never be spent on that. The shell still owns the download, the signature check and the exit.
 *
 * Non-modal by design: `role="status"` announces politely, no focus moves, and neither action is
 * destructive. `Release notes` opens the public release page in the system browser; `Don't tell
 * me again` persists the existing `opub.autoUpdate.enabled = "false"` opt-out. The X is session
 * only — the preference stays on for the next launch.
 */

/** Fired by `apps/desktop/frontend/bridge.js` with `{ version, current_version, notes }`. */
const UPDATE_AVAILABLE_EVENT = "opub:update-available";

/** Bound for `requestIdleCallback`: a busy frame still gets the check within this window. */
const IDLE_TIMEOUT_MS = 2_000;

/** Fallback delay where `requestIdleCallback` does not exist (Safari, older webviews). */
const FALLBACK_DELAY_MS = 1_500;

/**
 * Runs `run` once the first paint is safely behind us, and returns a cancel function.
 *
 * Both the idle callback and the timeout are cancelled on unmount so a check cannot land after
 * the component is gone (React would warn about a state write) and so a test that tears down
 * quickly leaves no timer behind.
 */
function afterFirstPaint(run: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(run, FALLBACK_DELAY_MS);
  return () => window.clearTimeout(handle);
}

/** Reads the opt-out without letting a broken bridge abort the effect. */
function readEnabled(updates: DesktopUpdates): boolean {
  try {
    return updates.isEnabled() === true;
  } catch {
    return false;
  }
}

/** Opens the release page in the system browser. Nothing else in the app owns external links. */
function openReleaseNotes(version: string): void {
  try {
    window.open(releaseNotesUrl(version), "_blank", "noopener,noreferrer");
  } catch (error) {
    // A webview that refuses popups must not turn a link click into an error dialog.
    console.warn("opub: could not open the release notes", error);
  }
}

export function UpdateNotice() {
  const [notice, setNotice] = useState<Extract<UpdateNoticeState, { kind: "available" }> | null>(
    null,
  );
  /** Session-only: true after the X, and after `Don't tell me again`. */
  const [dismissed, setDismissed] = useState(false);
  /** True once the shell answered that it can install (a browser preview never can). */
  const [canInstall, setCanInstall] = useState(false);
  /** True from the click that confirms an install until it fails; on Windows the app exits. */
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const updatesRef = useRef<DesktopUpdates | null>(null);
  const dirty = useDocumentStore((state) => state.dirty);

  useEffect(() => {
    const api = desktopUpdates();
    if (api === null) return;
    updatesRef.current = api;
    setCanInstall(typeof api.install === "function");

    let cancelled = false;

    const apply = (outcome: UpdateOutcome) => {
      if (cancelled) return;
      const next = noticeFor(true, outcome);
      if (next.kind === "silent") return;
      setNotice(next);
      setDismissed(false);
    };

    const cancelScheduled = afterFirstPaint(() => {
      void (async () => {
        if (!readEnabled(api)) return;
        try {
          apply({ status: "ok", update: await api.check() });
        } catch (error) {
          // Logged once, never rendered: a failed check is not a startup failure.
          logUpdateErrorOnce(error);
          apply({ status: "error", error });
        }
      })();
    });

    const onUpdateAvailable = (event: Event) => {
      apply({ status: "ok", update: (event as CustomEvent<unknown>).detail });
    };
    window.addEventListener(UPDATE_AVAILABLE_EVENT, onUpdateAvailable);

    return () => {
      cancelled = true;
      cancelScheduled();
      window.removeEventListener(UPDATE_AVAILABLE_EVENT, onUpdateAvailable);
    };
  }, []);

  if (notice === null || dismissed) return null;

  const close = () => {
    setDismissed(true);
    // Keep the shell's re-check quiet about the release the user just closed. This is session
    // memory in the bridge, not a preference: the next launch may announce it again.
    try {
      updatesRef.current?.dismiss?.(notice.version);
    } catch {
      // Dismissing is already done on screen; a bridge that refuses the hint changes nothing.
    }
  };

  const optOut = () => {
    try {
      updatesRef.current?.setEnabled(false);
    } catch (error) {
      console.warn("opub: could not store the auto-update opt-out", error);
    }
    setDismissed(true);
  };

  // Nothing here starts an install by itself: this guard is the unsaved-changes check, and the
  // only path to the shell's install command is the button it enables.
  const guard = installGuard({ dirty, installing, supported: canInstall });

  const install = () => {
    const api = updatesRef.current;
    if (!guard.enabled || !api?.install) return;
    setInstalling(true);
    setInstallError(null);
    void api.install().then(
      () => {
        // A resolved install on Windows means the process is being replaced and will restart; on
        // a platform that does not exit, the button goes back to its resting state.
        setInstalling(false);
      },
      (error: unknown) => {
        setInstalling(false);
        setInstallError(
          typeof error === "string" && error.trim().length > 0
            ? error
            : "The update could not be installed. Try the installer from the release page.",
        );
      },
    );
  };

  return (
    <section
      data-testid="update-notice"
      role="status"
      aria-label="Update available"
      className="fixed right-4 bottom-10 z-[55] w-80 max-w-[calc(100vw-2rem)] rounded-lg border border-indigo-500/70 bg-neutral-800 px-4 py-3 text-xs text-neutral-100 shadow-2xl"
    >
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1">
          <span data-testid="update-notice-version" className="font-medium text-indigo-300">
            {availabilityMessage(notice.version)}
          </span>
          {notice.notes === null ? null : (
            <span data-testid="update-notice-notes" className="mt-1 block text-neutral-300">
              {notice.notes}
            </span>
          )}
        </p>
        <button
          type="button"
          data-testid="update-notice-dismiss"
          aria-label="Dismiss update notice"
          onClick={close}
          className="shrink-0 rounded px-1 leading-4 text-neutral-400 hover:text-neutral-100"
        >
          ✕
        </button>
      </div>
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          type="button"
          data-testid="update-notice-opt-out"
          onClick={optOut}
          className="rounded px-2 py-0.5 text-neutral-300 hover:bg-neutral-700 hover:text-neutral-100"
        >
          Don&apos;t tell me again
        </button>
        <button
          type="button"
          data-testid="update-notice-release-notes"
          onClick={() => openReleaseNotes(notice.version)}
          className="rounded border border-neutral-600 px-2 py-0.5 text-neutral-200 hover:bg-neutral-700 hover:text-neutral-100"
        >
          Release notes
        </button>
        {/* The only install path (#458): explicit click, refused while the document is unsaved. */}
        <button
          type="button"
          data-testid="update-notice-install"
          disabled={!guard.enabled}
          title={
            guard.reason ?? `Download and install Open Publisher ${notice.version}, then restart`
          }
          onClick={install}
          className="rounded border border-indigo-500/70 bg-indigo-500/15 px-2 py-0.5 font-medium whitespace-nowrap hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-indigo-500/15"
        >
          {installing ? "Installing…" : "Install & restart"}
        </button>
      </div>
      {guard.reason === null ? null : (
        <p data-testid="update-notice-install-hint" className="mt-1 text-right text-neutral-400">
          {guard.reason}
        </p>
      )}
      {installError === null ? null : (
        <p data-testid="update-notice-install-error" role="alert" className="mt-1 text-amber-400">
          {installError}
        </p>
      )}
    </section>
  );
}
