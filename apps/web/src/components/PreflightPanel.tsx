/**
 * Preflight panel (#169): the document's blocking and advisory findings before a PDF export.
 *
 * A view over `usePreflight()` and nothing more: every decision (which findings, which severity,
 * what gates the export) lives in `../preflight/checks.js`, so the panel, the export dialog and the
 * unit tests cannot drift. Clicking a finding selects that object on its page and leaves the panel
 * open — the user fixes the document with the list still in front of them.
 *
 * The panel's own "Export PDF…" button hands back to the toolbar (`onExport`), which opens the
 * export dialog *on top of this panel*: #169 requires an export to be startable with preflight
 * open, and the dialog applies the same `canExport` gate.
 */
import { useEffect } from "react";

import { preflightHeadline, usePreflight } from "../preflight/index.js";
import { useDocumentStore } from "../state/documentStore.js";

export interface PreflightPanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Opens the export dialog without closing the panel. */
  readonly onExport: () => void;
}

const SEVERITY_BADGE: Record<"blocking" | "warning", string> = {
  blocking: "bg-red-900/60 text-red-200 border-red-700",
  warning: "bg-amber-900/50 text-amber-200 border-amber-700",
};

export function PreflightPanel({ open, onClose, onExport }: PreflightPanelProps) {
  const report = usePreflight();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        data-testid="preflight-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="preflight-title"
        className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm whitespace-normal text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 id="preflight-title" className="text-base font-semibold">
            Preflight
          </h2>
          <span
            data-testid="preflight-headline"
            role="status"
            className={
              report === null
                ? "text-xs text-neutral-400"
                : report.canExport
                  ? "text-xs text-neutral-300"
                  : "text-xs font-medium text-red-300"
            }
          >
            {report === null ? "Waiting for fonts…" : preflightHeadline(report)}
          </span>
        </div>

        {report === null ? (
          <p data-testid="preflight-waiting" className="text-neutral-400">
            Waiting for the document's fonts to load…
          </p>
        ) : report.ok ? (
          <p data-testid="preflight-empty" className="text-neutral-300">
            No issues found. This document is ready to export.
          </p>
        ) : (
          <ul aria-label="Preflight findings" className="min-h-0 flex-1 space-y-1 overflow-y-auto">
            {report.findings.map((finding) => (
              <li key={finding.id}>
                <button
                  type="button"
                  data-testid="preflight-finding"
                  data-code={finding.code}
                  data-severity={finding.severity}
                  onClick={() => selectFinding(finding.pageIndex, finding.objectId)}
                  className="flex w-full items-start gap-2 rounded border border-transparent px-1.5 py-1 text-left text-xs hover:border-neutral-600 hover:bg-neutral-700/50"
                >
                  <span
                    className={`mt-px shrink-0 rounded border px-1 py-px text-[10px] tracking-wide uppercase ${SEVERITY_BADGE[finding.severity]}`}
                  >
                    {finding.severity}
                  </span>
                  <span className="min-w-0">
                    <span className="block font-medium text-neutral-100">
                      Page {finding.pageIndex + 1} · {finding.objectName}
                      {finding.dpi === undefined ? null : (
                        <span
                          data-testid="preflight-dpi"
                          className="ml-1 font-normal text-amber-300"
                        >
                          · {formatDpi(finding.dpi)} DPI
                        </span>
                      )}
                    </span>
                    <span className="block text-neutral-400">{finding.message}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 flex items-center justify-between gap-2 border-t border-neutral-700 pt-3">
          <span className="text-xs text-neutral-400">
            {report === null || report.ok
              ? ""
              : report.canExport
                ? "Advisory only — the export can run."
                : "Fix the blocking issues to export."}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="preflight-close"
              onClick={onClose}
              className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700"
            >
              Close
            </button>
            <button
              type="button"
              data-testid="preflight-export"
              disabled={report === null || !report.canExport}
              onClick={() => {
                // The export dialog opens on top of the panel and the panel stays open (#169).
                onExport();
              }}
              className="rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:opacity-50"
            >
              Export PDF…
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Selects the finding's object on its page; the panel stays open so the list is still visible. */
function selectFinding(pageIndex: number, objectId: string): void {
  const store = useDocumentStore.getState();
  // Page switch clears the selection, so it must come first.
  store.setActivePage(pageIndex);
  store.setSelection([objectId]);
}

/** The finding's DPI as the message renders it: whole numbers, one decimal below 10. */
function formatDpi(value: number): string {
  if (value >= 10) return String(Math.round(value));
  return String(Math.round(value * 10) / 10);
}
