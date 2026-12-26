import {
  CommandError,
  DocumentStore as CommandStore,
  type Command,
  type CreatableKind,
  type DisplayUnit,
  type Document,
  type Guide,
  type PageObject,
  type PageSetup,
} from "@opub/core";
import { create } from "zustand";
import { immer } from "zustand/middleware/immer";
import type { TextCaret } from "../editing/textEdit.js";
import { nextMasterName } from "../masters/masterPages.js";
import { lockedThroughAncestors } from "../selection/contextMenu.js";
import { placementFromDraw } from "../selection/drawPlacement.js";
import {
  formatPainterCapture,
  formatPainterCommand,
  type FormatPainterCapture,
} from "../selection/formatPainter.js";
import type { TransformHud } from "../selection/hud.js";
import { createObjectCommand } from "../selection/objectActions.js";
import { selectedObjects } from "../selection/objects.js";
import type { SmartGuide } from "../selection/snapping.js";
import { createBlankDocument, newMasterPageId, newObjectId, newPageId } from "./newDocument";
import { PAGE_GAP_PT, pagePosition, pageSides, stackSizePt } from "./pageLayout";
import { createStarterDocument } from "./starterDocument";

/**
 * Editor session state — the document plus the view (zoom, pan, active page, grid/guide options)
 * and the selection.
 *
 * The document is the only long-lived truth: it comes from `@opub/core`, is validated by the Zod
 * schema, and every later M4 issue attaches to the same store (`document`, `activePageIndex`,
 * `selectedObjectIds`). View state is deliberately *not* part of the document — zoom, pan and grid
 * display toggles are session state and must never be written to `.opub`.
 *
 * Pan is stored as the screen offset, in CSS px, from the pasteboard's top-left corner to the
 * document origin (page 1's top-left). Rendering applies it as a single CSS transform on the page
 * stack, so panning never re-lays out a page.
 */

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 8;

/** Gap between stacked pages (and between the two pages of a spread), in points. */
export { PAGE_GAP_PT };

/** Default grid interval used when "snap to grid" is on, in points. */
export const DEFAULT_GRID_PT = 18;

/** Breathing room left around the page by "fit page", in CSS px. */
const FIT_PADDING_PX = 48;

/** Zoom stops used by the in/out buttons and the preset menu. */
export const ZOOM_STOPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8] as const;

export interface Point {
  x: number;
  y: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

/** The transient guide being dragged out of a ruler, in points; `null` when no drag is in flight. */
export interface GuideDraft {
  axis: "x" | "y";
  positionPt: number;
}

/**
 * A text frame being edited on the canvas (issue #28). This is view state — the document itself
 * only changes through `UpdateText` commands — but it must live in the store so the canvas can
 * hide that frame's painted text and the page can mount the editing overlay.
 */
export interface FrameTextEditSession {
  readonly kind: "frame";
  readonly frameId: string;
  readonly storyId: string;
  readonly pageIndex: number;
  /** Where a double-click placed the caret; the overlay owns subsequent caret movement. */
  readonly caret: TextCaret;
}

/**
 * A table cell being edited in place (#168, slice 3). Same surface, same overlay: only the caret
 * geometry and the command differ — a keystroke commits one `SetTableCellText` for exactly this
 * `(pageId, objectId, row, column)` cell, and the cell is one line, so `caret` is a UTF-16 offset
 * into its text rather than a paragraph/character pair.
 */
export interface TableCellTextEditSession {
  readonly kind: "tableCell";
  readonly pageId: string;
  readonly objectId: string;
  /** 0-based grid position inside the table. */
  readonly row: number;
  readonly column: number;
  /** Page the table is painted on, so only that page mounts the overlay. */
  readonly pageIndex: number;
  /** Caret offset into the cell's text, in UTF-16 units. */
  readonly caret: number;
}

/**
 * The editing session open on the canvas. One store field, one editing surface: the overlay
 * branches on `kind`, so a table cell is edited by the same component that edits a frame and the
 * canvas still has exactly one editing surface.
 */
export type TextEditSession = FrameTextEditSession | TableCellTextEditSession;

/**
 * The frame session, or `null` for a table-cell session. Every reader that is only about frames
 * (`textEdit.frameId`, the story's caret paragraph) narrows through this, so a cell session can
 * never be mistaken for a frame one.
 */
export function frameTextEditSession(session: TextEditSession | null): FrameTextEditSession | null {
  return session !== null && session.kind === "frame" ? session : null;
}

/**
 * One completed draw gesture (#259): the kind armed in the toolbar and the two page-space corners
 * the pointer dragged between, in points. The store turns it into the `CreateObject` command, so
 * the canvas never assembles a command of its own.
 */
export interface DrawCommit {
  readonly kind: CreatableKind;
  readonly pageId: string;
  readonly start: Point;
  readonly end: Point;
  readonly pageWidthPt: number;
  readonly pageHeightPt: number;
}

/** Which half of the Find & Replace dialog is showing (#480). */
export type FindReplaceMode = "find" | "replace";

export interface DocumentStore {
  document: Document;
  activePageIndex: number;
  /** 1 = 100%: one point of the document is one CSS pixel. */
  zoom: number;
  pan: Point;
  viewport: ViewportSize;
  /** True once the view has been fitted to the viewport at least once. */
  fitted: boolean;
  selectedObjectIds: string[];
  /** Image object currently in on-canvas crop mode, or `null`. View state, never serialised. */
  cropObjectId: string | null;
  /**
   * Master page being edited in place (#34), or `null`. View state: entering the mode only switches
   * what the Layers panel and the Inspector point at, and every edit still goes through a core
   * command, so undo covers master edits exactly like page edits.
   */
  masterEditId: string | null;
  /** View options: grid and guide visibility, and whether guides/grid participate in snapping. */
  showGrid: boolean;
  gridPt: number;
  snapToGrid: boolean;
  /**
   * `Flow` view toggle (#194): draws the chain arrows between linked text frames on the page. View
   * state exactly like `showGrid` — never part of the document, never printed, and off by default so
   * a finished page is not covered in chrome the user did not ask for. The overflow `+` badge is
   * deliberately not gated on it: an overflow that needs fixing must stay visible.
   */
  showFlow: boolean;
  showGuides: boolean;
  snapToGuides: boolean;
  /**
   * Preview Mode (#479): hide every non-printing overlay so the page can be proofed on its own.
   * View state exactly like `showGrid`; `App` mirrors it onto the shell as `data-preview` and the
   * stylesheet does the hiding, so no panel is unmounted and every open drawer survives the toggle.
   */
  previewMode: boolean;
  guideDraft: GuideDraft | null;
  /**
   * Indicator lines for the drag or resize in flight (#26). Transient view state: it is set on every
   * pointer move and cleared when the gesture ends, and is never part of the document.
   */
  snapGuides: SmartGuide[];
  /**
   * Live `W × H` / angle readout for the resize or rotate in flight (#272). Transient view state
   * like `snapGuides`: set on every pointer move, cleared when the gesture ends, never serialised.
   * The value is built from the geometry the gesture commits, so the pill cannot drift from the
   * document (see `selection/gestureFeedback.ts`).
   */
  transformHud: TransformHud | null;
  /** Text frame being edited on the canvas, or `null`. View state; never serialised. */
  textEdit: TextEditSession | null;
  /**
   * The open session's live UTF-16 selection (issue #190), reported by the overlay as the caret
   * moves. View state: the character panel reads it to format exactly the selected characters, and
   * it is `null` whenever no session is open.
   */
  textSelection16: { anchor: number; focus: number } | null;
  /**
   * Kind the Insert menu armed for click-and-drag placement (#259), or `null` for Select mode.
   * View state only: the drag becomes one `CreateObject` command on pointer-up, so undo sees it
   * exactly like a centred insert.
   */
  drawTool: CreatableKind | null;

  /**
   * Style captured by the Format painter (#484), or `null` for Select mode. View state only: the
   * capture is plain data, and the one click that paints it issues one typed command
   * (`SetObjectStyle` or a single `UpdateText`), so it is one undo step exactly like the control
   * the user could have used by hand.
   */
  formatPainter: FormatPainterCapture | null;
  /**
   * Captures the style of the single selected object and arms the painter. Returns `false` when
   * there is no single shape, image or text frame to copy from — the caller keeps Select mode.
   */
  armFormatPainter: () => boolean;
  /** Disarms the painter without touching the document (Escape, the banner's Done). */
  cancelFormatPainter: () => void;
  /**
   * Paints the armed capture onto `objectId` as one command, then disarms. Returns `true` only when
   * the document actually changed: an incompatible pair, a locked target (refused by
   * `assertUnlocked`) or a target that already holds the style changes nothing.
   */
  applyFormatPainter: (objectId: string) => boolean;

  /** Document edits are applied through commands — see {@link executeCommand}. */
  canUndo: boolean;
  canRedo: boolean;
  /**
   * True when the document has been edited since it was adopted or last written to an `.opub`
   * file (issue #203, `docs/SPEC.md` §3.7). Deliberately separate from the undo stacks: undoing
   * back to the revision that was on disk still leaves the session unsaved, and a *replacement*
   * (`setDocument` — open, template, New, restore) is not an edit at all. Only an executed,
   * undone or redone command sets it, and only {@link clearDirty} clears it.
   */
  dirty: boolean;

  setDocument: (document: Document) => void;
  /** Records a completed `.opub` write: the document on disk is now the newest copy. */
  clearDirty: () => void;
  setDisplayUnit: (unit: DisplayUnit) => void;
  setActivePage: (index: number) => void;
  setSelection: (ids: string[]) => void;
  toggleSelection: (id: string) => void;
  clearSelection: () => void;
  setCropObject: (id: string | null) => void;
  /** Replaces the smart-guide lines drawn over the active page; `[]` clears them. */
  setSnapGuides: (guides: readonly SmartGuide[]) => void;
  /** Replaces the live transform readout; `null` hides it (pointer-up ends the gesture). */
  setTransformHud: (hud: TransformHud | null) => void;

  /** Enters master-edit mode for `masterId` (clears the object selection). */
  enterMasterEdit: (masterId: string) => void;
  /** Leaves master-edit mode; a no-op when it is not active. */
  exitMasterEdit: () => void;
  /**
   * Assigns `masterId` to the active page, or clears its master with `null`, through the core
   * `AssignMasterPage` command (so it is one undo step).
   */
  assignMasterPage: (masterId: string | null) => void;
  /**
   * Creates an empty master page through the core `CreateMasterPage` command (#197) and returns its
   * id, or `null` when the command was refused. The name defaults to one no master carries yet; a
   * new master has no objects and no page assigned, so it paints nothing until it is edited and
   * used. One undo step.
   */
  createMasterPage: (options?: { name?: string; watermark?: boolean }) => string | null;
  /**
   * Renames a master page or toggles its watermark flag through `UpdateMasterPage` (#197). Only the
   * fields present in `patch` are written, so a flag flip is one minimal undo step. A patch equal to
   * the stored value is a no-op and records no history.
   */
  updateMasterPage: (masterPageId: string, patch: { name?: string; watermark?: boolean }) => void;
  /**
   * Deletes an unassigned master page through `DeleteMasterPage` (#197). The command refuses while
   * any page assigns the master (`master-page-in-use`), and this action mirrors that: clear the
   * assignments first, which keeps every intermediate document valid and each step undoable.
   */
  deleteMasterPage: (masterPageId: string) => void;

  /** Enters canvas text editing on `session.frameId` at the double-click caret. */
  beginTextEdit: (session: TextEditSession) => void;
  /** Leaves text editing; the overlay flushes any pending `UpdateText` before calling this. */
  endTextEdit: () => void;
  /** Mirrors the overlay's selection into view state so the Inspector can format it (#190). */
  setTextSelection16: (selection: { anchor: number; focus: number } | null) => void;

  /**
   * Arms click-and-drag placement for `kind` (#259), or returns to Select mode with `null`.
   * Choosing a drawable kind from the Insert menu arms it; Escape and completing a draw clear it.
   */
  setDrawTool: (kind: CreatableKind | null) => void;

  /**
   * Commits the object a draw gesture outlined (#259) as exactly one `CreateObject` at the dragged
   * bounds — or, for a click without a drag, at the kind's default size anchored on the click.
   * `drawTool` and the selection are view state, so this returns to Select mode and selects the new
   * object without recording any extra history: one undo removes the object and nothing else.
   *
   * Returns the new id, or `null` in either of two cases, which differ in what the cursor does:
   *   - the drag collapsed an axis below the 1 pt minimum: the draw is **cancelled** — no command,
   *     no history entry, and the tool stays armed so the user can try again (a 1 pt sliver is not
   *     a frame they drew);
   *   - the page is gone or the command refuses the box: draw mode still ends, so the cursor cannot
   *     get stuck as a crosshair.
   */
  commitDraw: (draw: DrawCommit) => string | null;

  /**
   * Applies a typed `@opub/core` command through the undo/redo engine and adopts the resulting
   * document. Throws nothing for invalid commands (e.g. a drag past a frame's minimum size):
   * the document is left untouched and the caller keeps dragging.
   */
  executeCommand: (command: Command) => void;
  /**
   * Runs several commands as ONE history entry (#480), so a Find & Replace "Replace All" that
   * touches many stories — and many paragraphs in each — is a single `Ctrl/Cmd+Z`. The commands are
   * validated and applied in order; if any is refused nothing is adopted. An empty list is a no-op.
   */
  executeBatch: (commands: readonly Command[]) => void;
  undo: () => void;
  redo: () => void;

  /**
   * Find & Replace dialog state (#480) — session state, never serialised. `mode` picks which field
   * the dialog focuses when it opens; `open` is what the dialog and the toolbar button read.
   */
  findReplace: { open: boolean; mode: FindReplaceMode };
  /** Opens the dialog in `mode` (`"find"` for `Mod+F`, `"replace"` for `Mod+H`). */
  openFindReplace: (mode?: FindReplaceMode) => void;
  /** Closes the dialog; the caller restores focus, since the dialog is not a focus trap. */
  closeFindReplace: () => void;

  /**
   * Links `fromFrameId` to `toFrameId` through the `LinkFrames` command (issue #29), so text flows
   * from the first frame into the second. The Inspector only offers targets the command accepts
   * (`linkCandidates` in `selection/frames.ts`); an invalid pair is a no-op like any other
   * rejected command.
   */
  linkFrames: (fromFrameId: string, toFrameId: string) => void;
  /** Breaks the link from `frameId` to its next frame through the `UnlinkFrames` command. */
  unlinkFrames: (frameId: string) => void;

  /** Inserts a blank page after the active one and selects it. */
  addPage: () => void;
  /** Duplicates page `index` (default: the active page) and selects the copy. */
  duplicatePage: (index?: number) => void;
  /** Deletes page `index` (default: the active page); a document always keeps one page. */
  deletePage: (index?: number) => void;
  /** Moves the page at `from` so that it ends up at index `to`. */
  reorderPage: (from: number, to: number) => void;
  /** Turns facing-page spreads on or off (stored in the document's page setup). */
  setFacingPages: (enabled: boolean) => void;

  /** Replaces the document title through `SetDocumentTitle` — one undo step, like any edit. */
  setDocumentTitle: (title: string) => void;

  /**
   * Shallow-merges a partial page setup through `SetPageSetup` (#193). The command validates the
   * merged setup against `PageSetupSchema`, so an invalid size or margin is refused before it can
   * reach the document; the dialog shows the refusal instead of executing.
   */
  updatePageSetup: (patch: Partial<PageSetup>) => void;

  setShowGrid: (show: boolean) => void;
  setSnapToGrid: (snap: boolean) => void;
  /** Toggles the `Flow` chain-arrow overlay (#194); view state, never serialised. */
  setShowFlow: (show: boolean) => void;
  setShowGuides: (show: boolean) => void;
  setSnapToGuides: (snap: boolean) => void;
  /**
   * Preview Mode (#479): shows the page alone, with the editor's non-printing chrome suppressed.
   * View state exactly like `showGrid` — never part of the document, never marked dirty, and it is
   * not pushed onto the undo stack. The other view options are *not* rewritten while it is on, so
   * leaving the mode restores whatever the user had (grid off stays off, guides on come back).
   */
  setPreviewMode: (show: boolean) => void;
  /** Flips {@link previewMode}; the `W` key and the toolbar's Preview button both call this. */
  togglePreviewMode: () => void;
  setGuideDraft: (draft: GuideDraft | null) => void;
  /**
   * Adds a guide to the active page and returns its id (`null` when the position is not finite or
   * the page is missing). The id is what the ruler's keyboard control focuses, so the guide it just
   * created is the one the arrow keys move (#40, A9).
   */
  addGuide: (axis: "x" | "y", positionPt: number) => string | null;
  /** Live guide position while dragging — coalesced into one history entry by the command engine. */
  setGuidePosition: (guideId: string, positionPt: number) => void;
  removeGuide: (guideId: string) => void;

  setViewport: (size: ViewportSize) => void;
  setZoom: (zoom: number, anchor?: Point) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomTo: (percent: number) => void;
  zoomToFitPage: () => void;
  zoomToFitWidth: () => void;
  panBy: (delta: Point) => void;
  setPan: (pan: Point) => void;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
}

/** Height of one page in points — pages in a document share the page setup. */
export function pageHeightPt(document: Document): number {
  return document.pageSetup.heightPt;
}

export function pageWidthPt(document: Document): number {
  return document.pageSetup.widthPt;
}

/** Top edge of page `index` in document coordinates, in points. */
export function pageTopPt(document: Document, index: number): number {
  return pagePosition(document, index).topPt;
}

/** Left edge of page `index` in document coordinates, in points (non-zero on a spread). */
export function pageLeftPt(document: Document, index: number): number {
  return pagePosition(document, index).leftPt;
}

/** Finds an object by id in a page's object list, descending into groups. */
export function findObjectById(objects: readonly PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id) return object;
    if (object.type === "group") {
      const child = findObjectById(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

/** Height of the whole page stack in points. */
export function stackHeightPt(document: Document): number {
  return stackSizePt(document).heightPt;
}

export { pagePosition, pageSides, stackSizePt };

/** Centres `contentPt` (a point-space rectangle) in the viewport at `zoom`. */
function centrePan(
  viewport: ViewportSize,
  content: { x: number; y: number; widthPt: number; heightPt: number },
  zoom: number,
): Point {
  return {
    x: viewport.width / 2 - (content.x + content.widthPt / 2) * zoom,
    y: viewport.height / 2 - (content.y + content.heightPt / 2) * zoom,
  };
}

/** Nearest zoom stop in the requested direction. */
function stepZoom(current: number, direction: 1 | -1): number {
  if (direction === 1) {
    const next = ZOOM_STOPS.find((stop) => stop > current + 1e-6);
    return next ?? ZOOM_MAX;
  }
  const lower = [...ZOOM_STOPS].reverse().find((stop) => stop < current - 1e-6);
  return lower ?? ZOOM_MIN;
}

/**
 * Opens the editor on a US-Letter page with a little starter content (`starterDocument.ts`), so a
 * fresh session shows real laid-out text rather than an empty white sheet. `?pages=16` builds the
 * multi-page fixture the E2E suite uses to prove that panning a long document does not re-lay it out.
 */
function initialDocument(): Document {
  if (typeof window === "undefined") return createBlankDocument();
  const params = new URLSearchParams(window.location.search);
  const requested = Number(params.get("pages"));
  const pageCount = Number.isFinite(requested) && requested >= 1 ? Math.trunc(requested) : 1;
  return createStarterDocument({
    pageCount,
    watermark: params.get("watermark") === "1",
    missingImage: params.get("missingImage") === "1",
  });
}

/** A fresh, unique guide id (the document model only requires it to be non-empty and unique). */
function newGuideId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const suffix = uuid ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `guide_${suffix}`;
}

function clampIndex(index: number, pageCount: number): number {
  if (!Number.isInteger(index) || pageCount <= 0) return 0;
  return Math.min(pageCount - 1, Math.max(0, index));
}

const initialViewport: ViewportSize = { width: 0, height: 0 };

/**
 * The command engine behind every document edit (`@opub/core`'s `DocumentStore`): it owns the undo
 * and redo stacks and coalesces a drag into one history entry. The zustand store owns the
 * *session* — selection, zoom, pan, grid/guide display — and mirrors the engine's document after
 * each command, so the document still has exactly one source of truth and no component ever writes
 * to it directly.
 */
let commandEngine: CommandStore | null = null;

function engineFor(document: Document): CommandStore {
  if (commandEngine !== null && commandEngine.getDocument() === document) {
    return commandEngine;
  }
  if (commandEngine !== null) {
    const current = commandEngine.getDocument();
    const onlyDocumentFieldsChanged =
      document.id === current.id &&
      document.pages === current.pages &&
      document.stories === current.stories &&
      document.assets === current.assets &&
      document.pageSetup === current.pageSetup;
    if (onlyDocumentFieldsChanged) {
      commandEngine.rebase(document);
      return commandEngine;
    }
  }
  commandEngine = new CommandStore({ initialDocument: document });
  return commandEngine;
}

export const useDocumentStore = create<DocumentStore>()(
  immer((set, get) => ({
    document: initialDocument(),
    activePageIndex: 0,
    zoom: 1,
    pan: { x: 0, y: 0 },
    viewport: initialViewport,
    fitted: false,
    selectedObjectIds: [],
    cropObjectId: null,
    masterEditId: null,
    showGrid: false,
    gridPt: DEFAULT_GRID_PT,
    snapToGrid: false,
    showFlow: false,
    showGuides: true,
    snapToGuides: true,
    previewMode: false,
    guideDraft: null,
    snapGuides: [],
    transformHud: null,
    textEdit: null,
    textSelection16: null,
    drawTool: null,
    formatPainter: null,
    findReplace: { open: false, mode: "find" },

    canUndo: false,
    canRedo: false,
    dirty: false,

    setDocument: (document) => {
      commandEngine = new CommandStore({ initialDocument: document });
      set((state) => {
        state.document = document;
        state.activePageIndex = 0;
        state.selectedObjectIds = [];
        state.cropObjectId = null;
        state.masterEditId = null;
        // Until the view is fitted below, the new document has no view yet. An unchanged pasteboard
        // does not fire the `ResizeObserver`, so this must refit here rather than wait (#180).
        state.fitted = false;
        state.guideDraft = null;
        state.snapGuides = [];
        state.transformHud = null;
        state.textEdit = null;
        state.textSelection16 = null;
        state.drawTool = null;
        state.formatPainter = null;
        state.canUndo = false;
        state.canRedo = false;
        // A replacement, not an edit: the adopted document *is* what the session has, nothing of
        // the previous document survives, so there is nothing left to warn about (issue #203).
        state.dirty = false;
      });
      // Refit the new document into the pasteboard that is already on screen (#180): opening a
      // facing-pages file (or replacing a spread with a single-page one) used to leave page 1
      // half-clipped until the user clicked "Fit page", because the viewport size did not change
      // and so `setViewport` — the only other fit trigger — never ran. A zero-sized viewport means
      // the pasteboard has not measured itself yet; `setViewport` fits it on the first observation.
      const { viewport } = get();
      if (viewport.width > 0 && viewport.height > 0) {
        get().zoomToFitPage();
        set((state) => {
          state.fitted = true;
        });
      }
    },

    clearDirty: () =>
      set((state) => {
        state.dirty = false;
      }),

    openFindReplace: (mode = "find") =>
      set((state) => {
        state.findReplace.open = true;
        state.findReplace.mode = mode;
      }),

    closeFindReplace: () =>
      set((state) => {
        state.findReplace.open = false;
      }),

    setDisplayUnit: (unit) => {
      set((state) => {
        state.document.displayUnit = unit;
      });
      commandEngine?.rebase(get().document);
    },

    setActivePage: (index) =>
      set((state) => {
        if (index < 0 || index >= state.document.pages.length) return;
        state.activePageIndex = index;
        state.selectedObjectIds = [];
        state.cropObjectId = null;
        // Guides belong to the page that was being dragged; switching pages drops them.
        state.snapGuides = [];
        state.transformHud = null;
        // Editing is per-page; leaving the page ends the session (the overlay flushes on unmount).
        state.textEdit = null;
      }),

    setSelection: (ids) =>
      set((state) => {
        state.selectedObjectIds = ids;
        // Leaving the cropped object ends crop mode; selecting another object must not leave a
        // crop session pointing at an object no longer selected.
        if (state.cropObjectId !== null && !ids.includes(state.cropObjectId)) {
          state.cropObjectId = null;
        }
      }),

    toggleSelection: (id) =>
      set((state) => {
        state.selectedObjectIds = state.selectedObjectIds.includes(id)
          ? state.selectedObjectIds.filter((candidate) => candidate !== id)
          : [...state.selectedObjectIds, id];
        if (state.cropObjectId !== null && !state.selectedObjectIds.includes(state.cropObjectId)) {
          state.cropObjectId = null;
        }
      }),

    clearSelection: () =>
      set((state) => {
        state.selectedObjectIds = [];
        state.cropObjectId = null;
      }),

    setCropObject: (id) =>
      set((state) => {
        state.cropObjectId = id;
      }),

    setSnapGuides: (guides) =>
      set((state) => {
        state.snapGuides = [...guides];
      }),

    setTransformHud: (hud) =>
      set((state) => {
        state.transformHud = hud;
      }),

    enterMasterEdit: (masterId) =>
      set((state) => {
        if (state.document.masterPages[masterId] === undefined) return;
        state.masterEditId = masterId;
        state.selectedObjectIds = [];
        state.cropObjectId = null;
        state.drawTool = null;
      }),

    exitMasterEdit: () =>
      set((state) => {
        state.masterEditId = null;
        state.selectedObjectIds = [];
        state.cropObjectId = null;
      }),

    assignMasterPage: (masterId) => {
      const state = get();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) return;
      if ((page.masterPageId ?? null) === masterId) return;
      get().executeCommand({ type: "AssignMasterPage", pageId: page.id, masterPageId: masterId });
    },

    createMasterPage: (options = {}) => {
      const document = get().document;
      const id = newMasterPageId();
      const masterPage: {
        id: string;
        name: string;
        objects: PageObject[];
        watermark?: boolean;
      } = {
        id,
        name: options.name ?? nextMasterName(document),
        objects: [],
      };
      if (options.watermark === true) masterPage.watermark = true;
      get().executeCommand({ type: "CreateMasterPage", masterPage });
      // `executeCommand` swallows a refused command, so report success from the adopted document.
      return get().document.masterPages[id] === undefined ? null : id;
    },

    updateMasterPage: (masterPageId, patch) => {
      const master = get().document.masterPages[masterPageId];
      if (master === undefined) return;
      if (patch.name !== undefined && patch.name === master.name) return;
      if (patch.watermark !== undefined && patch.watermark === (master.watermark === true)) return;
      if (patch.name === undefined && patch.watermark === undefined) return;
      get().executeCommand({ type: "UpdateMasterPage", masterPageId, patch });
    },

    deleteMasterPage: (masterPageId) => {
      const document = get().document;
      if (document.masterPages[masterPageId] === undefined) return;
      // Same rule as the command (`master-page-in-use`): a dangling `masterPageId` is invalid.
      if (document.pages.some((page) => page.masterPageId === masterPageId)) return;
      get().executeCommand({ type: "DeleteMasterPage", masterPageId });
    },

    beginTextEdit: (session) =>
      set((draft) => {
        draft.textEdit = session;
        draft.textSelection16 = null;
        // Editing owns the pointer and the keyboard: a lingering selection frame or marquee
        // would sit over the caret, so both are dropped.
        draft.selectedObjectIds = [];
        draft.cropObjectId = null;
        draft.snapGuides = [];
        draft.drawTool = null;
      }),

    endTextEdit: () =>
      set((draft) => {
        draft.textEdit = null;
        draft.textSelection16 = null;
      }),

    setTextSelection16: (selection) =>
      set((draft) => {
        draft.textSelection16 = selection;
      }),

    setDrawTool: (kind: CreatableKind | null) =>
      set((draft) => {
        draft.drawTool = kind;
      }),

    armFormatPainter: () => {
      const state = get();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) return false;
      const selected = selectedObjects(page, state.selectedObjectIds);
      // Exactly one top-level object: "copy this object's style" has no meaning for a marquee or a
      // group, and a group/table has no style the painter can carry anyway.
      if (selected.length !== 1) return false;
      const capture = formatPainterCapture(state.document, selected[0]!);
      if (capture === null) return false;
      set((draft) => {
        draft.formatPainter = capture;
        // One canvas mode at a time: arming the painter leaves crop and draw.
        draft.cropObjectId = null;
        draft.drawTool = null;
      });
      return true;
    },

    cancelFormatPainter: () =>
      set((draft) => {
        draft.formatPainter = null;
      }),

    applyFormatPainter: (objectId) => {
      const state = get();
      const capture = state.formatPainter;
      if (capture === null) return false;
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) return false;
      const target = findObjectById(page.objects, objectId);
      if (target === undefined) return false;
      const story = target.type === "text" ? state.document.stories[target.storyId] : undefined;
      const command = formatPainterCommand(capture, target, {
        pageId: page.id,
        ...(story === undefined ? {} : { paragraphs: story.paragraphs }),
        // `UpdateText` has no `assertUnlocked`: hand the painter the ancestor-aware lock answer so
        // a protected frame is refused instead of restyled through the story.
        targetLocked: target.locked || lockedThroughAncestors(page.objects, target.id),
      });
      // One click, one paint: whether or not the command lands, the painter returns to Select mode
      // (an incompatible or locked target is refused, not left armed forever).
      set((draft) => {
        draft.formatPainter = null;
      });
      if (command === null) return false;
      const before = get().document;
      get().executeCommand(command);
      const applied = get().document !== before;
      if (applied) get().setSelection([target.id]);
      return applied;
    },

    commitDraw: (draw) => {
      const state = get();
      const pageId = draw.pageId;
      const pageExists = state.document.pages.some((page) => page.id === pageId);
      const box = placementFromDraw(
        draw.kind,
        draw.start,
        draw.end,
        draw.pageWidthPt,
        draw.pageHeightPt,
      );
      // A drag too thin to make a real box cancels before anything touches the document: no
      // command, no history entry, and the tool stays armed so the user can draw again (#259).
      if (box === null) return null;
      const id = newObjectId(draw.kind);
      if (pageExists) {
        get().executeCommand(
          createObjectCommand({
            pageId,
            id,
            kind: draw.kind,
            pageSetup: state.document.pageSetup,
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
          }),
        );
      }
      // `executeCommand` swallows a refused command, so success is read back from the document.
      const created = get()
        .document.pages.find((page) => page.id === pageId)
        ?.objects.some((object) => object.id === id);
      if (created === true) get().setSelection([id]);
      // One draw per armed tool: whether or not the box landed, the gesture ends in Select mode.
      set((draft) => {
        draft.drawTool = null;
      });
      return created === true ? id : null;
    },

    executeCommand: (command) => {
      const engine = engineFor(get().document);
      let result;
      try {
        result = engine.execute(command);
      } catch (error) {
        // An invalid geometry (e.g. a resize below a text frame's 1 pt minimum) is a no-op: the
        // document and the history are untouched and the drag simply stops shrinking the object.
        if (error instanceof CommandError) return;
        throw error;
      }
      set((state) => {
        state.document = result.document;
        state.canUndo = engine.canUndo;
        state.canRedo = engine.canRedo;
        // The one place an edit becomes visible: a command ran, so the on-disk copy (if any) is
        // stale until the next save (issue #203).
        state.dirty = true;
        // A master-edit session cannot outlive the master it pointed at (undo may remove it).
        if (
          state.masterEditId !== null &&
          state.document.masterPages[state.masterEditId] === undefined
        ) {
          state.masterEditId = null;
        }
      });
    },

    executeBatch: (commands) => {
      if (commands.length === 0) return;
      const engine = engineFor(get().document);
      let result;
      try {
        result = engine.executeBatch(commands);
      } catch (error) {
        // One refused command rolls the whole batch back inside the engine, so the document and
        // both history stacks stay exactly as they were.
        if (error instanceof CommandError) return;
        throw error;
      }
      set((state) => {
        state.document = result.document;
        state.canUndo = engine.canUndo;
        state.canRedo = engine.canRedo;
        state.dirty = true;
        if (
          state.masterEditId !== null &&
          state.document.masterPages[state.masterEditId] === undefined
        ) {
          state.masterEditId = null;
        }
      });
    },

    undo: () => {
      const engine = engineFor(get().document);
      const document = engine.undo();
      if (document === null) return;
      set((state) => {
        state.document = document;
        state.activePageIndex = clampIndex(state.activePageIndex, document.pages.length);
        state.canUndo = engine.canUndo;
        state.canRedo = engine.canRedo;
        // Stepping back through history is still a departure from the saved copy: the file on disk
        // was never written, so the session stays dirty until a save (issue #203).
        state.dirty = true;
        if (state.masterEditId !== null && document.masterPages[state.masterEditId] === undefined) {
          state.masterEditId = null;
        }
        state.selectedObjectIds = state.selectedObjectIds.filter((id) =>
          document.pages.some((page) => findObjectById(page.objects, id) !== undefined),
        );
        if (state.cropObjectId !== null && !state.selectedObjectIds.includes(state.cropObjectId)) {
          state.cropObjectId = null;
        }
      });
    },

    redo: () => {
      const engine = engineFor(get().document);
      const document = engine.redo();
      if (document === null) return;
      set((state) => {
        state.document = document;
        state.activePageIndex = clampIndex(state.activePageIndex, document.pages.length);
        state.canUndo = engine.canUndo;
        state.canRedo = engine.canRedo;
        state.dirty = true;
        if (state.masterEditId !== null && document.masterPages[state.masterEditId] === undefined) {
          state.masterEditId = null;
        }
        state.selectedObjectIds = state.selectedObjectIds.filter((id) =>
          document.pages.some((page) => findObjectById(page.objects, id) !== undefined),
        );
        if (state.cropObjectId !== null && !state.selectedObjectIds.includes(state.cropObjectId)) {
          state.cropObjectId = null;
        }
      });
    },

    linkFrames: (fromFrameId, toFrameId) => {
      if (fromFrameId === toFrameId) return;
      get().executeCommand({ type: "LinkFrames", fromFrameId, toFrameId });
    },

    unlinkFrames: (frameId) => {
      get().executeCommand({ type: "UnlinkFrames", frameId });
    },

    addPage: () => {
      const state = get();
      const index = Math.min(state.activePageIndex + 1, state.document.pages.length);
      get().executeCommand({
        type: "AddPage",
        page: { id: newPageId(), objects: [], guides: [] },
        index,
      });
      if (get().document === state.document) return;
      set((draft) => {
        draft.activePageIndex = index;
        draft.selectedObjectIds = [];
        draft.cropObjectId = null;
      });
    },

    duplicatePage: (index) => {
      const state = get();
      const source = clampIndex(index ?? state.activePageIndex, state.document.pages.length);
      const pageId = state.document.pages[source]?.id;
      if (pageId === undefined) return;
      get().executeCommand({ type: "DuplicatePage", pageId });
      if (get().document === state.document) return;
      set((draft) => {
        draft.activePageIndex = source + 1;
        draft.selectedObjectIds = [];
        draft.cropObjectId = null;
      });
    },

    deletePage: (index) => {
      const state = get();
      if (state.document.pages.length <= 1) return;
      const target = clampIndex(index ?? state.activePageIndex, state.document.pages.length);
      const pageId = state.document.pages[target]?.id;
      if (pageId === undefined) return;
      get().executeCommand({ type: "DeletePage", pageId });
      if (get().document === state.document) return;
      set((draft) => {
        draft.activePageIndex = clampIndex(
          Math.min(target, draft.document.pages.length - 1),
          draft.document.pages.length,
        );
        draft.selectedObjectIds = [];
        draft.cropObjectId = null;
      });
    },

    reorderPage: (from, to) => {
      const state = get();
      const count = state.document.pages.length;
      if (!Number.isInteger(from) || !Number.isInteger(to)) return;
      if (from < 0 || from >= count || to < 0 || to >= count || from === to) return;
      const pageId = state.document.pages[from]?.id;
      if (pageId === undefined) return;
      const activeId = state.document.pages[state.activePageIndex]?.id;
      get().executeCommand({ type: "ReorderPage", pageId, toIndex: to });
      if (get().document === state.document) return;
      set((draft) => {
        const nextIndex = draft.document.pages.findIndex((page) => page.id === activeId);
        draft.activePageIndex = clampIndex(
          nextIndex === -1 ? to : nextIndex,
          draft.document.pages.length,
        );
        draft.selectedObjectIds = [];
        draft.cropObjectId = null;
      });
    },

    setFacingPages: (enabled) => {
      if (get().document.pageSetup.facingPages === enabled) return;
      get().executeCommand({ type: "SetPageSetup", pageSetup: { facingPages: enabled } });
    },

    setDocumentTitle: (title) => {
      if (get().document.title === title) return;
      get().executeCommand({ type: "SetDocumentTitle", title });
    },

    updatePageSetup: (patch) => {
      if (Object.keys(patch).length === 0) return;
      get().executeCommand({ type: "SetPageSetup", pageSetup: patch });
    },

    setShowGrid: (show) =>
      set((draft) => {
        draft.showGrid = show;
      }),

    setSnapToGrid: (snap) =>
      set((draft) => {
        draft.snapToGrid = snap;
      }),

    setShowFlow: (show) =>
      set((draft) => {
        draft.showFlow = show;
      }),

    setShowGuides: (show) =>
      set((draft) => {
        draft.showGuides = show;
      }),

    // Preview Mode (#479). Both entry points — the `W` key and the toolbar button — land here, and
    // neither writes anything but this one boolean: the grid/guide/flow flags, the selection, the
    // zoom and the document are all left exactly as they were, so leaving the mode restores the
    // previous chrome instead of re-showing everything.
    setPreviewMode: (show) =>
      set((draft) => {
        draft.previewMode = show;
      }),

    togglePreviewMode: () =>
      set((draft) => {
        draft.previewMode = !draft.previewMode;
      }),

    setSnapToGuides: (snap) =>
      set((draft) => {
        draft.snapToGuides = snap;
      }),

    setGuideDraft: (draft) =>
      set((state) => {
        state.guideDraft = draft;
      }),

    addGuide: (axis, positionPt) => {
      const state = get();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined || !Number.isFinite(positionPt)) return null;
      const limit =
        axis === "x" ? state.document.pageSetup.widthPt : state.document.pageSetup.heightPt;
      const guide: Guide = {
        id: newGuideId(),
        axis,
        positionPt: Math.min(limit, Math.max(0, positionPt)),
      };
      get().executeCommand({ type: "AddGuide", pageId: page.id, guide });
      return guide.id;
    },

    setGuidePosition: (guideId, positionPt) => {
      const state = get();
      if (!Number.isFinite(positionPt)) return;
      const page = state.document.pages[state.activePageIndex];
      const guide = page?.guides.find((candidate) => candidate.id === guideId);
      if (page === undefined || guide === undefined) return;
      const limit =
        guide.axis === "x" ? state.document.pageSetup.widthPt : state.document.pageSetup.heightPt;
      const clamped = Math.min(limit, Math.max(0, positionPt));
      if (clamped === guide.positionPt) return;
      get().executeCommand({ type: "MoveGuide", pageId: page.id, guideId, positionPt: clamped });
    },

    removeGuide: (guideId) => {
      const state = get();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) return;
      if (!page.guides.some((guide) => guide.id === guideId)) return;
      get().executeCommand({ type: "RemoveGuide", pageId: page.id, guideId });
    },

    setViewport: (size) => {
      if (size.width <= 0 || size.height <= 0) return;
      set((state) => {
        state.viewport = { width: size.width, height: size.height };
      });
      if (!get().fitted) {
        get().zoomToFitPage();
        set((state) => {
          state.fitted = true;
        });
      }
    },

    setZoom: (zoom, anchor) => {
      const next = clampZoom(zoom);
      const { zoom: current, pan, viewport } = get();
      const focus = anchor ?? { x: viewport.width / 2, y: viewport.height / 2 };
      set((state) => {
        // Keep the document point under the anchor pinned where it was: nothing jumps under the cursor.
        state.pan = {
          x: focus.x - ((focus.x - pan.x) / current) * next,
          y: focus.y - ((focus.y - pan.y) / current) * next,
        };
        state.zoom = next;
      });
    },

    zoomIn: () => get().setZoom(stepZoom(get().zoom, 1)),
    zoomOut: () => get().setZoom(stepZoom(get().zoom, -1)),
    zoomTo: (percent) => get().setZoom(percent / 100),

    zoomToFitPage: () => {
      const { document, activePageIndex, viewport } = get();
      if (viewport.width <= 0 || viewport.height <= 0) return;
      const widthPt = pageWidthPt(document);
      const heightPt = pageHeightPt(document);
      const zoom = clampZoom(
        Math.min(
          (viewport.width - FIT_PADDING_PX * 2) / widthPt,
          (viewport.height - FIT_PADDING_PX * 2) / heightPt,
        ),
      );
      const pageTop = pageTopPt(document, activePageIndex);
      const pageLeft = pageLeftPt(document, activePageIndex);
      set((state) => {
        state.zoom = zoom;
        state.pan = centrePan(viewport, { x: pageLeft, y: pageTop, widthPt, heightPt }, zoom);
      });
    },

    zoomToFitWidth: () => {
      const { document, activePageIndex, viewport } = get();
      if (viewport.width <= 0 || viewport.height <= 0) return;
      const widthPt = pageWidthPt(document);
      const heightPt = pageHeightPt(document);
      const zoom = clampZoom((viewport.width - FIT_PADDING_PX * 2) / widthPt);
      const pageTop = pageTopPt(document, activePageIndex);
      const pageLeft = pageLeftPt(document, activePageIndex);
      set((state) => {
        state.zoom = zoom;
        state.pan = centrePan(viewport, { x: pageLeft, y: pageTop, widthPt, heightPt }, zoom);
      });
    },

    panBy: (delta) =>
      set((state) => {
        state.pan = { x: state.pan.x + delta.x, y: state.pan.y + delta.y };
      }),

    setPan: (pan) =>
      set((state) => {
        state.pan = { x: pan.x, y: pan.y };
      }),
  })),
);
