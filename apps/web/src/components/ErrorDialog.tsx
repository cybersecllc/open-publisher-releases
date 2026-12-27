import { useEffect, useId, useRef, type ReactNode } from "react";
import { useModalFocus } from "../a11y/dialogFocus.js";
import type {
  ErrorDialogState,
  RestoreDialogState,
  UnsavedChangesDialogState,
} from "../io/session";

/**
 * Modal dialogs for the file layer: the `.opub` error dialog (#31) and the crash-recovery restore
 * prompt.
 *
 * Both are deliberately small and boring. The error dialog leads with one plain sentence naming the
 * file and puts the `OpubError` code and raw technical message behind a collapsed "Technical
 * details" section, so a person sees the problem and a developer can still copy the cause. The
 * restore prompt is a clear yes/no about the autosaved snapshot, with the moment it was captured.
 *
 * Accessibility: `role="alertdialog"`, labelled by the headline, focus moved to the first action on
 * mount, `Tab`/`Shift+Tab` trapped inside, focus restored to the triggering control on close, and
 * Escape closes (error) or declines (restore). The three focus parts are `useModalFocus` (#40 A10),
 * the same contract the export and template dialogs use.
 */

interface ModalProps {
  testId: string;
  titleId: string;
  title: string;
  children: ReactNode;
  actions: ReactNode;
  onEscape: () => void;
}

/**
 * The one modal shell the file layer uses: backdrop, `role="alertdialog"`, a focus trap and Escape
 * handling. Exported so `ImportReportDialog` (#497) shares it instead of growing a second copy of
 * the a11y contract.
 */
export function Modal({ testId, titleId, title, children, actions, onEscape }: ModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Move focus to the action marked `data-autofocus`, trap Tab inside, restore on unmount.
  useModalFocus(true, containerRef);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscape();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onEscape]);

  return (
    <div
      data-testid={`${testId}-backdrop`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
    >
      <div
        ref={containerRef}
        data-testid={testId}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-lg rounded-lg border border-neutral-600 bg-neutral-800 text-sm whitespace-normal text-neutral-200 shadow-xl"
      >
        <h2
          id={titleId}
          data-testid={`${testId}-title`}
          className="px-5 pt-4 text-base font-semibold"
        >
          {title}
        </h2>
        <div className="px-5 pb-4 pt-2">{children}</div>
        <div className="flex items-center justify-end gap-2 rounded-b-lg border-t border-neutral-700 bg-neutral-900 px-5 py-3">
          {actions}
        </div>
      </div>
    </div>
  );
}

export interface ErrorDialogProps {
  dialog: ErrorDialogState;
  onClose: () => void;
}

const PRIMARY_BUTTON =
  "rounded border border-neutral-500 bg-neutral-700 px-3 py-1 text-xs font-medium hover:bg-neutral-600";
const SECONDARY_BUTTON = "rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700";

export function ErrorDialog({ dialog, onClose }: ErrorDialogProps) {
  const titleId = useId();
  return (
    <Modal
      testId="error-dialog"
      titleId={titleId}
      title={dialog.title}
      onEscape={onClose}
      actions={
        <button
          type="button"
          data-testid="error-dialog-close"
          data-autofocus
          className={PRIMARY_BUTTON}
          onClick={onClose}
        >
          OK
        </button>
      }
    >
      <p data-testid="error-dialog-message" className="leading-relaxed text-neutral-300">
        {dialog.message}
      </p>
      <details
        data-testid="error-dialog-details"
        className="mt-3 rounded border border-neutral-700"
      >
        <summary className="cursor-pointer px-2 py-1 text-xs text-neutral-400 select-none">
          Technical details
        </summary>
        <pre className="max-h-48 overflow-auto border-t border-neutral-700 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap text-neutral-400">
          {dialog.details}
        </pre>
      </details>
    </Modal>
  );
}

function formatSavedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export interface RestorePromptProps {
  dialog: RestoreDialogState;
  onRestore: () => void;
  onDiscard: () => void;
  /** Escape / backdrop dismissal that must not delete the snapshot (issue #151). */
  onDismiss: () => void;
}

export function RestorePrompt({ dialog, onRestore, onDiscard, onDismiss }: RestorePromptProps) {
  const titleId = useId();
  return (
    <Modal
      testId="restore-dialog"
      titleId={titleId}
      title="Recover your last session?"
      onEscape={onDismiss}
      actions={
        <>
          <button
            type="button"
            data-testid="restore-discard"
            className={SECONDARY_BUTTON}
            onClick={onDiscard}
          >
            No, start fresh
          </button>
          <button
            type="button"
            data-testid="restore-accept"
            data-autofocus
            className={PRIMARY_BUTTON}
            onClick={onRestore}
          >
            Yes, restore
          </button>
        </>
      }
    >
      <p data-testid="restore-dialog-message" className="leading-relaxed text-neutral-300">
        Open Publisher found an autosaved copy of{" "}
        <span className="font-medium text-neutral-100">“{dialog.documentTitle}”</span> (
        {dialog.pageCount} {dialog.pageCount === 1 ? "page" : "pages"}), saved{" "}
        {formatSavedAt(dialog.savedAtIso)}. Restore it, or discard it and keep the current document?
      </p>
    </Modal>
  );
}

export interface UnsavedChangesPromptProps {
  dialog: UnsavedChangesDialogState;
  /** Writes the `.opub` first; the replacement then runs in a browser session. */
  onSave: () => void;
  /** Replaces the document, accepting that the edits are gone. */
  onDiscard: () => void;
  /** Escape, backdrop dismissal and the Cancel button — keeps the document as it is. */
  onCancel: () => void;
}

/**
 * The unsaved-changes prompt (issue #203, `docs/SPEC.md` §3.7), in two variants that share one
 * three-way answer.
 *
 * It is deliberately the plain three-way question the spec asks for, so the answer is a decision
 * rather than a trap: Cancel is listed first (and is what Escape does), Save is focused, and the
 * destructive choice names exactly what it destroys. Nothing is written and no store is touched
 * until a button is pressed — raising this dialog only arms the replacement.
 *
 * `dialog.close` (issue #464) is the same question about the native window: the shell refused a
 * close and the affirmative answers close the window instead of opening something else. Only the
 * copy differs, so the three answers keep exactly one implementation.
 */
export function UnsavedChangesPrompt({
  dialog,
  onSave,
  onDiscard,
  onCancel,
}: UnsavedChangesPromptProps) {
  const titleId = useId();
  const closing = dialog.close === true;
  return (
    <Modal
      testId="unsaved-dialog"
      titleId={titleId}
      title={closing ? "Save your changes before closing?" : "Save your changes?"}
      onEscape={onCancel}
      actions={
        <>
          <button
            type="button"
            data-testid="unsaved-cancel"
            className={SECONDARY_BUTTON}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="unsaved-discard"
            className={SECONDARY_BUTTON}
            onClick={onDiscard}
          >
            Discard changes
          </button>
          <button
            type="button"
            data-testid="unsaved-save"
            data-autofocus
            className={PRIMARY_BUTTON}
            onClick={onSave}
          >
            {closing ? "Save, then close" : "Save, then continue"}
          </button>
        </>
      }
    >
      {closing ? (
        <p data-testid="unsaved-dialog-message" className="leading-relaxed text-neutral-300">
          This document has changes that are not in an `.opub` file. Closing the window would lose
          them. Save first, discard them, or cancel and keep working?
        </p>
      ) : (
        <p data-testid="unsaved-dialog-message" className="leading-relaxed text-neutral-300">
          This document has changes that are not in an `.opub` file. Opening{" "}
          <span className="font-medium text-neutral-100">{dialog.target}</span> replaces it, and
          those changes would be lost. Save first, discard them, or cancel and stay here?
        </p>
      )}
    </Modal>
  );
}
