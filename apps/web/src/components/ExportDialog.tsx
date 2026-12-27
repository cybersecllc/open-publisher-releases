import { createBrowserImageDownsampler } from "@opub/pdf/image-optimize-browser";
import { DEFAULT_JPEG_QUALITY } from "@opub/pdf/raster-browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useModalFocus } from "../a11y/dialogFocus.js";
import { ExportSheetPreview } from "./ExportSheetPreview.js";

import {
  buildExportPlan,
  controlsFor,
  createPrintPackage,
  DEFAULT_IMAGE_QUALITY,
  describeExportPlan,
  EXPORT_MODE_LABELS,
  EXPORT_MODES,
  EXPORT_OUTPUT_DESCRIPTIONS,
  EXPORT_OUTPUT_LABELS,
  EXPORT_OUTPUTS,
  EXPORT_PRESET_DESCRIPTIONS,
  EXPORT_PRESET_LABELS,
  EXPORT_PRESETS,
  IMAGE_DPI_LABELS,
  IMAGE_DPIS,
  IMAGE_QUALITY_LABELS,
  IMAGE_QUALITY_OPTIONS,
  isImageOutput,
  loadImageOptions,
  parseImageDpi,
  presetFor,
  printPackageFileName,
  printPackageGate,
  PrintPackageBlockedError,
  presetSettings,
  previewPageCount,
  runExport,
  runPlannedExport,
  saveImage,
  saveImageOptions,
  savePdfForExport,
  saveZip,
  type ExportMode,
  type ExportOutput,
  type ExportPlan,
  type ExportProgress,
  type ImageOptions,
  type ImageQuality,
  type StorageLike,
} from "../export/index.js";
import { useDocumentLayout } from "../hooks/useDocumentLayout.js";
import { OPUB_APP_VERSION } from "../version.js";
import { assetsForDocument, currentAssets } from "../io/assetStore.js";
import { createDocumentFontLoader } from "../io/fontAsset.js";
import {
  mergedPageBudget,
  mergedPdfFileName,
  mergedZipFileName,
  rangeRecordCount,
  runMergeExport,
  selectRecordRange,
  type MergeExportKind,
} from "../mailmerge/index.js";
import { preflightHeadline, usePreflight } from "../preflight/index.js";
import { useMailMergeStore } from "../state/mailMergeStore.js";
import { showToast } from "../state/toastStore.js";

/** Everything the dialog shows between clicks. */
type ExportStatus =
  | { readonly kind: "idle" }
  | {
      readonly kind: "running";
      readonly progress: { readonly stage: string; readonly message: string };
    }
  | { readonly kind: "done"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export interface ExportDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Preselects an all-records mode when a CSV is loaded (the mail-merge panel's export buttons). */
  readonly initialMergeKind?: MergeExportKind | null;
}

/**
 * Export to PDF, PNG or JPEG: output, resolution, page range, progress, download.
 *
 * The dialog owns widget state only — and, via `IMAGE_OPTIONS_STORAGE_KEY`, the one preference it
 * remembers between opens. Which pages a range selects, whether the output needs arrangement
 * controls, what the images will be called and how big they will be are `../export/plan.ts`'s
 * `buildExportPlan` (unit-tested), and the run is `runPlannedExport`, which routes a PDF to `runExport`
 * and an image job to the browser rasteriser. The `controlsFor(...)` flags decide what is on screen,
 * so a control that would have no effect for the chosen output is not rendered at all.
 */
export function ExportDialog({ open, onClose, initialMergeKind = null }: ExportDialogProps) {
  const documentLayout = useDocumentLayout();
  const preflight = usePreflight();
  const mergeTable = useMailMergeStore((state) => state.table);
  const mergeRangeStart = useMailMergeStore((state) => state.rangeStart);
  const mergeRangeEnd = useMailMergeStore((state) => state.rangeEnd);
  const [imageOptions, setImageOptions] = useState<ImageOptions>(() =>
    loadImageOptions(browserStorage()),
  );
  const [quality, setQuality] = useState<number>(DEFAULT_JPEG_QUALITY);
  const [imageQuality, setImageQuality] = useState<ImageQuality>(DEFAULT_IMAGE_QUALITY);
  const [mode, setMode] = useState<ExportMode>("standard");
  const [pageRange, setPageRange] = useState("all");
  const [bleed, setBleed] = useState(false);
  const [crop, setCrop] = useState(false);
  const [registration, setRegistration] = useState(false);
  const [rows, setRows] = useState(5);
  const [cols, setCols] = useState(2);
  const [mergeKind, setMergeKind] = useState<"none" | MergeExportKind>("none");
  const [status, setStatus] = useState<ExportStatus>({ kind: "idle" });

  /** The in-flight export, if any: its controller and the run id that owns status updates. */
  const runRef = useRef<{ controller: AbortController; runId: number } | null>(null);
  /** False once the dialog has unmounted; every async continuation checks it before setState. */
  const mountedRef = useRef(true);
  const nextRunId = useRef(0);

  /**
   * The exporter's face loader: an embedded font is served from the document's own bytes (by asset
   * id), a bundled face from `/fonts` — issue #477. Without this an export that used an imported
   * font would ask for `/fonts/asset_ab12….ttf` and fail although the canvas had painted it.
   */
  const loadFont = useMemo(() => createDocumentFontLoader(), []);

  /**
   * The browser raster backend for M9.2 downsampling: `createImageBitmap` + `OffscreenCanvas` (or
   * a detached `<canvas>`). Memoised so a re-render keeps the same function identity, and never
   * imported from the package barrel, which must stay free of canvas globals.
   */
  const downsampleImage = useMemo(() => createBrowserImageDownsampler(), []);

  // Modal focus contract (#40, A10): focus moves to the first control, Tab stays inside, and
  // closing returns focus to the toolbar button that opened the dialog.
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocus(open, dialogRef);

  const running = status.kind === "running";
  /**
   * The print-package gate is the export gate (#495): the same preflight report, so the two buttons
   * cannot disagree, and `null` (fonts still loading) disables packaging rather than guessing.
   */
  const printGate = printPackageGate(preflight);
  const pageCount = documentLayout?.document.pages.length ?? 0;
  const output = imageOptions.output;
  const controls = controlsFor(output);
  // The preset the current options describe, so the selector cannot claim a preset the form is not
  // actually producing. `null` is "Custom".
  const activePreset = presetFor({
    output,
    dpi: imageOptions.dpi,
    mode,
    bleed,
    crop,
    rows,
    cols,
  });
  // Mail merge writes PDFs; an image export has no page arrangement for records to land on.
  const mergeOutput = !isImageOutput(output);

  // The remembered output/resolution, so the next open starts where the last one ended.
  useEffect(() => {
    saveImageOptions(browserStorage(), imageOptions);
  }, [imageOptions]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // Unmounting must not download or setState: abort the run and drop its ownership first.
      mountedRef.current = false;
      runRef.current?.controller.abort();
      runRef.current = null;
    };
  }, []);

  /** True only while `runId` is the run this component is still mounting and showing. */
  const isActiveRun = (runId: number): boolean =>
    mountedRef.current && runRef.current?.runId === runId;

  const cancelExport = useCallback((): void => {
    const run = runRef.current;
    if (run === null) return;
    run.controller.abort();
    runRef.current = null;
    setStatus({ kind: "idle" });
  }, []);

  // A fresh open always starts from a clean slate; a running export is never cancelled by it.
  useEffect(() => {
    if (!open) return;
    setStatus({ kind: "idle" });
    setMergeKind(initialMergeKind ?? "none");
  }, [open, initialMergeKind]);

  const recordCount = mergeTable?.rows.length ?? 0;
  const mergeTableInRange =
    mergeTable === null
      ? null
      : selectRecordRange(mergeTable, { start: mergeRangeStart, end: mergeRangeEnd });
  const mergeCount =
    mergeTable === null ? 0 : rangeRecordCount({ start: mergeRangeStart, end: mergeRangeEnd });
  const mergeAvailable = mergeOutput && mergeTableInRange !== null && mergeCount > 0;
  const mergeScopeLabel =
    mergeCount === recordCount ? `All ${mergeCount}` : `Selected ${mergeCount} of ${recordCount}`;
  const mergeMode: "none" | MergeExportKind = mergeAvailable ? mergeKind : "none";

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // Escape aborts a run (the same path as "Cancel export") and only closes when idle.
      if (runRef.current !== null) cancelExport();
      else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, cancelExport, onClose]);

  if (!open) return null;

  const draft = {
    mode,
    pageRange,
    bleed,
    crop,
    registration,
    rows,
    cols,
    imageQuality,
    pageCount,
    title: documentLayout?.document.title ?? "document",
  };

  // The page size the images will be measured from. The rasteriser reads each page's MediaBox;
  // this is the same `pageSetup` the layout and the PDF export are built from, so the pixel
  // preview matches what the engine will produce.
  const pageSetup = documentLayout?.document.pageSetup;
  const pageWidthPt = pageSetup?.widthPt ?? 612;
  const pageHeightPt = pageSetup?.heightPt ?? 792;

  // The job the current form describes, when the form is valid: drives the summary line only.
  let plan: ExportPlan | null = null;
  let planError: string | null = null;
  try {
    plan =
      pageCount > 0
        ? buildExportPlan({
            options: imageOptions,
            form: draft,
            pageWidthPt,
            pageHeightPt,
            quality,
          })
        : null;
  } catch (error) {
    planError = errorMessage(error);
  }

  let mergeSummary: string | null = null;
  let mergeBudgetError: string | null = null;
  if (mergeMode !== "none" && documentLayout !== null) {
    try {
      const budget = mergedPageBudget(mergeCount, pageCount);
      mergeSummary = `${budget.recordCount} record${budget.recordCount === 1 ? "" : "s"} × ${budget.pagesPerRecord} page${budget.pagesPerRecord === 1 ? "" : "s"} = ${budget.totalPages} PDF page${budget.totalPages === 1 ? "" : "s"} · ${
        mergeMode === "zip"
          ? mergedZipFileName(documentLayout.document.title)
          : mergedPdfFileName(documentLayout.document.title)
      }`;
    } catch (error) {
      mergeBudgetError = errorMessage(error);
    }
  }

  const close = (): void => {
    if (!running) onClose();
  };

  /**
   * A preset writes the same fields the detailed controls below write, one `setState` per field:
   * nothing here builds a request or skips a check, so a preset the form cannot honour (an
   * out-of-range page range, a blocked preflight) still blocks Export exactly as before.
   * `"custom"` is the selector's own value and changes nothing.
   */
  const applyPreset = (value: string): void => {
    const preset = EXPORT_PRESETS.find((candidate) => candidate === value);
    if (preset === undefined) return;
    const settings = presetSettings(preset);
    setImageOptions({ output: settings.output, dpi: settings.dpi });
    setMode(settings.mode);
    setBleed(settings.bleed);
    setCrop(settings.crop);
    setRows(settings.rows);
    setCols(settings.cols);
  };

  const startExport = async (): Promise<void> => {
    if (documentLayout === null) return;

    // Every run owns a controller and an id: stale continuations never touch this dialog.
    const controller = new AbortController();
    const runId = ++nextRunId.current;
    runRef.current = { controller, runId };
    const setRunStatus = (next: ExportStatus): void => {
      if (isActiveRun(runId)) setStatus(next);
    };
    const onProgress = (progress: ExportProgress): void =>
      setRunStatus({ kind: "running", progress });
    const finish = (): void => {
      if (runRef.current?.runId === runId) runRef.current = null;
    };
    /**
     * A finished export is reported twice on purpose (#274): inline, next to the controls the user
     * is still looking at, and as a shell-wide toast for when the dialog closes. The success toast
     * names the file that was written; the failure toast carries the same message the inline line
     * shows, so neither can drift from the other.
     */
    const announce = (
      setter: (next: ExportStatus) => void,
      tone: "success" | "error",
      message: string,
    ): void => {
      setter(tone === "error" ? { kind: "error", message } : { kind: "done", message });
      showToast(message, tone);
    };

    if (mergeMode !== "none" && mergeTableInRange !== null) {
      setStatus({ kind: "running", progress: { stage: "rendering", message: "Starting…" } });
      try {
        const result = await runMergeExport({
          document: documentLayout.document,
          table: mergeTableInRange,
          registry: documentLayout.registry,
          kind: mergeMode,
          loadFont,
          images: assetsForDocument(documentLayout.document, currentAssets()),
          onProgress,
          signal: controller.signal,
        });
        // The merged PDF is re-parsed inside runMergeExport; the ZIP holds runExport's bytes.
        // A cancelled or unmounted run must not download, even if the bytes arrived anyway.
        // Both take the desktop app's native Save dialog when there is one — PDF (#183) and
        // ZIP (#463) — and fall back to the browser download otherwise.
        if (!isActiveRun(runId)) return;
        let cancelled = false;
        if (result.kind === "zip")
          cancelled = (await saveZip(result.bytes, result.fileName)) === "cancelled";
        else cancelled = (await savePdfForExport(result.bytes, result.fileName)) === "cancelled";
        if (!isActiveRun(runId)) return;
        // A cancelled native dialog wrote nothing: no error line, no false "Saved".
        if (cancelled) {
          setRunStatus({ kind: "idle" });
          return;
        }
        announce(
          setStatus,
          "success",
          `Saved ${result.fileName} (${result.pageCount} page${result.pageCount === 1 ? "" : "s"}).`,
        );
      } catch (error) {
        if (controller.signal.aborted || !isActiveRun(runId)) return;
        announce(setStatus, "error", errorMessage(error));
      } finally {
        finish();
      }
      return;
    }

    if (plan === null) {
      announce(setRunStatus, "error", planError ?? "This document has no pages to export.");
      finish();
      return;
    }

    const document = documentLayout.document;
    const layout = documentLayout.layout;
    setStatus({ kind: "running", progress: { stage: "rendering", message: "Starting…" } });
    try {
      const result = await runPlannedExport({
        plan,
        // The same render the PDF button uses, with the same fonts and the same image bytes: the
        // images can only be as right as the PDF they are painted from.
        producePdf: async (request) =>
          (
            await runExport(document, layout, {
              request,
              loadFont,
              // Only the assets the exported document references: a frame with no bytes throws.
              images: assetsForDocument(document, currentAssets()),
              // Photos are re-encoded at export time for a PDF; an image-per-page export must not
              // pre-shrink the source it is about to rasterise at the chosen dpi.
              ...(plan.kind === "pdf" ? { downsampleImage } : {}),
              onProgress: (progress) =>
                setRunStatus({
                  kind: "running",
                  progress: { stage: "rendering", message: progress.message },
                }),
            })
          ).bytes,
        // A cancelled or unmounted run must not write a file, even if the bytes arrived anyway.
        // On desktop this opens the native Save PDF dialog, then writes the very bytes
        // `runExport` just produced (#183); `false` means the dialog was cancelled.
        savePdf: async (bytes, fileName) => {
          if (!isActiveRun(runId)) return false;
          return (await savePdfForExport(bytes, fileName)) === "saved";
        },
        // One image per page, so each page gets its own save — on desktop a native Save image
        // dialog pre-filled with that page's numbered name (#463). `false` stops the loop when the
        // user cancels, so the remaining pages are not written and nothing is thrown.
        save: async (file) => {
          if (!isActiveRun(runId)) return false;
          return (await saveImage(file.bytes, file.mimeType, file.fileName)) !== "cancelled";
        },
        onProgress: (progress) => setRunStatus({ kind: "running", progress }),
      });
      if (!isActiveRun(runId)) return;
      // A cancelled native Save PDF dialog wrote nothing: no error, no false "Saved" (#183).
      if (result.kind === "pdf" && !result.saved) {
        setRunStatus({ kind: "idle" });
        return;
      }
      // Same rule for images (#463): a cancelled Save image dialog stops the run, so only the
      // images that were actually written may be announced — and none at all is silence.
      if (result.kind === "image" && result.cancelled) {
        if (result.saved === 0) {
          setRunStatus({ kind: "idle" });
          return;
        }
        announce(
          setRunStatus,
          "success",
          `Saved ${result.saved} of ${result.files.length} ${result.format.toUpperCase()} image${result.files.length === 1 ? "" : "s"} at ${result.dpi} dpi; the remaining save dialogs were cancelled.`,
        );
        return;
      }
      announce(
        setRunStatus,
        "success",
        result.kind === "pdf"
          ? `Saved ${result.fileName} (${result.pageCount} page${result.pageCount === 1 ? "" : "s"}).`
          : `Saved ${result.files.length} ${result.format.toUpperCase()} image${result.files.length === 1 ? "" : "s"} at ${result.dpi} dpi.`,
      );
    } catch (error) {
      if (!isActiveRun(runId)) return;
      announce(setRunStatus, "error", errorMessage(error));
    } finally {
      finish();
    }
  };

  /**
   * "Package for print shop" (#495): one ZIP with the print-ready PDF, the `.opub` source, the font
   * binaries and OFL notices the layout used, and `PRINT-INSTRUCTIONS.txt`. The container writer is
   * `@opub/core`'s `packPrintPackage`; this handler supplies the PDF through the same `runExport`
   * the Export button uses, so the package can never carry a different render.
   */
  const startPrintPackage = async (): Promise<void> => {
    if (documentLayout === null) return;

    const controller = new AbortController();
    const runId = ++nextRunId.current;
    runRef.current = { controller, runId };
    const document = documentLayout.document;
    const layout = documentLayout.layout;
    setStatus({
      kind: "running",
      progress: { stage: "rendering", message: "Packaging for the print shop…" },
    });
    try {
      const result = await createPrintPackage({
        document,
        layout,
        assets: assetsForDocument(document, currentAssets()),
        preflight,
        pageRange,
        registration,
        imageQuality,
        producePdf: async (request) =>
          (
            await runExport(document, layout, {
              request,
              loadFont,
              images: assetsForDocument(document, currentAssets()),
              downsampleImage,
              onProgress: (progress) =>
                setStatus({
                  kind: "running",
                  progress: { stage: "rendering", message: progress.message },
                }),
            })
          ).bytes,
        // The dialog's own face loader already answers embedded assets first and bundled faces from
        // `/fonts`, which is where the OFL notices live too.
        readBundledFile: async (path) => {
          const bytes = await loadFont(path);
          return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        },
        appVersion: OPUB_APP_VERSION,
        now: new Date(),
      });
      if (!isActiveRun(runId)) return;
      // The archive goes through the desktop app's native Save dialog when there is one (#463),
      // and through the browser download otherwise. A cancelled dialog wrote nothing, so the
      // package is not announced as saved.
      if ((await saveZip(result.bytes, result.fileName)) === "cancelled") {
        setStatus({ kind: "idle" });
        return;
      }
      const message = `Packaged ${printPackageFileName(document.title)} — ${result.faces.length} font${result.faces.length === 1 ? "" : "s"}, print PDF and source.`;
      setStatus({ kind: "done", message });
      showToast(message, "success");
    } catch (error) {
      if (controller.signal.aborted || !isActiveRun(runId)) return;
      const message =
        error instanceof PrintPackageBlockedError
          ? `Preflight blocks the print package: ${error.gate.summary}.`
          : errorMessage(error);
      setStatus({ kind: "error", message });
      showToast(message, "error");
    } finally {
      if (runRef.current?.runId === runId) runRef.current = null;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={close}
    >
      <div
        ref={dialogRef}
        data-testid="export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-dialog-title"
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-2xl flex-col overflow-y-auto rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm whitespace-normal text-neutral-200 shadow-2xl md:overflow-hidden"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex shrink-0 items-baseline justify-between">
          <h2 id="export-dialog-title" className="text-base font-semibold">
            Export
          </h2>
          <span data-testid="export-page-count" className="text-xs text-neutral-400">
            {pageCount} page{pageCount === 1 ? "" : "s"}
          </span>
        </div>

        {documentLayout === null ? (
          <p data-testid="export-waiting" className="text-neutral-400">
            Waiting for the document's fonts to load…
          </p>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 md:grid-cols-[minmax(0,1fr)_240px]">
            <div className="max-h-[82vh] min-h-0 space-y-4 overflow-y-auto pr-1">
              <label className="block">
                <span className="mb-1 block text-xs text-neutral-400">What are you making?</span>
                <select
                  data-testid="export-preset"
                  data-autofocus
                  aria-label="Export preset"
                  aria-describedby="export-preset-description"
                  value={activePreset ?? "custom"}
                  disabled={running}
                  onChange={(event) => applyPreset(event.target.value)}
                  className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                >
                  {EXPORT_PRESETS.map((value) => (
                    <option key={value} value={value}>
                      {EXPORT_PRESET_LABELS[value]}
                    </option>
                  ))}
                  <option value="custom">Custom settings</option>
                </select>
                <span
                  id="export-preset-description"
                  data-testid="export-preset-description"
                  className="mt-1 block text-xs text-neutral-400"
                >
                  {activePreset === null
                    ? "Your own combination — change any control below and this follows."
                    : EXPORT_PRESET_DESCRIPTIONS[activePreset]}
                </span>
              </label>

              <label className="block">
                <span className="mb-1 block text-xs text-neutral-400">Format</span>
                <select
                  data-testid="export-output"
                  aria-label="Export format"
                  aria-describedby="export-output-description"
                  value={output}
                  disabled={running}
                  onChange={(event) =>
                    setImageOptions({
                      ...imageOptions,
                      output: event.target.value as ExportOutput,
                    })
                  }
                  className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                >
                  {EXPORT_OUTPUTS.map((value) => (
                    <option key={value} value={value}>
                      {EXPORT_OUTPUT_LABELS[value]}
                    </option>
                  ))}
                </select>
                <span
                  id="export-output-description"
                  data-testid="export-output-description"
                  className="mt-1 block text-xs text-neutral-400"
                >
                  {EXPORT_OUTPUT_DESCRIPTIONS[output]}
                </span>
              </label>

              {controls.arrangement ? (
                <label className="block">
                  <span className="mb-1 block text-xs text-neutral-400">Image quality</span>
                  <select
                    data-testid="export-image-quality"
                    aria-label="Image quality"
                    aria-describedby="export-image-quality-description"
                    value={imageQuality}
                    disabled={running}
                    onChange={(event) => setImageQuality(event.target.value as ImageQuality)}
                    className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                  >
                    {IMAGE_QUALITY_OPTIONS.map((value) => (
                      <option key={value} value={value}>
                        {IMAGE_QUALITY_LABELS[value]}
                      </option>
                    ))}
                  </select>
                  <span
                    id="export-image-quality-description"
                    data-testid="export-image-quality-description"
                    className="mt-1 block text-xs text-neutral-400"
                  >
                    Photos placed smaller than the preset allows are re-encoded on export. The
                    original assets and the page layout are never changed.
                  </span>
                </label>
              ) : null}

              {controls.dpi ? (
                <label className="block">
                  <span className="mb-1 block text-xs text-neutral-400">Resolution</span>
                  <select
                    data-testid="export-dpi"
                    aria-label="Export resolution"
                    value={String(imageOptions.dpi)}
                    disabled={running}
                    onChange={(event) =>
                      setImageOptions({
                        ...imageOptions,
                        dpi: parseImageDpi(event.target.value),
                      })
                    }
                    className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                  >
                    {IMAGE_DPIS.map((dpi) => (
                      <option key={dpi} value={String(dpi)}>
                        {IMAGE_DPI_LABELS[dpi]}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              {controls.quality ? (
                <label className="block">
                  <span className="mb-1 block text-xs text-neutral-400">JPEG quality</span>
                  <input
                    data-testid="export-quality"
                    type="number"
                    min={1}
                    max={100}
                    value={quality}
                    disabled={running}
                    onChange={(event) => setQuality(Number(event.target.value))}
                    className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                  />
                </label>
              ) : null}

              {mergeAvailable ? (
                <label className="block">
                  <span className="mb-1 block text-xs text-neutral-400">Mail merge</span>
                  <select
                    data-testid="export-merge-kind"
                    aria-label="Mail merge export"
                    value={mergeKind}
                    disabled={running}
                    onChange={(event) =>
                      setMergeKind(event.target.value as "none" | MergeExportKind)
                    }
                    className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                  >
                    <option value="none">Current document only</option>
                    <option value="pdf">{mergeScopeLabel} records — one PDF</option>
                    <option value="zip">{mergeScopeLabel} records — ZIP of PDFs</option>
                  </select>
                </label>
              ) : null}

              {mergeMode === "none" ? (
                <>
                  {controls.arrangement ? (
                    <>
                      <label className="block">
                        <span className="mb-1 block text-xs text-neutral-400">Layout</span>
                        <select
                          data-testid="export-mode"
                          aria-label="Export layout"
                          value={mode}
                          disabled={running}
                          onChange={(event) => setMode(event.target.value as ExportMode)}
                          className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                        >
                          {EXPORT_MODES.map((value) => (
                            <option key={value} value={value}>
                              {EXPORT_MODE_LABELS[value]}
                            </option>
                          ))}
                        </select>
                      </label>

                      {mode === "nup" ? (
                        <div className="flex gap-3">
                          <label className="flex-1">
                            <span className="mb-1 block text-xs text-neutral-400">Rows</span>
                            <input
                              data-testid="export-rows"
                              type="number"
                              min={1}
                              value={rows}
                              disabled={running}
                              onChange={(event) => setRows(Number(event.target.value))}
                              className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                            />
                          </label>
                          <label className="flex-1">
                            <span className="mb-1 block text-xs text-neutral-400">Columns</span>
                            <input
                              data-testid="export-cols"
                              type="number"
                              min={1}
                              value={cols}
                              disabled={running}
                              onChange={(event) => setCols(Number(event.target.value))}
                              className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                            />
                          </label>
                        </div>
                      ) : null}
                    </>
                  ) : null}

                  <label className="block">
                    <span className="mb-1 block text-xs text-neutral-400">Pages</span>
                    <input
                      data-testid="export-page-range"
                      aria-label="Page range"
                      placeholder="all, 3, or 1-4,7"
                      value={pageRange}
                      disabled={running}
                      onChange={(event) => setPageRange(event.target.value)}
                      className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1"
                    />
                  </label>

                  {controls.arrangement ? (
                    <fieldset className="space-y-1">
                      <legend className="mb-1 text-xs text-neutral-400">Print marks</legend>
                      <label className="flex items-center gap-2">
                        <input
                          data-testid="export-bleed"
                          type="checkbox"
                          checked={bleed || crop || registration}
                          disabled={running || crop || registration}
                          onChange={(event) => setBleed(event.target.checked)}
                        />
                        <span>Bleed (0.125 in)</span>
                      </label>
                      <label className="flex items-center gap-2">
                        <input
                          data-testid="export-crop"
                          type="checkbox"
                          checked={crop}
                          disabled={running}
                          onChange={(event) => setCrop(event.target.checked)}
                        />
                        <span>Crop marks</span>
                      </label>
                      {/* Registration marks sit in the bleed band too, so ticking this also turns
                        bleed on — the request builder normalises the same way. */}
                      <label className="flex items-center gap-2">
                        <input
                          data-testid="export-registration"
                          type="checkbox"
                          checked={registration}
                          disabled={running}
                          onChange={(event) => {
                            setRegistration(event.target.checked);
                            if (event.target.checked) setBleed(true);
                          }}
                        />
                        <span>Registration marks</span>
                      </label>
                    </fieldset>
                  ) : null}
                </>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-col gap-3 md:border-l md:border-neutral-700/60 md:pl-4">
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
                {mergeMode === "none" ? (
                  <>
                    {controls.arrangement ? (
                      // A diagram of the imposition the export will produce, from the dialog's live form.
                      <ExportSheetPreview
                        input={{
                          pageCount: previewPageCount(pageRange, pageCount),
                          mode,
                          rows,
                          cols,
                          pageWidthPt,
                          pageHeightPt,
                          bleed: bleed || crop || registration,
                          crop,
                        }}
                      />
                    ) : null}

                    <p data-testid="export-summary" className="text-xs text-neutral-400">
                      {plan === null
                        ? (planError ?? "This document has no pages to export.")
                        : describeExportPlan(plan)}
                    </p>
                  </>
                ) : (
                  <p data-testid="export-merge-summary" className="text-xs text-neutral-400">
                    {mergeBudgetError ?? mergeSummary ?? "The mail-merge table has no records."}
                  </p>
                )}

                {preflight === null ? (
                  <p
                    data-testid="export-preflight"
                    role="status"
                    className="text-xs text-neutral-400"
                  >
                    Preflight: waiting for the document's fonts to load.
                  </p>
                ) : (
                  <p
                    data-testid="export-preflight"
                    data-blocked={preflight.canExport ? "false" : "true"}
                    role="status"
                    className={
                      preflight.canExport
                        ? "text-xs text-neutral-400"
                        : "text-xs font-medium text-red-400"
                    }
                  >
                    {preflight.canExport
                      ? `Preflight: ${preflightHeadline(preflight).toLowerCase()}.`
                      : `Preflight: ${preflightHeadline(preflight)} — fix the blocking issues to export.`}
                  </p>
                )}

                {status.kind === "running" ? (
                  <p
                    data-testid="export-progress"
                    role="status"
                    className="text-xs text-neutral-300"
                  >
                    {status.progress.message}
                  </p>
                ) : null}

                {status.kind === "done" ? (
                  <p data-testid="export-done" role="status" className="text-xs text-emerald-400">
                    {status.message}
                  </p>
                ) : null}

                {status.kind === "error" ? (
                  <p data-testid="export-error" role="alert" className="text-xs text-red-400">
                    {status.message}
                  </p>
                ) : null}
              </div>

              <div className="space-y-2 border-t border-neutral-700 pt-3">
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    data-testid="export-cancel"
                    onClick={running ? cancelExport : close}
                    className="w-full rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700 disabled:opacity-50"
                  >
                    {running ? "Cancel export" : "Cancel"}
                  </button>
                  <button
                    type="button"
                    data-testid="export-package"
                    data-blocked={printGate.canExport ? "false" : "true"}
                    title={
                      printGate.canExport
                        ? "One ZIP with the print-ready PDF, the source, the fonts and print instructions"
                        : `Preflight: ${printGate.summary}`
                    }
                    disabled={running || !printGate.canExport || documentLayout === null}
                    onClick={() => void startPrintPackage()}
                    className="w-full rounded border border-neutral-600 px-3 py-1 text-center text-xs leading-tight hover:bg-neutral-700 disabled:opacity-50"
                  >
                    Package for print shop (.zip)
                  </button>
                  <button
                    type="button"
                    data-testid="export-submit"
                    disabled={
                      running ||
                      (preflight !== null && !preflight.canExport) ||
                      (mergeMode === "none" ? plan === null : mergeBudgetError !== null)
                    }
                    onClick={() => void startExport()}
                    className="w-full rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:opacity-50"
                  >
                    {running ? "Exporting…" : "Export"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `localStorage`, or nothing where the dialog has no DOM (a test render, an SSR pass). */
function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
