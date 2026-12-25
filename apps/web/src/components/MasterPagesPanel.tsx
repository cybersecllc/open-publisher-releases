import {
  deleteBlockedReason,
  masterPageEntries,
  tokenSummary,
  unassignedTokenMasters,
  unassignedTokenWarning,
  usageSummary,
} from "../masters/masterPages.js";
import { useDocumentStore } from "../state/documentStore";

const CONTROL_BUTTON =
  "rounded border border-neutral-600 px-1.5 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-600 disabled:hover:bg-transparent";

/**
 * Master pages panel (#34 UI slice, #219 wiring).
 *
 * Lists every master in `document.masterPages` with the pages that use it, assigns the active page
 * to a master (or clears it) through the core `AssignMasterPage` command, switches the editor into
 * master-edit mode so a master's own objects can be edited in place, and — since #197 added the
 * master-page commands — creates an empty master, toggles its watermark flag, and deletes one that
 * no page uses. Every mutation is one command through the engine, so each is one undo step.
 */
export function MasterPagesPanel() {
  const document = useDocumentStore((state) => state.document);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const masterEditId = useDocumentStore((state) => state.masterEditId);
  const enterMasterEdit = useDocumentStore((state) => state.enterMasterEdit);
  const exitMasterEdit = useDocumentStore((state) => state.exitMasterEdit);
  const assignMasterPage = useDocumentStore((state) => state.assignMasterPage);
  const createMasterPage = useDocumentStore((state) => state.createMasterPage);
  const updateMasterPage = useDocumentStore((state) => state.updateMasterPage);
  const deleteMasterPage = useDocumentStore((state) => state.deleteMasterPage);

  const entries = masterPageEntries(document);
  const activePage = document.pages[activePageIndex];
  const pageLabel = `page ${activePageIndex + 1}`;
  const declaredMasterId = activePage?.masterPageId ?? null;
  const activeMasterId =
    declaredMasterId !== null && document.masterPages[declaredMasterId] !== undefined
      ? declaredMasterId
      : null;
  const warnings = unassignedTokenMasters(document);

  return (
    <section data-testid="master-pages-panel" className="min-h-0">
      <div className="mb-1 flex items-baseline justify-between px-1">
        <h2 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
          Master pages
        </h2>
        <div className="flex items-center gap-1">
          <span
            data-testid="master-page-count"
            className="text-[10px] text-neutral-400 tabular-nums"
          >
            {entries.length}
          </span>
          <button
            type="button"
            data-testid="master-create"
            title="Create an empty master page"
            onClick={() => createMasterPage()}
            className={CONTROL_BUTTON}
          >
            + Master
          </button>
        </div>
      </div>

      {entries.length === 0 ? (
        <p data-testid="master-pages-empty" className="px-1 text-neutral-400">
          This document has no master pages.
        </p>
      ) : (
        <ul data-testid="master-page-list" className="flex flex-col gap-1">
          {entries.map((entry) => {
            const assignedHere = activeMasterId === entry.id;
            const editing = masterEditId === entry.id;
            const blockedReason =
              entry.pageIndices.length > 0 ? deleteBlockedReason(entry.pageIndices) : null;
            const deleteReasonId = `master-delete-reason-${entry.id}`;
            return (
              <li
                key={entry.id}
                data-testid="master-page-item"
                data-master-id={entry.id}
                data-watermark={entry.watermark ? "true" : "false"}
                data-assigned-here={assignedHere ? "true" : "false"}
                className={`rounded px-1 py-0.5 ${
                  assignedHere ? "bg-indigo-500/15 ring-1 ring-indigo-400/50" : ""
                }`}
              >
                <div className="flex items-center gap-1">
                  <span
                    data-testid="master-page-name"
                    className="min-w-0 flex-1 truncate text-neutral-200"
                  >
                    {entry.name}
                  </span>
                  {entry.watermark && (
                    <span
                      data-testid="master-watermark-badge"
                      title="Watermark layer: painted behind page content"
                      className="shrink-0 rounded bg-amber-500/20 px-1 text-[10px] text-amber-300"
                    >
                      Watermark
                    </span>
                  )}
                </div>

                <p data-testid="master-usage" className="text-[10px] text-neutral-400">
                  {usageSummary(entry.pageIndices)}
                </p>

                {(entry.tokens.usesPageNumber || entry.tokens.usesPageCount) && (
                  <p
                    data-testid="master-token-summary"
                    title="Page tokens in this master's text"
                    className="truncate text-[10px] text-neutral-400"
                  >
                    {tokenSummary(entry.tokens)}
                  </p>
                )}

                <div className="mt-0.5 flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="master-assign"
                    aria-label={`Use ${entry.name} on ${pageLabel}`}
                    aria-pressed={assignedHere}
                    disabled={assignedHere}
                    onClick={() => assignMasterPage(entry.id)}
                    className={CONTROL_BUTTON}
                  >
                    Use
                  </button>
                  <button
                    type="button"
                    data-testid="master-edit"
                    aria-pressed={editing}
                    onClick={() => (editing ? exitMasterEdit() : enterMasterEdit(entry.id))}
                    className={`${CONTROL_BUTTON} ${
                      editing ? "border-indigo-400 bg-indigo-500/25 text-neutral-100" : ""
                    }`}
                  >
                    {editing ? "Done" : "Edit"}
                  </button>
                  <label
                    data-testid="master-watermark-control"
                    title="Watermark layer: painted behind page content at reduced opacity"
                    className="ml-auto flex items-center gap-1 text-[10px] text-neutral-400"
                  >
                    <input
                      type="checkbox"
                      data-testid="master-watermark-toggle"
                      aria-label={`Watermark ${entry.name}`}
                      checked={entry.watermark}
                      onChange={(event) =>
                        updateMasterPage(entry.id, { watermark: event.currentTarget.checked })
                      }
                      className="h-3 w-3"
                    />
                    WM
                  </label>
                  <button
                    type="button"
                    data-testid="master-delete"
                    aria-label={`Delete ${entry.name}`}
                    aria-describedby={blockedReason === null ? undefined : deleteReasonId}
                    disabled={blockedReason !== null}
                    title={blockedReason ?? `Delete ${entry.name}`}
                    onClick={() => deleteMasterPage(entry.id)}
                    className={CONTROL_BUTTON}
                  >
                    Delete
                  </button>
                </div>
                {blockedReason !== null && (
                  <p
                    id={deleteReasonId}
                    data-testid="master-delete-reason"
                    className="text-[10px] text-neutral-400"
                  >
                    {blockedReason}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-1 flex flex-col gap-1 px-1">
        <button
          type="button"
          data-testid="master-clear"
          disabled={activeMasterId === null}
          onClick={() => assignMasterPage(null)}
          className={CONTROL_BUTTON}
        >
          Clear on {pageLabel}
        </button>
        {warnings.map((entry) => (
          <p
            key={entry.id}
            data-testid="master-unassigned-warning"
            data-master-id={entry.id}
            role="status"
            className="text-[10px] text-amber-400"
          >
            {unassignedTokenWarning(entry)}
          </p>
        ))}
      </div>
    </section>
  );
}
