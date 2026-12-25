import { Component, type ErrorInfo, type ReactNode } from "react";

import { downloadEmergencyBackup, recoverFromCrash } from "../io/emergencyBackup.js";

/**
 * Root React error boundary (issue #236).
 *
 * Before this, any exception during render — a layout call in `useDocumentLayout`, a bad object in
 * the document, a canvas maths edge case — unmounted the whole tree and left a white window with no
 * way to reach the document that was still sitting in the stores. The boundary turns that into a
 * recoverable state: a plain-English screen that always offers the document as a `.opub` download,
 * and two ways out (reset to a blank document, or reload the editor).
 *
 * The boundary deliberately has no state of its own beyond the caught error: it is mounted above
 * every other component, so it must not depend on the canvas, the file layer or the layout engine
 * to render.
 */

export type BackupStatus = "idle" | "saved" | "failed";

export interface AppErrorBoundaryState {
  error: Error | null;
  /** Outcome of the last "download backup" click, shown inline on the fallback. */
  backupStatus: BackupStatus;
}

export interface AppErrorBoundaryProps {
  children?: ReactNode;
}

/** State before anything has thrown; also the state a reset returns to. */
export const initialErrorBoundaryState: AppErrorBoundaryState = {
  error: null,
  backupStatus: "idle",
};

/** A thrown value is always a string/Error; normalise so the fallback can always print a message. */
function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)));
}

/** The state the boundary holds after catching `value`; exported so the fallback is testable. */
export function boundaryStateForError(value: unknown): AppErrorBoundaryState {
  return { error: toError(value), backupStatus: "idle" };
}

export interface CrashRecoveryScreenProps {
  error: Error;
  backupStatus: BackupStatus;
  onDownloadBackup: () => void;
  onReset: () => void;
  onReload: () => void;
}

const PRIMARY_BUTTON =
  "rounded border border-indigo-400 bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700";
const SECONDARY_BUTTON =
  "rounded border border-neutral-600 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700";

/**
 * The fallback itself. Presentational and store-free, so `react-dom/server` can render it in a Node
 * test (no jsdom in this repo) and the boundary only has to supply the handlers.
 */
export function CrashRecoveryScreen({
  error,
  backupStatus,
  onDownloadBackup,
  onReset,
  onReload,
}: CrashRecoveryScreenProps) {
  return (
    <div
      data-testid="crash-recovery"
      role="alert"
      className="flex h-full min-h-screen items-center justify-center overflow-auto bg-neutral-900 p-6 text-neutral-100"
    >
      <div className="w-full max-w-xl rounded-lg border border-neutral-600 bg-neutral-800 shadow-xl">
        <div className="px-5 pt-5">
          <h1 className="text-base font-semibold">The editor hit an unexpected error</h1>
          <p className="mt-2 text-sm leading-relaxed text-neutral-300">
            Your document is still held in memory. Download a backup before reloading, then reopen
            the editor — the backup is a normal <code>.opub</code> file.
          </p>
        </div>

        {backupStatus === "saved" ? (
          <p
            role="status"
            data-testid="crash-backup-status"
            className="mx-5 mt-3 rounded border border-emerald-700 bg-emerald-900/40 px-2 py-1.5 text-xs text-emerald-200"
          >
            Backup downloaded. Check your Downloads folder.
          </p>
        ) : null}
        {backupStatus === "failed" ? (
          <p
            role="status"
            data-testid="crash-backup-status"
            className="mx-5 mt-3 rounded border border-amber-700 bg-amber-900/40 px-2 py-1.5 text-xs text-amber-200"
          >
            The backup could not be built (an asset may be missing). Try “Reset to blank document”
            instead.
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2 px-5 py-4">
          <button
            type="button"
            data-testid="crash-download-backup"
            className={PRIMARY_BUTTON}
            onClick={onDownloadBackup}
          >
            Download emergency .opub backup
          </button>
          <button
            type="button"
            data-testid="crash-reset"
            className={SECONDARY_BUTTON}
            onClick={onReset}
          >
            Reset to blank document
          </button>
          <button
            type="button"
            data-testid="crash-reload"
            className={SECONDARY_BUTTON}
            onClick={onReload}
          >
            Reload editor
          </button>
        </div>

        <details
          data-testid="crash-details"
          className="mx-5 mb-5 rounded border border-neutral-700"
        >
          <summary className="cursor-pointer px-2 py-1 text-xs text-neutral-400 select-none">
            Technical details
          </summary>
          <pre className="max-h-48 overflow-auto border-t border-neutral-700 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap text-neutral-400">
            {error.stack ?? error.message}
          </pre>
        </details>
      </div>
    </div>
  );
}

/**
 * Catches render/lifecycle errors anywhere below it and swaps the subtree for the recovery screen.
 * Retrying is explicit: resetting replaces the document (and therefore the component tree's inputs),
 * so a render that threw once is not re-run against the same state.
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = initialErrorBoundaryState;

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return boundaryStateForError(error);
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Keep the cause for a developer with the console open; the UI only shows it on request.
    console.error("Unhandled editor render error:", error, info.componentStack);
  }

  private readonly handleDownloadBackup = (): void => {
    try {
      this.setState({
        backupStatus: downloadEmergencyBackup() ? "saved" : "failed",
      });
    } catch (error) {
      console.error("Could not build the emergency backup:", error);
      this.setState({ backupStatus: "failed" });
    }
  };

  private readonly handleReset = (): void => {
    recoverFromCrash();
    this.setState(initialErrorBoundaryState);
  };

  private readonly handleReload = (): void => {
    globalThis.location?.reload();
  };

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <CrashRecoveryScreen
          error={this.state.error}
          backupStatus={this.state.backupStatus}
          onDownloadBackup={this.handleDownloadBackup}
          onReset={this.handleReset}
          onReload={this.handleReload}
        />
      );
    }
    return this.props.children;
  }
}
