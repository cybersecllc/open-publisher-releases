import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import {
  TEMPLATE_MANIFEST,
  createTemplate,
  type TemplateId,
  type TemplateManifestEntry,
} from "@opub/templates";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";

import { useModalFocus } from "../a11y/dialogFocus.js";
import { PageCanvas } from "../canvas/PageCanvas.js";
import { useFontRegistry } from "../hooks/useBundledFonts.js";
import { describeOpubError } from "../io/errors.js";
import { downloadBytes, readFileBytes } from "../io/files.js";
import { useIoStore } from "../io/index.js";
import {
  clearRecentDocumentsEverywhere,
  forgetRecentDocumentEverywhere,
  useRecentDocuments,
  type RecentDocumentEntry,
} from "../io/recentDocuments.js";
import { openRecentDocument, replaceDocumentWhenClean } from "../io/session.js";
import { showToast } from "../state/toastStore.js";
import { RecentDocumentsRow } from "./RecentDocumentsMenu.js";
import {
  customTemplateKey,
  customTemplateRow,
  groupTemplatePickerRows,
  templatePickerRows,
  type CustomTemplateSummary,
  type TemplatePickerGroup,
  type TemplatePickerRow,
} from "../templates/picker.js";
import {
  getCustomTemplateStore,
  reviveCustomTemplate,
  type CustomTemplateRecord,
} from "../templates/customTemplates.js";
import {
  exportTemplateFile,
  importTemplateFile,
  templateFileName,
} from "../templates/portableTemplates.js";
import { executeTemplateCommand } from "../templates/commands.js";
import { cloneDocument, layoutTemplatePreview } from "../templates/preview.js";
import { previewAssetUrls } from "../templates/previewAssets.js";
import {
  readShowTemplatesOnStartup,
  writeShowTemplatesOnStartup,
} from "../state/startupTemplates.js";

/**
 * Template picker: nine built-in documents from `@opub/templates`, plus the documents the user has
 * saved as templates.
 *
 * Every card previews through the editor's real pipeline (`cloneDocument` → `layoutDocument` →
 * `PageCanvas`). The card owns its own copy of the template document, so layout and SVG rendering
 * cannot touch the document that is open on the pasteboard. The picker itself never mutates editor
 * state; choosing a card dispatches a typed `TemplateCommand`, and the command is what replaces the
 * open document.
 *
 * The modal is gated on the shared font registry: without it there is no layout and therefore no
 * preview, so the card grid waits (the E2E convention is the same 30 s ceiling as `openEditor`).
 */

/** The picker needs the same cold-runner headroom as the editor's font gate (30 s). */
export const TEMPLATE_PICKER_FONT_TIMEOUT_MS = 30_000;

interface PickerItem {
  readonly row: TemplatePickerRow;
  /** Independent copy used only for the preview. */
  readonly document: Document;
  readonly assets: Readonly<Record<string, Uint8Array>>;
  /** The stored record behind a custom card; absent for built-ins. */
  readonly record?: CustomTemplateRecord;
}

function builtinItems(manifest: readonly TemplateManifestEntry[]): PickerItem[] {
  return templatePickerRows(manifest).map((row) => {
    const document = cloneDocument(createTemplate(row.id as TemplateId));
    return { row, document, assets: {} };
  });
}

function customItem(record: CustomTemplateRecord): PickerItem {
  const summary: CustomTemplateSummary = {
    id: record.id,
    name: record.name,
    description: record.description,
    pageCount: record.document.pages.length,
    savedAtIso: record.savedAtIso,
  };
  return {
    row: customTemplateRow(summary),
    // The store already hands back a clone, but preview code must be independent by construction.
    document: cloneDocument(record.document),
    assets: record.assets,
    record,
  };
}

function mimeByIdFromDocument(document: Document): Record<string, string | undefined> {
  const mime: Record<string, string | undefined> = {};
  for (const [assetId, entry] of Object.entries(document.assets)) mime[assetId] = entry.mimeType;
  return mime;
}

/**
 * Object URLs for one preview's image assets, revoked when the card unmounts.
 *
 * Every asset goes through {@link previewAssetUrls}, which runs the shared SVG sanitiser: an
 * `.opub-template` from another machine is untrusted input, and a card must not be the one place
 * that mints a `blob:` URL for bytes the editor's own asset path would refuse (#502).
 */
function usePreviewAssetUrls(
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
): Readonly<Record<string, string>> {
  const [urls, setUrls] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    const next = previewAssetUrls(mimeByIdFromDocument(document), assets);
    setUrls(next);
    return () => {
      for (const url of Object.values(next)) URL.revokeObjectURL(url);
    };
  }, [document, assets]);

  return urls;
}

function TemplatePreview({
  document,
  assets,
}: {
  readonly document: Document;
  readonly assets: Readonly<Record<string, Uint8Array>>;
}) {
  const fontState = useFontRegistry();
  const registry = fontState.status === "ready" ? fontState.registry : null;
  const urls = usePreviewAssetUrls(document, assets);

  const layout = useMemo<LayoutResult | null>(() => {
    if (registry === null) return null;
    try {
      return layoutTemplatePreview(document, registry);
    } catch (error) {
      console.warn("Could not lay out a template preview:", error);
      return null;
    }
  }, [document, registry]);

  if (layout === null || registry === null) {
    return (
      <span data-testid="template-preview-waiting" className="text-[11px] text-neutral-400">
        Preview unavailable
      </span>
    );
  }

  const widthPt = document.pageSetup.widthPt;
  const heightPt = document.pageSetup.heightPt;
  const pixelWidth = widthPt > heightPt ? 168 : 118;
  const pixelHeight = Math.round((pixelWidth * heightPt) / widthPt);

  return (
    <span data-testid="template-preview" className="inline-flex">
      <PageCanvas
        document={document}
        layout={layout}
        registry={registry}
        pageIndex={0}
        pixelWidth={pixelWidth}
        pixelHeight={pixelHeight}
        showGuides={false}
        showBleed={false}
        assets={urls}
        aria-label="Template preview"
      />
    </span>
  );
}

function TemplateCard({
  item,
  selected,
  autofocus,
  onSelect,
  onExport,
}: {
  readonly item: PickerItem;
  readonly selected: boolean;
  readonly autofocus?: boolean;
  readonly onSelect: (key: string) => void;
  /** Present for custom cards only: offers the template as a portable file (issue #198). */
  readonly onExport?: (item: PickerItem) => void;
}) {
  return (
    <div data-testid="template-card" data-template-id={item.row.id} className="flex flex-col gap-1">
      <button
        type="button"
        data-testid="template-row"
        data-template-id={item.row.id}
        data-template-source={item.row.source}
        data-template-key={item.row.key}
        data-autofocus={autofocus === true ? true : undefined}
        aria-pressed={selected}
        onClick={() => onSelect(item.row.key)}
        className={`flex w-full flex-col overflow-hidden rounded border text-left transition ${
          selected
            ? "border-indigo-400 bg-neutral-700 ring-1 ring-indigo-400"
            : "border-neutral-700 bg-neutral-800 hover:border-neutral-500 hover:bg-neutral-700"
        }`}
      >
        <span className="flex h-40 w-full items-center justify-center overflow-hidden bg-neutral-950">
          <TemplatePreview document={item.document} assets={item.assets} />
        </span>
        <span className="flex flex-col gap-0.5 px-2 py-1.5">
          <span data-testid="template-row-title" className="text-xs font-medium text-neutral-100">
            {item.row.title}
          </span>
          <span
            data-testid="template-row-description"
            className="line-clamp-2 text-[11px] leading-snug text-neutral-300"
          >
            {item.row.description}
          </span>
          <span data-testid="template-row-pages" className="text-[10px] text-neutral-300">
            {item.row.pageCount} page{item.row.pageCount === 1 ? "" : "s"}
          </span>
        </span>
      </button>
      {/* A sibling of the card button, never a child: nested buttons are invalid HTML and a
          keyboard user would have no way to reach the second one. */}
      {onExport === undefined ? null : (
        <button
          type="button"
          data-testid="template-export"
          data-template-id={item.row.id}
          className="self-end rounded border border-neutral-600 px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-neutral-700"
          onClick={() => onExport(item)}
        >
          Export .opub-template
        </button>
      )}
    </div>
  );
}

export interface TemplatePickerDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

export function TemplatePickerDialog({ open, onClose }: TemplatePickerDialogProps) {
  const titleId = useId();
  const fontState = useFontRegistry();
  const [builtins] = useState<PickerItem[]>(() => builtinItems(TEMPLATE_MANIFEST));
  const [customs, setCustoms] = useState<PickerItem[]>([]);
  const [customsLoaded, setCustomsLoaded] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Portable-file failures keep the two-part dialog copy (`title` + plain-language `message`) so a
  // rejected `.opub-template` reads like the File → Open dialog, not like a stack trace.
  const [transferError, setTransferError] = useState<{ title: string; message: string } | null>(
    null,
  );
  const importInputRef = useRef<HTMLInputElement | null>(null);
  // Startup preference (#220): the checkbox is the only writer, and it persists on the spot so the
  // next launch honours the choice. Read per open, so a stored opt-out shows as unchecked.
  const [showOnStartup, setShowOnStartup] = useState(() => readShowTemplatesOnStartup());
  // Recent documents (issue #478). The picker binds to the same store and opens through the same
  // `openRecentDocument` as File → Open Recent, so the two surfaces cannot disagree about the list
  // or about the unsaved-changes guard. `ioBusy` also counts: an open or save already in flight
  // would make a second click a no-op, which reads as a broken button.
  const recentEntries = useRecentDocuments((state) => state.entries);
  const ioBusy = useIoStore((state) => state.busy);
  const recentBusy = busy || ioBusy;

  // Modal focus contract (#40, A10): the picker takes focus (on the selected card), keeps Tab
  // inside itself, and returns focus to its trigger when it closes.
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocus(open, dialogRef);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCustomsLoaded(false);
    setError(null);
    setTransferError(null);
    setBusy(false);
    setSelectedKey((current) => current ?? builtins[0]?.row.key ?? null);

    void (async () => {
      try {
        const raw = await getCustomTemplateStore().list();
        const items: PickerItem[] = [];
        for (const record of raw) {
          try {
            items.push(customItem(reviveCustomTemplate(record)));
          } catch (readError) {
            console.warn("Skipping an unreadable saved template:", readError);
          }
        }
        if (!cancelled) setCustoms(items);
      } catch (readError) {
        console.warn("Could not list saved templates:", readError);
      } finally {
        if (!cancelled) setCustomsLoaded(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, builtins]);

  useEffect(() => {
    if (!open) return;
    setShowOnStartup(readShowTemplatesOnStartup());
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  const groups: TemplatePickerGroup[] = useMemo(
    () =>
      groupTemplatePickerRows(
        builtins.map((item) => item.row),
        customs.map((item) => item.row),
      ),
    [builtins, customs],
  );

  const itemsByKey = useMemo(() => {
    const map = new Map<string, PickerItem>();
    for (const item of [...builtins, ...customs]) map.set(item.row.key, item);
    return map;
  }, [builtins, customs]);

  const selected = selectedKey === null ? undefined : itemsByKey.get(selectedKey);

  if (!open) return null;

  const fontsReady = fontState.status === "ready";

  /**
   * The checkbox persists immediately: the preference is about the *next* launch, so there is no
   * "save" step and no unsaved-state to lose when the dialog closes.
   */
  const onToggleStartupPreference = (event: ChangeEvent<HTMLInputElement>) => {
    const enabled = event.target.checked;
    setShowOnStartup(enabled);
    writeShowTemplatesOnStartup(enabled);
  };

  const createFromTemplate = async (item: PickerItem) => {
    setBusy(true);
    setError(null);
    try {
      const outcome =
        item.row.source === "builtin"
          ? await executeTemplateCommand({
              type: "NewDocumentFromTemplate",
              templateId: item.row.id as TemplateId,
            })
          : await executeTemplateCommand({
              type: "NewDocumentFromCustomTemplate",
              templateId: item.row.id,
            });
      if (outcome.kind !== "document-created") throw new Error("The template did not open.");
      onClose();
    } catch (commandError) {
      setError(commandError instanceof Error ? commandError.message : String(commandError));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Choosing a card replaces the open document, so a document with unsaved edits asks first
   * (issue #203): the prompt's Discard runs this same closure, Save writes the `.opub` before the
   * template loads, and Cancel leaves the current document and this picker exactly as they are.
   */
  const onCreate = () => {
    if (selected === undefined || busy) return;
    replaceDocumentWhenClean(
      `the “${selected.row.title}” template`,
      () => void createFromTemplate(selected),
    );
  };

  /**
   * Opening a recent document from the picker (issue #478).
   *
   * The picker closes first: the open may raise the unsaved-changes prompt, and two modals stacked
   * on each other would hand focus to the one underneath. `openRecentDocument` then runs exactly
   * the guard and `.opub` loader the File menu uses — a recent row is a shortcut for an open, not a
   * second way to replace a document.
   */
  const onOpenRecent = (entry: RecentDocumentEntry) => {
    if (recentBusy) return;
    onClose();
    openRecentDocument(entry.path);
  };

  /** Drops a row from both lists; the list re-renders from the store, not from local state. */
  const onForgetRecent = (entry: RecentDocumentEntry) => {
    if (recentBusy) return;
    void forgetRecentDocumentEverywhere(entry.path);
  };

  /** "Clear list": empties the web cache and the shell's persisted list together. */
  const onClearRecent = () => {
    if (recentBusy) return;
    void clearRecentDocumentsEverywhere();
  };

  /**
   * Export one custom card as a portable `.opub-template` (issue #198). The bytes come from the
   * record the card was built from — the same document and assets the picker previews — so what
   * lands on disk is what the user sees, and exporting twice gives byte-identical files.
   */
  const onExport = (item: PickerItem) => {
    const record = item.record;
    if (record === undefined) return;
    setTransferError(null);
    let fileName = templateFileName(record.name);
    try {
      const file = exportTemplateFile(record);
      fileName = file.fileName;
      if (!downloadBytes(file.bytes, file.fileName)) {
        throw new Error("This browser cannot start a download.");
      }
      showToast(`Exported ${file.fileName}`, "success");
    } catch (exportError) {
      const summary = describeOpubError(exportError, { fileName, operation: "save" });
      setTransferError({ title: summary.title, message: summary.message });
    }
  };

  /**
   * Import an `.opub-template` from disk. `importTemplateFile` runs the container's full validation
   * before anything is stored, so a corrupt, unsafe or document-shaped file is refused with the
   * plain-language copy from `io/errors.ts` and the picker's list stays untouched. A good file is
   * saved under a fresh id and appears under Custom straight away, selected and ready to create.
   */
  const onImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset first, so picking the same file twice in a row still fires a change event.
    event.target.value = "";
    if (file === undefined) return;
    setBusy(true);
    setError(null);
    setTransferError(null);
    try {
      const record = importTemplateFile(await readFileBytes(file));
      await getCustomTemplateStore().save(record);
      const item = customItem(record);
      setCustoms((current) => [
        ...current.filter((existing) => existing.row.id !== item.row.id),
        item,
      ]);
      setSelectedKey(item.row.key);
      showToast(`Imported “${record.name}”`, "success");
    } catch (importError) {
      const summary = describeOpubError(importError, { fileName: file.name, operation: "open" });
      setTransferError({ title: summary.title, message: summary.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="template-picker-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        data-testid="template-picker"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-neutral-700 bg-neutral-800 text-sm text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-baseline justify-between border-b border-neutral-700 px-5 py-3">
          <div>
            <h2 id={titleId} className="text-base font-semibold">
              New document from a template
            </h2>
            <p className="mt-0.5 text-xs text-neutral-400">
              Every template is previewed through the editor's layout engine.
            </p>
          </div>
          <button
            type="button"
            data-testid="template-picker-close"
            aria-label="Close template picker"
            disabled={busy}
            className="rounded border border-neutral-600 px-2 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4" data-testid="template-groups">
          {/* Recent documents (issue #478), above the templates and outside the font gate: the row
              is text only, and a user who came back for yesterday's file should not wait on the
              previews. The component renders nothing when the list is empty, so a first launch
              still starts on the starter designs. */}
          <RecentDocumentsRow
            entries={recentEntries}
            busy={recentBusy}
            onOpen={onOpenRecent}
            onForget={onForgetRecent}
            onClear={onClearRecent}
          />
          {!fontsReady ? (
            <p data-testid="template-picker-waiting" className="py-10 text-center text-neutral-400">
              {fontState.status === "error"
                ? `The template previews need the bundled fonts: ${fontState.message}`
                : "Waiting for the bundled fonts to load…"}
            </p>
          ) : (
            <>
              {groups.map((group) => (
                <section
                  key={group.id}
                  data-testid={`template-group-${group.id}`}
                  className="mb-5 last:mb-0"
                >
                  <h3 className="mb-2 text-xs font-semibold tracking-wide text-neutral-400 uppercase">
                    {group.label}
                  </h3>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
                    {group.rows.map((row) => {
                      const item = itemsByKey.get(row.key);
                      if (item === undefined) return null;
                      return (
                        <TemplateCard
                          key={row.key}
                          item={item}
                          selected={row.key === selectedKey}
                          autofocus={row.key === selected?.row.key}
                          onSelect={setSelectedKey}
                          onExport={row.source === "custom" ? onExport : undefined}
                        />
                      );
                    })}
                  </div>
                </section>
              ))}
              {customsLoaded && customs.length === 0 ? (
                <p data-testid="template-custom-empty" className="text-xs text-neutral-400">
                  Save the current document as a template, or import an .opub-template file, to see
                  it here.
                </p>
              ) : null}
            </>
          )}
        </div>

        {/* Import/export failures (issue #198). A rejected `.opub-template` gets the same
            headline-plus-explanation copy as the File → Open dialog, above the actions rather than
            in place of them, so the picker stays usable. */}
        {transferError !== null ? (
          <div
            data-testid="template-transfer-error"
            role="alert"
            className="border-t border-red-900 bg-red-950/60 px-5 py-2 text-xs text-red-200"
          >
            <span className="block font-semibold text-red-100">{transferError.title}</span>
            <span data-testid="template-transfer-error-message">{transferError.message}</span>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-3 border-t border-neutral-700 bg-neutral-900 px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              data-testid="template-picker-selection"
              className="truncate text-xs text-neutral-400"
            >
              {selected === undefined ? "Choose a template" : selected.row.title}
            </span>
            {/* Startup preference (#220). A native checkbox in a label, so it is one tab stop and
                the click target for the text is the box. */}
            <label className="flex shrink-0 items-center gap-1.5 text-xs text-neutral-400">
              <input
                type="checkbox"
                data-testid="template-picker-startup-preference"
                checked={showOnStartup}
                onChange={onToggleStartupPreference}
                className="size-3.5 rounded border border-neutral-600 bg-neutral-900 accent-indigo-500"
              />
              Show this picker on startup
            </label>
          </div>
          <div className="flex items-center gap-2">
            {error !== null ? (
              <span data-testid="template-picker-error" className="mr-2 text-xs text-red-400">
                {error}
              </span>
            ) : null}
            {/* Import (issue #198): a hidden native file input, so the picked bytes reach the same
                hardened reader as File → Open. The visible button is the only tab stop. */}
            <button
              type="button"
              data-testid="template-import"
              disabled={busy}
              className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
              onClick={() => importInputRef.current?.click()}
            >
              Import .opub-template…
            </button>
            <input
              ref={importInputRef}
              type="file"
              data-testid="template-import-input"
              accept=".opub-template"
              className="hidden"
              onChange={(event) => void onImport(event)}
            />
            <button
              type="button"
              data-testid="template-picker-cancel"
              disabled={busy}
              className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="template-create"
              disabled={selected === undefined || busy || !fontsReady}
              className="rounded border border-brand-600 bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-neutral-600 disabled:bg-neutral-700 disabled:text-neutral-400"
              onClick={() => void onCreate()}
            >
              {busy ? "Opening…" : "Create document"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * "Save as template": name and description for the current document.
 *
 * The dialog edits only the two strings; the typed `SaveDocumentAsTemplate` command reads the live
 * document and asset side-car and writes the record, so saving a template cannot race a half-applied
 * document edit.
 */
export interface SaveTemplateDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly defaultName: string;
  readonly onSaved?: (record: CustomTemplateRecord) => void;
}

export function SaveTemplateDialog({
  open,
  onClose,
  defaultName,
  onSaved,
}: SaveTemplateDialogProps) {
  const titleId = useId();
  const [name, setName] = useState(defaultName);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Modal focus contract (#40, A10): focus the name field, keep Tab inside, restore on close.
  const dialogRef = useRef<HTMLFormElement | null>(null);
  useModalFocus(open, dialogRef);

  useEffect(() => {
    if (!open) return;
    setName(defaultName);
    setDescription("");
    setBusy(false);
    setError(null);
  }, [open, defaultName]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await executeTemplateCommand({
        type: "SaveDocumentAsTemplate",
        name,
        description,
      });
      if (outcome.kind !== "template-saved") throw new Error("The template was not saved.");
      onSaved?.(outcome.record);
      onClose();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="save-template-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <form
        ref={dialogRef}
        data-testid="save-template-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-md rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => void onSubmit(event)}
      >
        <h2 id={titleId} className="text-base font-semibold">
          Save as template
        </h2>
        <p className="mt-1 text-xs text-neutral-400">
          The template is saved to this device and listed under Custom in the template picker.
          Export it as an .opub-template file to use it on another computer.
        </p>

        <label className="mt-4 block">
          <span className="mb-1 block text-xs text-neutral-400">Name</span>
          <input
            data-testid="save-template-name"
            value={name}
            autoFocus
            maxLength={120}
            className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-sm"
            onChange={(event) => setName(event.target.value)}
          />
        </label>

        <label className="mt-3 block">
          <span className="mb-1 block text-xs text-neutral-400">Description (optional)</span>
          <textarea
            data-testid="save-template-description"
            value={description}
            rows={3}
            maxLength={400}
            className="w-full resize-none rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-sm"
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>

        {error !== null ? (
          <p data-testid="save-template-error" className="mt-3 text-xs text-red-400">
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="save-template-cancel"
            disabled={busy}
            className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="save-template-submit"
            disabled={busy || name.trim().length === 0}
            className="rounded border border-brand-600 bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-neutral-600 disabled:bg-neutral-700 disabled:text-neutral-400"
          >
            {busy ? "Saving…" : "Save template"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Exported for the picker's tests; maps a persisted record to the row shape it renders. */
export function pickerRowForCustomRecord(record: CustomTemplateRecord): TemplatePickerRow {
  return customTemplateRow({
    id: record.id,
    name: record.name,
    description: record.description,
    pageCount: record.document.pages.length,
    savedAtIso: record.savedAtIso,
  });
}

/** Re-exported for callers that key custom rows without importing the picker module twice. */
export { customTemplateKey };

/** A helper for future E2E specs: the key a custom row is selected by. */
export function customPickerKey(id: string): string {
  return customTemplateKey(id);
}

/** Kept next to the component so a test can assert the manifest it renders against. */
export const PICKER_TEMPLATE_COUNT = TEMPLATE_MANIFEST.length;
