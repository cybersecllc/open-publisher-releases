import { listMergeFields, type CsvTable } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";
import { useEffect, useMemo, useRef, useState } from "react";

import { useAssetUrls } from "../hooks/useAssetUrls.js";
import { useFontRegistry } from "../hooks/useBundledFonts.js";
import { saveBlob } from "../export/index.js";
import {
  checkCsvFileSize,
  csvColumnChip,
  describeCsvTable,
  describeRecordRange,
  diffFields,
  insertMergeToken,
  insertionTargetStoryId,
  previewRecord,
  recordLabel,
  sampleCsvDownload,
  type CsvImportFailure,
  type MergeExportKind,
} from "../mailmerge/index.js";
import { PageCanvas } from "../canvas/index.js";
import { useDocumentStore } from "../state/documentStore.js";
import { useMailMergeStore } from "../state/mailMergeStore.js";

/** Width of one preview page, in CSS px. */
const PREVIEW_WIDTH_PX = 288;

export interface MailMergePanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Opens the existing export dialog on an all-records mode. */
  readonly onExport: (kind: MergeExportKind) => void;
}

const BUTTON =
  "rounded border border-neutral-600 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500 disabled:hover:bg-transparent";

const INPUT =
  "w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 disabled:text-neutral-500";

/**
 * The drawer's vertical insets, in rem — the shell's chrome, not taste.
 *
 * The drawer is rendered from inside `<Toolbar/>`'s subtree (it is a `fixed` panel, so it leaves
 * that row's `h-12` box), and `App` stacks its chrome as one flex column around the panes:
 * `<Toolbar/>` (`h-12` = 3rem, `toolbar`), `<QuickFormatBar/>` (`h-9` = 2.25rem,
 * `quick-format-bar`), then the workspace row, then `<StatusBar/>` (`h-7` = 1.75rem, `status-bar`).
 * `inset-y-0` ignored all of it and covered both bars; these two offsets make the drawer sit
 * exactly in the workspace band — 5.25rem down (past both top bars) and 1.75rem up (on the status
 * bar's top edge) — instead of hiding them behind a z-index. `tests/unit/mailmerge-panel.test.ts`
 * pins the numbers to those three components, so a bar that changes height fails there.
 */
const DRAWER_INSET = "top-[5.25rem] bottom-[1.75rem]";

/** A clickable imported column: same pill as before, now with a hover/focus affordance. */
const COLUMN_CHIP =
  "rounded border border-neutral-600 bg-neutral-700 px-1.5 py-0.5 font-mono text-[11px] text-neutral-200 hover:border-sky-700 hover:bg-sky-900/60 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-neutral-600 disabled:hover:bg-neutral-700";

/** One record's laid-out pages, computed from a copy — never from the open document. */
export type RecordPreviewState =
  | {
      readonly kind: "ready";
      readonly record: ReturnType<typeof previewRecord>;
      readonly layout: ReturnType<typeof layoutDocument>;
    }
  | { readonly kind: "error"; readonly message: string };

/**
 * Expands one record and lays the copy out, turning a layout failure into a value.
 *
 * The panel renders this from a `useMemo`; a thrown error there would unmount the whole editor
 * through React's error path. Returning a discriminated result keeps the failure local to the
 * preview, where it can be shown inline.
 */
export function recordPreviewState(
  document: Parameters<typeof previewRecord>[0],
  table: Parameters<typeof previewRecord>[1],
  recordIndex: number,
  registry: FontRegistry,
): RecordPreviewState {
  try {
    const record = previewRecord(document, table, recordIndex);
    return { kind: "ready", record, layout: layoutDocument(record.document, registry) };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

function RecordPreview({
  table,
  recordIndex,
  registry,
}: {
  readonly table: CsvTable;
  readonly recordIndex: number;
  readonly registry: FontRegistry;
}) {
  const document = useDocumentStore((state) => state.document);
  const mimeById = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(document.assets).map(([assetId, entry]) => [assetId, entry.mimeType]),
      ) as Readonly<Record<string, string>>,
    [document.assets],
  );
  // Blob URLs for the side-car; without them every image frame paints nothing in the preview.
  const assets = useAssetUrls(mimeById);
  const state = useMemo(
    () => recordPreviewState(document, table, recordIndex, registry),
    [document, table, recordIndex, registry],
  );

  if (state.kind === "error") {
    return (
      <p
        data-testid="merge-preview-error"
        role="alert"
        className="rounded border border-red-800 bg-red-950/40 p-2 text-red-300"
      >
        Could not preview this record: {state.message}
      </p>
    );
  }

  const preview = state.record;

  return (
    <div className="space-y-2">
      <div className="flex gap-2 overflow-x-auto pb-1">
        {preview.document.pages.map((page, index) => (
          <div
            key={page.id}
            data-testid="merge-preview-page"
            className="shrink-0 border border-neutral-600 bg-white"
          >
            <PageCanvas
              document={preview.document}
              layout={state.layout}
              registry={registry}
              assets={assets}
              pageIndex={index}
              pixelWidth={PREVIEW_WIDTH_PX}
              pixelHeight={Math.round(
                (PREVIEW_WIDTH_PX * document.pageSetup.heightPt) / document.pageSetup.widthPt,
              )}
              showBleed={false}
              showGuides={false}
              aria-label={`Merge preview page ${index + 1}`}
            />
          </div>
        ))}
      </div>
      {preview.warnings.length > 0 ? (
        <ul
          data-testid="merge-preview-warnings"
          className="list-inside list-disc text-[11px] text-amber-300"
        >
          {preview.warnings.slice(0, 8).map((warning, index) => (
            <li key={`${warning.code}-${warning.field ?? index}`}>{warning.message}</li>
          ))}
        </ul>
      ) : null}
      <p data-testid="merge-preview-record" className="text-[11px] text-neutral-400">
        Record {preview.index + 1} of {preview.total}
      </p>
    </div>
  );
}

/**
 * The mail-merge drawer (issue #36 UI slice): CSV import, field list, record preview and export.
 *
 * The open document is the only source of truth. Previewing calls the engine's `expandDocument` on
 * a one-row table and lays the copy out with `layoutDocument`; nothing here writes `doc.mailMerge`,
 * so switching records cannot reflow or dirty the page the user is editing. The only document edit
 * this panel makes is a deliberate field insert, and that goes through `UpdateText`, the same
 * undoable command every other edit uses.
 */
export function MailMergePanel({ open, onClose, onExport }: MailMergePanelProps) {
  const document = useDocumentStore((state) => state.document);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const executeCommand = useDocumentStore((state) => state.executeCommand);

  const sourceName = useMailMergeStore((state) => state.sourceName);
  const table = useMailMergeStore((state) => state.table);
  const error = useMailMergeStore((state) => state.error);
  const recordIndex = useMailMergeStore((state) => state.recordIndex);
  const rangeStart = useMailMergeStore((state) => state.rangeStart);
  const rangeEnd = useMailMergeStore((state) => state.rangeEnd);
  const loadCsv = useMailMergeStore((state) => state.loadCsv);
  const setRecordIndex = useMailMergeStore((state) => state.setRecordIndex);
  const setRange = useMailMergeStore((state) => state.setRange);
  const clear = useMailMergeStore((state) => state.clear);

  const fontState = useFontRegistry();
  const registry = fontState.status === "ready" ? fontState.registry : null;

  const input = useRef<HTMLInputElement | null>(null);
  const [insertMessage, setInsertMessage] = useState<string | null>(null);
  const [fileError, setFileError] = useState<CsvImportFailure | null>(null);
  const [preview, setPreview] = useState(true);

  const manifest = useMemo(() => listMergeFields(document), [document]);
  const diagnostics = useMemo(
    () => (table === null ? null : diffFields(manifest.names, table.headers)),
    [manifest, table],
  );
  // One chip per imported column, in CSV order: the click target the issue asked for. The chip's
  // token is computed by the engine-backed helper, so a column named for a reserved layout token
  // (`pageNumber`/`pageCount`) is offered disabled instead of inserting a token the paginator owns.
  const columns = useMemo(
    () => (table === null ? [] : table.headers.map((header) => csvColumnChip(header))),
    [table],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (table !== null) setPreview(true);
  }, [table]);

  if (!open) return null;

  const recordCount = table?.rows.length ?? 0;
  const total = recordCount;

  const onFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return;
    setInsertMessage(null);
    setFileError(null);
    // The byte cap runs on `File.size` before `text()`: an oversized pick never enters memory.
    const tooLarge = checkCsvFileSize(file.size);
    if (tooLarge !== null) {
      setFileError(tooLarge);
      return;
    }
    try {
      loadCsv(await file.text(), file.name);
    } catch (readError) {
      setInsertMessage(
        `Could not read ${file.name}: ${readError instanceof Error ? readError.message : String(readError)}`,
      );
    }
  };

  /**
   * Downloads a template CSV for the fields this document binds — the same `listMergeFields`
   * names the field list shows, so reserved `{{pageNumber}}`/`{{pageCount}}` tokens are absent.
   * `sampleCsvDownload` builds the bytes and name; this only hands them to the browser.
   */
  const downloadSampleCsv = (): void => {
    const { blob, fileName } = sampleCsvDownload(document);
    saveBlob(blob, fileName);
  };

  const insert = (field: string): void => {
    const storyId = insertionTargetStoryId(document, activePageIndex, selectedObjectIds);
    if (storyId === null) {
      setInsertMessage("Select a single text frame on the active page, then click a field.");
      return;
    }
    const story = document.stories[storyId];
    if (story === undefined) {
      setInsertMessage(`The selected frame points at missing story “${storyId}”.`);
      return;
    }
    try {
      const next = insertMergeToken(story, field);
      executeCommand({ type: "UpdateText", storyId, paragraphs: next.paragraphs });
      setInsertMessage(`Inserted {{${field}}} into “${storyId}”.`);
    } catch (insertError) {
      setInsertMessage(describeError(insertError));
    }
  };

  return (
    <aside
      data-testid="mail-merge-panel"
      role="dialog"
      aria-modal="false"
      aria-labelledby="mail-merge-title"
      className={`fixed right-0 z-40 flex w-96 max-w-full flex-col gap-4 overflow-y-auto border-l border-neutral-700 bg-neutral-800 p-4 text-xs whitespace-normal text-neutral-200 shadow-2xl ${DRAWER_INSET}`}
    >
      <div className="flex items-baseline justify-between">
        <h2 id="mail-merge-title" className="text-base font-semibold">
          Mail merge
        </h2>
        <button
          type="button"
          data-testid="mail-merge-close"
          aria-label="Close mail merge"
          onClick={onClose}
          className={BUTTON}
        >
          Close
        </button>
      </div>

      <section data-testid="merge-import" className="space-y-2">
        <h3 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
          Data source
        </h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="merge-choose-csv"
            onClick={() => input.current?.click()}
            className={BUTTON}
          >
            Choose CSV…
          </button>
          <button
            type="button"
            data-testid="merge-download-sample"
            title="A five-row template whose columns are the fields this document uses"
            onClick={downloadSampleCsv}
            className={BUTTON}
          >
            Download sample CSV
          </button>
          {table !== null || error !== null || fileError !== null ? (
            <button
              type="button"
              data-testid="merge-clear-csv"
              onClick={() => {
                setFileError(null);
                clear();
              }}
              className={BUTTON}
            >
              Clear
            </button>
          ) : null}
          <input
            ref={input}
            data-testid="merge-file-input"
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              void onFile(file);
              event.target.value = "";
            }}
          />
        </div>

        {table !== null ? (
          <>
            <p data-testid="merge-import-summary" className="text-neutral-300">
              {sourceName ?? "CSV"} · {describeCsvTable(table.headers, recordCount)}
            </p>
            {/* Columns are buttons, not labels (SPEC §3.5): a click inserts that column's token into
                the selected text frame, through the same `insert` path the field list uses. */}
            <ul data-testid="merge-headers" className="flex flex-wrap gap-1">
              {columns.map((column) => (
                <li key={column.header}>
                  <button
                    type="button"
                    data-testid="merge-header"
                    data-field={column.header}
                    data-token={column.token}
                    data-reserved={column.insertable ? undefined : "true"}
                    disabled={!column.insertable}
                    title={
                      column.insertable
                        ? `Insert ${column.token} into the selected text frame`
                        : (column.reason ?? `${column.token} cannot be inserted`)
                    }
                    onClick={() => insert(column.header)}
                    className={COLUMN_CHIP}
                  >
                    {column.header}
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-[11px] text-neutral-400">
              Click a column to insert it into the selected text frame.
            </p>
          </>
        ) : (
          <p className="text-neutral-400">Import a CSV to bind {"{{Field}}"} tokens to records.</p>
        )}

        {fileError !== null ? (
          <p
            data-testid="merge-file-error"
            data-code={fileError.code}
            role="alert"
            className="rounded border border-red-800 bg-red-950/40 p-2 text-red-300"
          >
            {fileError.message}
          </p>
        ) : null}

        {error !== null ? (
          <p
            data-testid="merge-error"
            data-code={error.code}
            data-row={error.row ?? ""}
            role="alert"
            className="rounded border border-red-800 bg-red-950/40 p-2 text-red-300"
          >
            {error.message}
          </p>
        ) : null}
      </section>

      <section data-testid="merge-fields" className="space-y-2">
        <h3 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
          Fields in this document
        </h3>
        {manifest.fields.length === 0 ? (
          <p className="text-neutral-400">No {"{{Field}}"} tokens yet.</p>
        ) : (
          <ul className="flex flex-wrap gap-1">
            {manifest.fields.map((field) => (
              <li key={field.name}>
                <button
                  type="button"
                  data-testid="merge-field"
                  data-field={field.name}
                  title={`Insert {{${field.name}}} into the selected text frame (${field.occurrences} use${field.occurrences === 1 ? "" : "s"})`}
                  onClick={() => insert(field.name)}
                  className="rounded border border-sky-700 bg-sky-950/40 px-1.5 py-0.5 font-mono text-[11px] text-sky-200 hover:bg-sky-900/60"
                >
                  {`{{${field.name}}}`}
                </button>
              </li>
            ))}
          </ul>
        )}
        {insertMessage !== null ? (
          <p data-testid="merge-insert-message" className="text-neutral-400">
            {insertMessage}
          </p>
        ) : null}

        {diagnostics !== null &&
        (diagnostics.csvOnly.length > 0 || diagnostics.documentOnly.length > 0) ? (
          <ul data-testid="merge-field-warnings" className="space-y-1">
            {diagnostics.documentOnly.map((name) => (
              <li
                key={`doc-${name}`}
                data-testid="merge-warning-document-only"
                className="rounded bg-amber-950/40 px-2 py-1 text-amber-300"
              >
                “{name}” is used in the document but the CSV has no column for it.
              </li>
            ))}
            {diagnostics.csvOnly.map((name) => (
              <li
                key={`csv-${name}`}
                data-testid="merge-warning-csv-only"
                className="rounded bg-neutral-700/60 px-2 py-1 text-neutral-300"
              >
                “{name}” is in the CSV but this document never uses it.
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section data-testid="merge-preview" className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
            Preview
          </h3>
          <label className="flex items-center gap-1 text-neutral-400">
            <input
              data-testid="merge-preview-toggle"
              type="checkbox"
              checked={preview}
              disabled={table === null || recordCount === 0}
              onChange={(event) => setPreview(event.target.checked)}
            />
            Show preview
          </label>
        </div>

        {table === null || recordCount === 0 ? (
          <p className="text-neutral-400">Import a CSV with at least one record to preview.</p>
        ) : (
          <>
            <div className="flex items-end gap-2">
              <label className="flex-1">
                <span className="mb-1 block text-[11px] text-neutral-400">From record</span>
                <input
                  data-testid="merge-range-start"
                  type="number"
                  min={1}
                  max={recordCount}
                  value={rangeStart + 1}
                  aria-label="First record to preview and export"
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (!Number.isFinite(next) || event.target.value === "") return;
                    const start = Math.min(recordCount - 1, Math.max(0, Math.trunc(next) - 1));
                    setRange(start, rangeEnd);
                  }}
                  className={INPUT}
                />
              </label>
              <label className="flex-1">
                <span className="mb-1 block text-[11px] text-neutral-400">To record</span>
                <input
                  data-testid="merge-range-end"
                  type="number"
                  min={1}
                  max={recordCount}
                  value={rangeEnd + 1}
                  aria-label="Last record to preview and export"
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (!Number.isFinite(next) || event.target.value === "") return;
                    const end = Math.min(recordCount - 1, Math.max(0, Math.trunc(next) - 1));
                    setRange(rangeStart, end);
                  }}
                  className={INPUT}
                />
              </label>
            </div>
            <p data-testid="merge-range-summary" className="text-[11px] text-neutral-400">
              {describeRecordRange({ start: rangeStart, end: rangeEnd }, recordCount)} — preview and
              export these records.
            </p>

            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="merge-record-prev"
                aria-label="Previous record"
                disabled={recordIndex <= rangeStart}
                onClick={() => setRecordIndex(recordIndex - 1)}
                className={BUTTON}
              >
                ‹
              </button>
              <span data-testid="merge-record-label" className="min-w-28 text-center tabular-nums">
                {recordLabel(recordIndex, total)}
              </span>
              <button
                type="button"
                data-testid="merge-record-next"
                aria-label="Next record"
                disabled={recordIndex >= rangeEnd}
                onClick={() => setRecordIndex(recordIndex + 1)}
                className={BUTTON}
              >
                ›
              </button>
            </div>

            {preview ? (
              registry === null ? (
                <p data-testid="merge-preview-waiting" className="text-neutral-400">
                  Waiting for the document's fonts to load…
                </p>
              ) : (
                <RecordPreview table={table} recordIndex={recordIndex} registry={registry} />
              )
            ) : null}
          </>
        )}
      </section>

      <section data-testid="merge-export" className="space-y-2">
        <h3 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">Export</h3>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            data-testid="merge-export-pdf"
            disabled={table === null || recordCount === 0}
            onClick={() => onExport("pdf")}
            className={BUTTON}
          >
            All records as one PDF
          </button>
          <button
            type="button"
            data-testid="merge-export-zip"
            disabled={table === null || recordCount === 0}
            onClick={() => onExport("zip")}
            className={BUTTON}
          >
            ZIP of per-record PDFs
          </button>
        </div>
        <p className="text-[11px] text-neutral-400">
          Opens the export dialog with all-records options selected.
        </p>
      </section>
    </aside>
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
