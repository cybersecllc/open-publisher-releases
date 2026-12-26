import type { CreatableKind, DisplayUnit } from "@opub/core";
import { DISPLAY_UNITS } from "@opub/core";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useFontRegistry } from "../hooks/useBundledFonts.js";
import { useAssetStore } from "../io/assetStore.js";
import { readImageAsset } from "../io/imageAsset.js";
import {
  importPubFile,
  openRecentDocument,
  registerPubImportPicker,
  requestOpenFilePicker,
  requestPubImport,
  replaceDocumentWhenClean,
  saveDocument,
  saveDocumentAs,
  useIoStore,
} from "../io/index.js";
import { clearRecentDocumentsEverywhere, useRecentDocuments } from "../io/recentDocuments.js";
import type { MergeExportKind } from "../mailmerge/index.js";
import { printDocument } from "../print/index.js";
import { createObjectCommand } from "../selection/objectActions.js";
import { isDrawableKind } from "../selection/drawPlacement.js";
import { useDocumentStore } from "../state/documentStore";
import { createBlankDocument, newObjectId } from "../state/newDocument.js";
import { shouldShowTemplatePickerOnStartup, startupLaunch } from "../state/startupTemplates.js";
import { focusStudioIconPicker } from "../state/studioRailStore.js";
import { BrandKitLauncher } from "./BrandKitLauncher";
import { ExportDialog } from "./ExportDialog";
import { FindReplaceDialog } from "./FindReplaceDialog";
import { menuRovingTabIndex } from "./fileMenuKeyboard.js";
import { recentDocumentMenuItems } from "./RecentDocumentsMenu.js";
import { useMenuButton } from "./useMenuButton.js";
import { MailMergePanel } from "./MailMergePanel";
import { PageBorderDialog } from "./PageBorderDialog";
import { PagePartsDialog } from "./PagePartsDialog";
import { PageSetupDialog } from "./PageSetupDialog";
import { PreflightPanel } from "./PreflightPanel";
import { SpellCheckPanel } from "./SpellCheckPanel";
import { QrCodeDialog } from "./QrCodeDialog";
import { SaveTemplateDialog, TemplatePickerDialog } from "./TemplatePicker";
import { ShortcutsDialog } from "./ShortcutsDialog";

const UNIT_LABELS: Record<DisplayUnit, string> = {
  in: "Inches",
  mm: "Millimetres",
  cm: "Centimetres",
  pt: "Points",
};

const MENU_ITEM =
  "block w-full rounded px-3 py-1.5 text-left text-xs text-neutral-200 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500";

/**
 * The File menu's item order, as counts rather than one literal.
 *
 * The roving index (`useMenuButton`) counts `role="menuitem"` buttons in DOM order, and the recent
 * block (issue #478) sits between them, so the total is: the items before the block, the block's
 * own count (which depends on how many documents are recent) and the items after it. Keeping the
 * three parts named is what stops the closed-menu availability table from drifting away from the
 * rendered buttons — the bug this used to be a single `= 8` against.
 */
const FILE_MENU_LEADING_ITEMS = 4; // New blank, New from template, Open, Import .pub
const FILE_MENU_TRAILING_ITEMS = 5; // Save, Save As, Save as template, Page Setup, Print

/**
 * One `role="menuitem"` button, shared by every menu in the toolbar.
 *
 * It is the button the menus always rendered, plus the roving `tabIndex` the WAI-ARIA menu pattern
 * needs: exactly one item is in the tab order at a time (the active one), so `Tab` cannot walk
 * through the whole menu and arrow keys do the moving instead.
 */
function MenuItemButton({
  index,
  activeIndex,
  testId,
  disabled,
  onSelect,
  children,
}: {
  index: number;
  activeIndex: number;
  testId: string;
  /** Optional: a menu whose items are never disabled (the Insert menu) omits it. */
  disabled?: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      disabled={disabled}
      tabIndex={menuRovingTabIndex(index, activeIndex)}
      className={MENU_ITEM}
      onClick={onSelect}
    >
      {children}
    </button>
  );
}

/**
 * The modifier the platform's own shortcut uses (#196): `Cmd` on macOS, `Ctrl` on Windows/Linux.
 * Read per render rather than cached, so a test that fakes the platform sees the label change.
 */
function shortcutLabel(key: string): string {
  const platform =
    typeof navigator === "undefined" ? "" : `${navigator.platform} ${navigator.userAgent}`;
  return `${/mac/i.test(platform) ? "Cmd" : "Ctrl"}+${key}`;
}

/**
 * File menu: open and save the `.opub` document. The heavy lifting lives in `io/session.ts`; this
 * only triggers it, so the toolbar stays a dumb view. Ctrl/Cmd+O and Ctrl/Cmd+S do the same thing
 * from `OpubIo`.
 */
function FileMenu({
  onNewBlank,
  onNewFromTemplate,
  onSaveAsTemplate,
  onPageSetup,
}: {
  onNewBlank: () => void;
  onNewFromTemplate: () => void;
  onSaveAsTemplate: () => void;
  /** Opens the page setup dialog (#193). */
  onPageSetup: () => void;
}) {
  const busy = useIoStore((state) => state.busy);
  /**
   * The `.pub` picker (issue #497). It lives here, outside the `open &&` block, so the input stays
   * mounted while the menu closes: `requestPubImport` clicks it, and a Playwright `setInputFiles`
   * needs the element after the menu is gone. The menu only triggers, `io/session.ts` does the work.
   */
  const pubInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => registerPubImportPicker(() => pubInputRef.current?.click()), []);
  // The recent documents (issue #478). Every mutation of this list goes through
  // `io/recentDocuments.ts`, which persists it; the menu only renders and asks.
  const recent = useRecentDocuments((state) => state.entries);
  /** File → Open Recent, as menu items. Indices start after Import, which is item 3. */
  const recentItems = recentDocumentMenuItems({
    entries: recent,
    startIndex: FILE_MENU_LEADING_ITEMS,
    busy,
    onOpen: (entry) => openRecentDocument(entry.path),
    onClear: () => void clearRecentDocumentsEverywhere(),
  });
  /** Index of the first item after the recent block. */
  const afterRecent = FILE_MENU_LEADING_ITEMS + recentItems.length;

  const {
    open,
    activeIndex,
    containerRef,
    triggerRef,
    menuRef,
    selectItem,
    onMenuKeyDown,
    onTriggerKeyDown,
    onTriggerClick,
  } = useMenuButton({
    itemCount: afterRecent + FILE_MENU_TRAILING_ITEMS,
    // While the menu is closed the buttons are not in the DOM, so the same `busy` gate that
    // disables them decides what an open may focus.
    itemEnabled: () => !busy,
  });

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="file-menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onKeyDown={onTriggerKeyDown}
        onClick={onTriggerClick}
        className="rounded border border-neutral-600 px-2 py-1 text-xs hover:bg-neutral-700"
      >
        File ▾
      </button>
      {open && (
        <div
          ref={menuRef}
          data-testid="file-menu-items"
          role="menu"
          aria-label="File"
          onKeyDown={onMenuKeyDown}
          className="absolute top-full left-0 z-50 mt-1 w-48 rounded border border-neutral-600 bg-neutral-800 py-1 shadow-lg"
        >
          <MenuItemButton
            index={0}
            activeIndex={activeIndex}
            testId="file-new"
            disabled={busy}
            onSelect={() => selectItem(onNewBlank)}
          >
            New blank document
          </MenuItemButton>
          <MenuItemButton
            index={1}
            activeIndex={activeIndex}
            testId="file-new-from-template"
            disabled={busy}
            onSelect={() => selectItem(onNewFromTemplate)}
          >
            New from template…
          </MenuItemButton>
          <div className="my-1 border-t border-neutral-700" role="separator" />
          <MenuItemButton
            index={2}
            activeIndex={activeIndex}
            testId="file-open"
            disabled={busy}
            onSelect={() => selectItem(requestOpenFilePicker)}
          >
            Open .opub…<span className="ml-2 text-neutral-400">{shortcutLabel("O")}</span>
          </MenuItemButton>
          {/* Import Microsoft Publisher (#497): the legacy `.pub` converter in `@opub/core`, routed
              through the same unsaved-changes guard as Open, so choosing a `.pub` over a dirty
              document prompts first. The report dialog lists whatever could not be carried across. */}
          <MenuItemButton
            index={3}
            activeIndex={activeIndex}
            testId="file-import-pub"
            disabled={busy}
            onSelect={() => selectItem(requestPubImport)}
          >
            Import Microsoft Publisher (.pub)…
          </MenuItemButton>
          {/* Open Recent (#478): flat menu items, numbered after `Open`, so the File menu's roving
              focus stays one list (`useMenuButton`, #436) instead of needing a second keyboard
              implementation for a nested menu. */}
          <div className="my-1 border-t border-neutral-700" role="separator" />
          {recentItems.map((item) => (
            <MenuItemButton
              key={
                item.testId === "recent-document-item" ? `recent:${item.path ?? ""}` : item.testId
              }
              index={item.index}
              activeIndex={activeIndex}
              testId={item.testId}
              disabled={item.disabled}
              onSelect={() => selectItem(item.action)}
            >
              {item.label}
            </MenuItemButton>
          ))}
          <div className="my-1 border-t border-neutral-700" role="separator" />
          <MenuItemButton
            index={afterRecent}
            activeIndex={activeIndex}
            testId="file-save"
            disabled={busy}
            onSelect={() => selectItem(saveDocument)}
          >
            Save .opub<span className="ml-2 text-neutral-400">{shortcutLabel("S")}</span>
          </MenuItemButton>
          <MenuItemButton
            index={afterRecent + 1}
            activeIndex={activeIndex}
            testId="file-save-as"
            disabled={busy}
            onSelect={() => selectItem(saveDocumentAs)}
          >
            Save As…
          </MenuItemButton>
          <MenuItemButton
            index={afterRecent + 2}
            activeIndex={activeIndex}
            testId="file-save-template"
            disabled={busy}
            onSelect={() => selectItem(onSaveAsTemplate)}
          >
            Save as template…
          </MenuItemButton>
          <div className="my-1 border-t border-neutral-700" role="separator" />
          {/* Page Setup (#193): size, orientation, margins and the document title. */}
          <MenuItemButton
            index={afterRecent + 3}
            activeIndex={activeIndex}
            testId="page-setup-open"
            disabled={busy}
            onSelect={() => selectItem(onPageSetup)}
          >
            Page Setup…
          </MenuItemButton>
          {/*
            Print (issue #38). The trigger picks the path: the desktop shell's registered
            `print_window` command through the bridge, or `window.print()` in a browser — see
            `apps/web/src/print/printDocument.ts`. Ctrl/Cmd+P does the same from `OpubIo`.
          */}
          <MenuItemButton
            index={afterRecent + 4}
            activeIndex={activeIndex}
            testId="file-print"
            disabled={busy}
            onSelect={() => {
              selectItem(() => {
                void printDocument();
              });
            }}
          >
            Print…<span className="ml-2 text-neutral-400">{shortcutLabel("P")}</span>
          </MenuItemButton>
        </div>
      )}
      {/*
        The `.pub` picker (#497). Deliberately outside the `open &&` block: the input must stay in
        the DOM while the menu is closed, because `requestPubImport` clicks it after the menu has
        closed itself and Playwright sets files on it directly.
      */}
      <input
        ref={pubInputRef}
        type="file"
        accept=".pub,application/x-mspublisher"
        data-testid="pub-import-input"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          // Reset first: choosing the same file twice must fire `change` again.
          event.currentTarget.value = "";
          if (file) void importPubFile(file);
        }}
      />
    </div>
  );
}

const INSERT_ITEMS: ReadonlyArray<{
  kind: CreatableKind;
  label: string;
  testId: string;
}> = [
  { kind: "text", label: "Text frame", testId: "insert-text" },
  { kind: "image", label: "Image…", testId: "insert-image" },
  { kind: "rect", label: "Rectangle", testId: "insert-rect" },
  { kind: "ellipse", label: "Ellipse", testId: "insert-ellipse" },
  { kind: "line", label: "Line", testId: "insert-line" },
  { kind: "arrow", label: "Arrow", testId: "insert-arrow" },
  { kind: "polygon", label: "Polygon", testId: "insert-polygon" },
  { kind: "star", label: "Star", testId: "insert-star" },
  { kind: "table", label: "Table (3 × 3)", testId: "insert-table" },
];

/**
 * How many `role="menuitem"` buttons the Insert menu renders: the `INSERT_ITEMS` kinds plus the four
 * dialog launchers below. The roving index counts them in that order, and `useMenuButton` needs the
 * count while the menu is closed (the buttons are not in the DOM yet).
 */
const INSERT_MENU_ITEM_COUNT = INSERT_ITEMS.length + 4;

/**
 * Insert menu (issue #27): one `CreateObject` command per item. Images additionally carry the
 * picked file's `AssetEntry` in the same command, so the frame and its asset declaration land in
 * one undo step; the bytes go to the asset side-car. QR Code (issue #206) opens a dialog that does
 * the same for a generated SVG asset.
 *
 * The menu is a WAI-ARIA menu button like the File menu (audit item A14), and it gets the pattern
 * from the same `useMenuButton` hook rather than a second copy: `aria-haspopup="menu"` on the
 * trigger is a promise that the arrows move between items, `Escape` closes and hands focus back, and
 * the roving `tabIndex` keeps `Tab` from walking the whole list.
 */
function InsertMenu({
  onInsert,
  onImage,
  onQrCode,
  onPageBorder,
  onPageParts,
  onIcon,
  busy,
}: {
  onInsert: (kind: CreatableKind) => void;
  onImage: (file: File) => void;
  onQrCode: () => void;
  /** Opens the decorative page-border gallery (#267). */
  onPageBorder: () => void;
  /** Opens the ready-made Page Parts gallery (#263). */
  onPageParts: () => void;
  /**
   * Focuses the offline icon picker (#210). The picker is a section of the Studio rail's Elements
   * drawer, not a modal, so this points the drawer at it instead of opening an overlay.
   */
  onIcon: () => void;
  busy: boolean;
}) {
  const {
    open,
    activeIndex,
    containerRef,
    triggerRef,
    menuRef,
    selectItem,
    onMenuKeyDown,
    onTriggerKeyDown,
    onTriggerClick,
  } = useMenuButton({
    itemCount: INSERT_MENU_ITEM_COUNT,
    // No insert item is ever disabled: the trigger carries `busy`, and while it is disabled there is
    // no press to open a menu with. Every item is therefore a focus destination.
    itemEnabled: () => true,
  });
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="insert-menu"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onKeyDown={onTriggerKeyDown}
        onClick={onTriggerClick}
        className="rounded border border-neutral-600 px-2 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        Insert ▾
      </button>
      {open && (
        <div
          ref={menuRef}
          data-testid="insert-menu-items"
          role="menu"
          aria-label="Insert"
          onKeyDown={onMenuKeyDown}
          className="absolute top-full left-0 z-50 mt-1 w-44 rounded border border-neutral-600 bg-neutral-800 py-1 shadow-lg"
        >
          {INSERT_ITEMS.map((item, index) => (
            <MenuItemButton
              key={item.kind}
              index={index}
              activeIndex={activeIndex}
              testId={item.testId}
              onSelect={() =>
                selectItem(() => {
                  if (item.kind === "image") fileInputRef.current?.click();
                  else onInsert(item.kind);
                })
              }
            >
              {item.label}
            </MenuItemButton>
          ))}
          <MenuItemButton
            index={9}
            activeIndex={activeIndex}
            testId="insert-qr-code"
            onSelect={() => selectItem(onQrCode)}
          >
            QR Code…
          </MenuItemButton>
          <MenuItemButton
            index={10}
            activeIndex={activeIndex}
            testId="insert-page-border"
            onSelect={() => selectItem(onPageBorder)}
          >
            Page Border…
          </MenuItemButton>
          <MenuItemButton
            index={11}
            activeIndex={activeIndex}
            testId="insert-page-parts"
            onSelect={() => selectItem(onPageParts)}
          >
            Page Parts…
          </MenuItemButton>
          <MenuItemButton
            index={12}
            activeIndex={activeIndex}
            testId="insert-icon"
            onSelect={() => selectItem(onIcon)}
          >
            Icon…
          </MenuItemButton>
        </div>
      )}
      <input
        ref={fileInputRef}
        data-testid="insert-image-input"
        type="file"
        accept="image/png,image/jpeg,image/webp,image/svg+xml,application/pdf"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file !== undefined) onImage(file);
          if (fileInputRef.current !== null) fileInputRef.current.value = "";
        }}
      />
    </div>
  );
}

/**
 * Top toolbar: document identity on the left, the insert menu in the middle, view controls on the
 * right. Every insert is a typed `CreateObject` command, so it is undoable and round-trips.
 */
export function Toolbar() {
  const title = useDocumentStore((state) => state.document.title);
  const setDocumentTitle = useDocumentStore((state) => state.setDocumentTitle);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const dirty = useDocumentStore((state) => state.dirty);
  const canUndo = useDocumentStore((state) => state.canUndo);
  const canRedo = useDocumentStore((state) => state.canRedo);
  const undo = useDocumentStore((state) => state.undo);
  const redo = useDocumentStore((state) => state.redo);
  const displayUnit = useDocumentStore((state) => state.document.displayUnit);
  const setDisplayUnit = useDocumentStore((state) => state.setDisplayUnit);
  // Spreads refit the view, so the toolbar keeps the fit action even though the zoom cluster lives
  // in the status bar (issue #204).
  const zoomToFitPage = useDocumentStore((state) => state.zoomToFitPage);
  const facingPages = useDocumentStore((state) => state.document.pageSetup.facingPages);
  const showGrid = useDocumentStore((state) => state.showGrid);
  const snapToGrid = useDocumentStore((state) => state.snapToGrid);
  const setFacingPages = useDocumentStore((state) => state.setFacingPages);
  const setShowGrid = useDocumentStore((state) => state.setShowGrid);
  const setSnapToGrid = useDocumentStore((state) => state.setSnapToGrid);
  // Flow overlay toggle (#194): view state only, so it lives beside the grid flag rather than in
  // the document — toggling it records no history entry and never marks the file dirty.
  const showFlow = useDocumentStore((state) => state.showFlow);
  const setShowFlow = useDocumentStore((state) => state.setShowFlow);
  // Preview Mode (#479) sits beside the other view flags: a session boolean, so the button and the
  // `W` chord read the same state and toggling it records no history entry.
  const previewMode = useDocumentStore((state) => state.previewMode);
  const setPreviewMode = useDocumentStore((state) => state.setPreviewMode);
  const drawTool = useDocumentStore((state) => state.drawTool);
  const [exportOpen, setExportOpen] = useState(false);
  const [insertError, setInsertError] = useState<string | null>(null);
  // Set when the mail-merge panel asks for an all-records export: the dialog then opens with the
  // merge mode preselected instead of starting at "current document only".
  const [mergeExportKind, setMergeExportKind] = useState<MergeExportKind | null>(null);
  const [mailMergeOpen, setMailMergeOpen] = useState(false);
  // Preflight (#169) is its own panel; its Export button opens the export dialog on top of it.
  const [preflightOpen, setPreflightOpen] = useState(false);
  // Spell check (#491) is a peer panel: read-only until the user replaces or ignores a word.
  const [spellCheckOpen, setSpellCheckOpen] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [qrCodeOpen, setQrCodeOpen] = useState(false);
  const [pageBorderOpen, setPageBorderOpen] = useState(false);
  const [pagePartsOpen, setPagePartsOpen] = useState(false);
  const [pageSetupOpen, setPageSetupOpen] = useState(false);
  // Find & Replace lives on the one document store (#480) rather than in local state: the
  // `Ctrl/Cmd+F` and `Ctrl/Cmd+H` chords open the same dialog the toolbar button does.
  const findReplaceOpen = useDocumentStore((state) => state.findReplace.open);
  const openFindReplace = useDocumentStore((state) => state.openFindReplace);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const fontState = useFontRegistry();
  // One-shot: the picker may open by itself at startup (#220) but never again — closing it is the
  // user's answer, and a re-open on a later font-state change would be a modal nobody asked for.
  const startupPickerSettled = useRef(false);

  // The startup dialog waits for the shared font registry: without it the cards have no previews,
  // and the M5 promise is that a first launch *shows the starter designs* (`startupTemplates.ts`
  // holds the whole rule — query parameters, the desktop `.opub` argument, the stored preference).
  useEffect(() => {
    if (startupPickerSettled.current || fontState.status !== "ready") return;
    startupPickerSettled.current = true;
    if (shouldShowTemplatePickerOnStartup(startupLaunch())) setTemplatePickerOpen(true);
  }, [fontState.status]);

  // The tab title — product suffix plus the unsaved asterisk — is written once by `App` through
  // `syncWindowTitle` (#185/#203), so the Toolbar only paints the visible bullet below.

  /**
   * File → New blank document (#196). A blank document is a *replacement*, not an edit, so it goes
   * through `setDocument` like a template load; the unsaved-changes guard makes a dirty document ask
   * Save / Discard / Cancel first instead of silently discarding the edits.
   */
  const newBlankDocument = () => {
    replaceDocumentWhenClean("a new blank document", () => {
      useAssetStore.getState().setAssets({});
      useDocumentStore.getState().setDocument(createBlankDocument());
    });
  };

  /**
   * Arms click-and-drag placement for the drawable kinds (#259); a drag on the page commits the
   * `CreateObject` at the dragged bounds. Images and tables keep the one-click centred insert,
   * because they arrive from a picker or are authored whole rather than drawn.
   */
  const insertObject = (kind: CreatableKind) => {
    const state = useDocumentStore.getState();
    const page = state.document.pages[state.activePageIndex];
    if (page === undefined) return;
    if (isDrawableKind(kind)) {
      state.setDrawTool(kind);
      return;
    }
    const id = newObjectId(kind);
    state.executeCommand(
      createObjectCommand({
        pageId: page.id,
        id,
        kind,
        pageSetup: state.document.pageSetup,
      }),
    );
    state.setSelection([id]);
  };

  /** Picks an image file, stores its bytes and creates the frame + asset entry in one command. */
  const insertImage = async (file: File) => {
    setInsertError(null);
    try {
      const { asset, bytes } = await readImageAsset(file);
      useAssetStore.getState().setAsset(asset.id, bytes);
      const state = useDocumentStore.getState();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) return;
      const id = newObjectId("image");
      state.executeCommand(
        createObjectCommand({
          pageId: page.id,
          id,
          kind: "image",
          pageSetup: state.document.pageSetup,
          assetId: asset.id,
          asset,
        }),
      );
      state.setSelection([id]);
    } catch (error) {
      setInsertError(error instanceof Error ? error.message : "Could not read that image");
    }
  };

  return (
    <header
      data-testid="toolbar"
      aria-label="Toolbar"
      className="flex h-12 shrink-0 items-center gap-4 border-b border-neutral-700 bg-neutral-800 px-3 text-sm text-neutral-200"
    >
      <div className="flex items-center gap-2">
        {/* The product name is not the page heading (#40, A1): the document's own name is the shell's
            one h1 (`App.tsx`). Keeping this as text, not a heading, leaves exactly one top-level
            heading on the screen. */}
        <div className="font-semibold">Open Publisher</div>
        <span className="text-neutral-400">/</span>
        {/* The name is the document's, not the toolbar's: committing the draft dispatches one
            `SetDocumentTitle`, the same undoable command the export file name reads (#193). */}
        {titleDraft === null ? (
          <span
            data-testid="document-title"
            role="button"
            tabIndex={0}
            title="Rename this document"
            onClick={() => setTitleDraft(title)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setTitleDraft(title);
              }
            }}
            className="-mx-1 cursor-text rounded px-1 text-neutral-300 hover:bg-neutral-700 focus:bg-neutral-700"
          >
            {title}
          </span>
        ) : (
          <input
            data-testid="document-title-input"
            aria-label="Document title"
            type="text"
            value={titleDraft}
            autoFocus
            spellCheck={false}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={() => {
              const next = titleDraft.trim();
              // An empty name would make save/export fall back to "Untitled"; keep the old name.
              if (next.length > 0) setDocumentTitle(next);
              setTitleDraft(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                const next = titleDraft.trim();
                if (next.length > 0) setDocumentTitle(next);
                setTitleDraft(null);
              } else if (event.key === "Escape") {
                setTitleDraft(null);
              }
            }}
            className="-mx-1 w-48 rounded border border-sky-500 bg-neutral-900 px-1 text-neutral-200"
          />
        )}
        {/* Unsaved-changes indicator (#203): a bullet beside the name, the same signal the tab
            title carries as an asterisk. `aria-label` makes it a real announcement, not a glyph. */}
        {dirty && (
          <span
            data-testid="document-dirty-indicator"
            aria-label="This document has unsaved changes"
            title="This document has unsaved changes"
            className="text-amber-300"
          >
            •
          </span>
        )}
      </div>

      <FileMenu
        onNewBlank={newBlankDocument}
        onNewFromTemplate={() => setTemplatePickerOpen(true)}
        onSaveAsTemplate={() => setSaveTemplateOpen(true)}
        onPageSetup={() => setPageSetupOpen(true)}
      />

      <div className="flex items-center gap-1" role="group" aria-label="History">
        <button
          type="button"
          data-testid="toolbar-undo"
          aria-label="Undo"
          title={`Undo (${shortcutLabel("Z")})`}
          disabled={!canUndo}
          onClick={undo}
          className="rounded border border-neutral-600 px-2 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
        >
          Undo
        </button>
        <button
          type="button"
          data-testid="toolbar-redo"
          aria-label="Redo"
          title={`Redo (${shortcutLabel("Shift+Z")})`}
          disabled={!canRedo}
          onClick={redo}
          className="rounded border border-neutral-600 px-2 py-1 text-xs hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
        >
          Redo
        </button>
      </div>

      <button
        type="button"
        data-testid="template-open"
        title="New document from a template"
        onClick={() => setTemplatePickerOpen(true)}
        className="rounded border border-neutral-600 px-2 py-1 text-xs hover:bg-neutral-700"
      >
        Templates
      </button>

      <div className="flex items-center gap-2" role="group" aria-label="Object tools">
        <InsertMenu
          onInsert={insertObject}
          onImage={insertImage}
          onQrCode={() => setQrCodeOpen(true)}
          onPageBorder={() => setPageBorderOpen(true)}
          onPageParts={() => setPagePartsOpen(true)}
          onIcon={focusStudioIconPicker}
          busy={false}
        />
        {drawTool !== null && (
          <span
            data-testid="draw-mode"
            data-draw-tool={drawTool}
            className="text-xs text-indigo-300"
          >
            Draw {INSERT_ITEMS.find((item) => item.kind === drawTool)?.label ?? drawTool} — drag on
            the page, Esc to cancel
          </span>
        )}
        {insertError !== null && (
          <span data-testid="insert-error" role="alert" className="text-xs text-red-400">
            {insertError}
          </span>
        )}
      </div>

      <div className="ml-auto flex items-center gap-3">
        <label className="flex items-center gap-1 text-xs text-neutral-400">
          Units
          <select
            data-testid="unit-select"
            aria-label="Display units"
            value={displayUnit}
            onChange={(event) => setDisplayUnit(event.target.value as DisplayUnit)}
            className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-xs text-neutral-200"
          >
            {DISPLAY_UNITS.map((unit) => (
              <option key={unit} value={unit}>
                {unit} ({UNIT_LABELS[unit]})
              </option>
            ))}
          </select>
        </label>

        <div
          data-testid="view-options"
          className="flex items-center gap-1"
          role="group"
          aria-label="View options"
        >
          <button
            type="button"
            data-testid="toggle-spreads"
            aria-pressed={facingPages}
            title="Show facing pages as spreads"
            onClick={() => {
              setFacingPages(!facingPages);
              // Spreading changes the stack's width; refit so the reader keeps the page in view.
              zoomToFitPage();
            }}
            className={`rounded border px-2 py-0.5 text-xs ${
              facingPages
                ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
                : "border-neutral-600 hover:bg-neutral-700"
            }`}
          >
            Spreads
          </button>
          <button
            type="button"
            data-testid="toggle-grid"
            aria-pressed={showGrid}
            title="Show the layout grid"
            onClick={() => setShowGrid(!showGrid)}
            className={`rounded border px-2 py-0.5 text-xs ${
              showGrid
                ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
                : "border-neutral-600 hover:bg-neutral-700"
            }`}
          >
            Grid
          </button>
          <button
            type="button"
            data-testid="toggle-snap-grid"
            aria-pressed={snapToGrid}
            title="Snap guides to the grid"
            onClick={() => setSnapToGrid(!snapToGrid)}
            className={`rounded border px-2 py-0.5 text-xs ${
              snapToGrid
                ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
                : "border-neutral-600 hover:bg-neutral-700"
            }`}
          >
            Snap
          </button>
          <button
            type="button"
            data-testid="toggle-flow"
            aria-pressed={showFlow}
            title="Show arrows between linked text frames"
            onClick={() => setShowFlow(!showFlow)}
            className={`rounded border px-2 py-0.5 text-xs ${
              showFlow
                ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
                : "border-neutral-600 hover:bg-neutral-700"
            }`}
          >
            Flow
          </button>
          {/* Preview Mode (#479): view state only — one store boolean, no command, no history
              entry, nothing written to the document. The bar hides itself with the rest of the
              chrome, so `W` and `Escape` are the way back out (see `EditingLayer`). */}
          <button
            type="button"
            data-testid="toggle-preview"
            aria-pressed={previewMode}
            title="Preview Mode (W): show only the page"
            onClick={() => setPreviewMode(!previewMode)}
            className={`rounded border px-2 py-0.5 text-xs ${
              previewMode
                ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
                : "border-neutral-600 hover:bg-neutral-700"
            }`}
          >
            Preview
          </button>
        </div>

        <BrandKitLauncher />

        <button
          type="button"
          data-testid="find-replace-open"
          aria-haspopup="dialog"
          aria-expanded={findReplaceOpen}
          title="Find and replace (Ctrl/Cmd+F)"
          onClick={() => openFindReplace("find")}
          className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Find…
        </button>

        <button
          type="button"
          data-testid="shortcuts-open"
          aria-haspopup="dialog"
          aria-expanded={shortcutsOpen}
          title="Keyboard shortcuts"
          onClick={() => setShortcutsOpen(true)}
          className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Shortcuts
        </button>

        <button
          type="button"
          data-testid="mail-merge-open"
          aria-pressed={mailMergeOpen}
          onClick={() => setMailMergeOpen((open) => !open)}
          className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Mail merge…
        </button>

        <button
          type="button"
          data-testid="preflight-open"
          onClick={() => setPreflightOpen(true)}
          title="Check this document before exporting"
          className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Preflight…
        </button>

        <button
          type="button"
          data-testid="spellcheck-open"
          aria-haspopup="dialog"
          aria-expanded={spellCheckOpen}
          title="Check spelling in document stories (offline)"
          onClick={() => setSpellCheckOpen(true)}
          className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Check spelling…
        </button>

        <button
          type="button"
          data-testid="export-open"
          onClick={() => {
            setMergeExportKind(null);
            setExportOpen(true);
          }}
          className="rounded bg-brand-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-brand-700"
        >
          Export…
        </button>
      </div>

      <MailMergePanel
        open={mailMergeOpen}
        onClose={() => setMailMergeOpen(false)}
        onExport={(kind) => {
          // The panel's buttons hand off to the one export dialog, preselected on the record range.
          setMailMergeOpen(false);
          setMergeExportKind(kind);
          setExportOpen(true);
        }}
      />
      <PreflightPanel
        open={preflightOpen}
        onClose={() => setPreflightOpen(false)}
        onExport={() => {
          // The dialog is rendered after the panel, so it stacks above it: an export can be
          // started with the findings still on screen (#169).
          setMergeExportKind(null);
          setExportOpen(true);
        }}
      />
      <SpellCheckPanel open={spellCheckOpen} onClose={() => setSpellCheckOpen(false)} />
      <ExportDialog
        open={exportOpen}
        initialMergeKind={mergeExportKind}
        onClose={() => {
          setExportOpen(false);
          setMergeExportKind(null);
        }}
      />
      <TemplatePickerDialog
        open={templatePickerOpen}
        onClose={() => setTemplatePickerOpen(false)}
      />
      <SaveTemplateDialog
        open={saveTemplateOpen}
        defaultName={title}
        onClose={() => setSaveTemplateOpen(false)}
      />
      <QrCodeDialog open={qrCodeOpen} onClose={() => setQrCodeOpen(false)} />
      <PageBorderDialog open={pageBorderOpen} onClose={() => setPageBorderOpen(false)} />
      <PagePartsDialog open={pagePartsOpen} onClose={() => setPagePartsOpen(false)} />
      <PageSetupDialog open={pageSetupOpen} onClose={() => setPageSetupOpen(false)} />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <FindReplaceDialog />
    </header>
  );
}
