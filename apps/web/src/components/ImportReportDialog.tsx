import { useId } from "react";
import { Modal } from "./ErrorDialog.js";
import type { ImportReportDialogState } from "../io/session";

/**
 * The `.pub` import report (issue #497).
 *
 * Converting a Microsoft Publisher file is best-effort: some constructs have no `.opub`
 * equivalent, and the importer reports each one as a `PubImportWarning`. Showing them here — once,
 * straight after the import, in plain English and grouped by page — is the difference between a
 * user who knows which frame to re-do and one who only notices at the print shop.
 *
 * Accessibility is the same contract as the error dialog (`useModalFocus` via `Modal`): focus moves
 * to Close on mount, `Tab` is trapped inside, focus returns to the triggering control on close, and
 * Escape closes. The dialog is purely informational, so there is one action.
 */

const PRIMARY_BUTTON =
  "rounded border border-neutral-500 bg-neutral-700 px-3 py-1 text-xs font-medium hover:bg-neutral-600";

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export interface ImportReportDialogProps {
  dialog: ImportReportDialogState;
  onClose: () => void;
}

export function ImportReportDialog({ dialog, onClose }: ImportReportDialogProps) {
  const titleId = useId();
  const { pageCount, objectCount, warnings } = dialog;
  return (
    <Modal
      testId="import-report-dialog"
      titleId={titleId}
      title={`Imported ${dialog.fileName}`}
      onEscape={onClose}
      actions={
        <button
          type="button"
          data-testid="import-report-close"
          data-autofocus
          className={PRIMARY_BUTTON}
          onClick={onClose}
        >
          OK
        </button>
      }
    >
      <p data-testid="import-report-summary" className="leading-relaxed text-neutral-300">
        {`${plural(pageCount, "page", "pages")} and ${plural(objectCount, "object", "objects")} converted.`}
      </p>
      {warnings.length === 0 ? (
        <p data-testid="import-report-no-warnings" className="mt-2 text-neutral-400">
          Nothing was dropped — check the result against the original before printing.
        </p>
      ) : (
        <>
          <p className="mt-3 text-neutral-300">
            {`${plural(warnings.length, "item", "items")} could not be converted and ${
              warnings.length === 1 ? "was" : "were"
            } dropped:`}
          </p>
          <ul
            data-testid="import-report-warnings"
            className="mt-2 max-h-64 list-disc overflow-auto pl-5 text-neutral-400"
          >
            {warnings.map((warning, index) => (
              <li
                key={`${warning.code}:${index}`}
                data-testid="import-report-warning"
                data-warning-code={warning.code}
                className="py-0.5 leading-relaxed"
              >
                {warning.pageIndex === undefined
                  ? warning.message
                  : `Page ${warning.pageIndex + 1}: ${warning.message}`}
              </li>
            ))}
          </ul>
        </>
      )}
    </Modal>
  );
}
