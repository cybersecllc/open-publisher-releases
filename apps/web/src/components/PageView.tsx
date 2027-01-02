import type { Document, Page } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { PageCanvas, type PageCanvasProps } from "../canvas/PageCanvas.js";
import { panelLabelPlacements, type PanelLabelPlacement } from "./panelLabels.js";
import { TextEditingOverlay } from "../editing/TextEditingOverlay.js";
import { selectedTextFrameId, textEditSeedFor, TEXT_EDIT_KEYS } from "../editing/textEditEntry.js";
import { buildCaretModel, caretFromPoint, registryAdvance } from "../editing/textEdit.js";
import {
  cellText,
  clampCellOffset,
  isDoublePress,
  tableCellUnderPoint,
  type TablePress,
  type TablePoint,
} from "../editing/tableEdit.js";
import { tableCellEditSeedFor } from "../editing/tableCellEdit.js";
import { SelectionOverlay } from "../selection/SelectionOverlay.js";
import { SmartGuidesOverlay } from "../selection/SmartGuidesOverlay.js";
import {
  canvasObjectElementId,
  cycleSelection,
  type CanvasCycleDirection,
} from "../selection/canvasKeyboard.js";
import { findObjectById, frameTextEditSession, useDocumentStore } from "../state/documentStore.js";
import { TextFlowOverlay } from "../selection/TextFlowOverlay.js";
import { shouldRestoreCanvasFocus } from "../a11y/canvasFocus.js";
import { pageTextBlocks } from "../a11y/pageText.js";
import { canvasTextMirror, selectedTextStory } from "../a11y/canvasText.js";
import { selectedCanvasObjectAnnouncement } from "../a11y/canvasObject.js";

/**
 * The instruction `aria-describedby` names for the canvas object list (#40, A8). It is sr-only:
 * the pane's own behaviour is unchanged, this only tells a screen-reader user which keys the run
 * answers to, because a `listbox` role alone does not promise `Tab`.
 */
const CANVAS_OBJECT_HINT =
  "Tab selects the next object on this page and Shift+Tab the previous one. " +
  "Enter or F2 edits the selected text frame, Delete or Backspace deletes the selection. " +
  "With one object selected, Tab reaches its eight resize handles and its rotate handle: " +
  "the arrow keys resize by 1 point (Shift+Arrow by 10 points) and the rotate handle turns " +
  "with Left and Right (Shift+Arrow by 15 degrees).";

/**
 * One page on the pasteboard: the page box (in points, positioned by the stack) plus the #24 SVG
 * renderer for it.
 *
 * Memoised on purpose: panning and zooming only change the parent's CSS transform, and `layout` and
 * `registry` are identity-stable until the document or the font set actually changes, so these
 * components must not re-render (and their SVG must not be rebuilt) while the user drags the
 * canvas. Keys are page ids, so a 16-page document pans without touching the page layout.
 *
 * Positions are points relative to the page stack's origin: `leftPt` is non-zero for the right-hand
 * page of a spread. `margins` carries resolved left/right values (see `pageSides`), so a verso's
 * inside margin really is at the spine.
 *
 * Until the bundled fonts have loaded there is no registry and therefore no layout, so the page
 * falls back to a white sheet with the dashed margin guide — the same empty page the shell drew
 * before the canvas module landed.
 */
export interface PageViewProps {
  document: Document;
  page: Page;
  index: number;
  active: boolean;
  widthPt: number;
  heightPt: number;
  /** Top edge of this page in document coordinates, in points. */
  topPt: number;
  /** Left edge of this page in document coordinates, in points (spreads only). */
  leftPt: number;
  margins: { top: number; bottom: number; left: number; right: number };
  label: string;
  /** The document's layout, or `null` while the fonts are still loading. */
  layout: LayoutResult | null;
  /** The registry that layout was measured with; `null` under the same condition. */
  registry: FontRegistry | null;
  /** Draw the layout grid over the page. */
  showGrid: boolean;
  /** Grid interval in points. */
  gridPt: number;
  /** Asset id → image URL; without it image frames paint nothing. */
  assets?: Readonly<Record<string, string>> | undefined;
  /** Image object in on-canvas crop mode (issue #50), or `null`. */
  cropObjectId?: string | null;
  onCropOffsets?: PageCanvasProps["onCropOffsets"];
  onCropScale?: PageCanvasProps["onCropScale"];
  onCropDone?: PageCanvasProps["onCropDone"];
}

function FallbackPage({
  widthPt,
  heightPt,
  margins,
  label,
}: Pick<PageViewProps, "widthPt" | "heightPt" | "margins" | "label">) {
  const marginWidth = Math.max(0, widthPt - margins.left - margins.right);
  const marginHeight = Math.max(0, heightPt - margins.top - margins.bottom);

  return (
    <svg
      role="img"
      aria-label={label}
      width={widthPt}
      height={heightPt}
      viewBox={`0 0 ${widthPt} ${heightPt}`}
      style={{ display: "block", background: "#ffffff" }}
    >
      <rect x={0} y={0} width={widthPt} height={heightPt} fill="#ffffff" />
      <rect
        x={margins.left}
        y={margins.top}
        width={marginWidth}
        height={marginHeight}
        fill="none"
        stroke="#c7d2fe"
        strokeDasharray="6 6"
      />
    </svg>
  );
}

function GridOverlay({ gridPt }: { gridPt: number }) {
  return (
    <div
      data-testid="page-grid"
      data-grid-pt={gridPt}
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        backgroundImage:
          "repeating-linear-gradient(to right, rgba(99,102,241,0.22) 0 1px, transparent 1px 100%)," +
          "repeating-linear-gradient(to bottom, rgba(99,102,241,0.22) 0 1px, transparent 1px 100%)",
        backgroundSize: `${gridPt}px ${gridPt}px`,
      }}
    />
  );
}

/**
 * Non-printing panel labels for folded templates (#224), drawn above the page's top edge on the
 * pasteboard — one name centred over each panel the page's fold guides cut.
 *
 * Pure chrome: `aria-hidden` (the page's own `aria-label` still names the page for screen readers),
 * `pointerEvents: none` so a label never steals a press from the canvas, and no part of the DOM
 * reaches the PDF or the raster export — those paint `LayoutResult`, which knows nothing about
 * labels. The print stylesheet hides `[data-testid="panel-label"]` with the rest of the editor
 * chrome, and `tests/panel-labels.test.ts` asserts the exported PDF carries none of the text.
 */
const PANEL_LABEL_HEIGHT_PX = 14;

function PanelLabelChrome({ placements }: { placements: readonly PanelLabelPlacement[] }) {
  if (placements.length === 0) return null;
  return (
    <>
      {placements.map((placement, index) => (
        <div
          key={`${index}-${placement.label}`}
          data-testid="panel-label"
          data-panel-label={placement.label}
          data-panel-index={index}
          aria-hidden="true"
          style={{
            position: "absolute",
            left: placement.leftPt,
            top: -(PANEL_LABEL_HEIGHT_PX + 5),
            width: placement.widthPt,
            height: PANEL_LABEL_HEIGHT_PX,
            lineHeight: `${PANEL_LABEL_HEIGHT_PX}px`,
            textAlign: "center",
            fontSize: 9,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            whiteSpace: "nowrap",
            color: "#94a3b8",
            pointerEvents: "none",
            userSelect: "none",
          }}
        >
          {placement.label}
        </div>
      ))}
    </>
  );
}

function PageViewImpl({
  document,
  page,
  index,
  active,
  widthPt,
  heightPt,
  topPt,
  leftPt,
  margins,
  label,
  layout,
  registry,
  showGrid,
  gridPt,
  assets,
  cropObjectId = null,
  onCropOffsets,
  onCropScale,
  onCropDone,
}: PageViewProps) {
  // Only this page's editing session turns its glyphs off / mounts the overlay; other pages'
  // selector returns null, so a burst of typing does not re-render the rest of the stack.
  const editingFrameId = useDocumentStore((state) => {
    const session = frameTextEditSession(state.textEdit);
    return session !== null && session.pageIndex === index ? session.frameId : null;
  });
  // A table-cell session mounts the same overlay but hides no frame's glyphs; it hides the edited
  // cell's own runs instead (`editingCell` below).
  const cellEditing = useDocumentStore(
    (state) => state.textEdit !== null && state.textEdit.pageIndex === index,
  );
  const cellSession = useDocumentStore((state) =>
    state.textEdit !== null &&
    state.textEdit.kind === "tableCell" &&
    state.textEdit.pageIndex === index
      ? state.textEdit
      : null,
  );
  /**
   * The cell whose painted text the canvas must skip while its draft is in the overlay (#168).
   * Identity is the session's own object, so the memo only changes when the session does.
   */
  const editingCell = useMemo(
    () =>
      cellSession === null
        ? null
        : { objectId: cellSession.objectId, row: cellSession.row, column: cellSession.column },
    [cellSession],
  );
  // The `Flow` view toggle (#194) rides the same view state as the grid: one selector per page,
  // and the overlay takes it as a prop so `PageView` stays the only thing that reads view state.
  const showFlow = useDocumentStore((state) => state.showFlow);
  /**
   * Preview Mode (#479) suppresses the *painted* chrome as well as the CSS-hidden chrome: margin
   * guides come from `PageCanvas`'s own `showGuides` prop, and the grid/chain arrows are JSX, not a
   * test-id wrapper. The document, the layout result and the selection are untouched — only what the
   * page paints on top of the trim changes.
   */
  const previewMode = useDocumentStore((state) => state.previewMode);
  /**
   * The object selection the canvas list marks and the `Tab` run steps from (#40, A8). Subscribed
   * here, not read at key time, so the painted `aria-selected` state follows the store like the
   * selection chrome does.
   */
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);

  /**
   * Double-click on a text frame: the caret is placed by `caretFromPoint` over the *same*
   * `LayoutResult` the canvas painted, so `run.x`, `line.baselineY` and `run.fontSizePt` are the
   * only inputs — no CSS measurement and no DOM rect on text.
   */
  const beginTextEdit = useCallback(
    (objectId: string, point: { readonly x: number; readonly y: number }) => {
      if (layout === null || registry === null) return;
      const frame = page.objects.find((object) => object.id === objectId && object.type === "text");
      if (frame === undefined || frame.type !== "text") return;
      const story = document.stories[frame.storyId];
      if (story === undefined) return;
      const frameLayout = layout.frames.find((candidate) => candidate.frameId === frame.id);
      const advance = registryAdvance(registry);
      const fallbackX = frame.x + (frame.paddingPt?.left ?? 0);
      const model = buildCaretModel(story.paragraphs, frameLayout?.lines ?? [], advance, fallbackX);
      const caret =
        frameLayout === undefined
          ? { paragraphIndex: 0, charOffset: 0 }
          : caretFromPoint(model, story.paragraphs, point);
      useDocumentStore.getState().beginTextEdit({
        kind: "frame",
        frameId: frame.id,
        storyId: frame.storyId,
        pageIndex: index,
        caret,
      });
    },
    [document.stories, index, layout, page.objects, registry],
  );

  const pageRef = useRef<HTMLDivElement | null>(null);

  /**
   * Keyboard entry into text editing (#40, A8). `Enter` or `F2` on the focused page opens the
   * selected text frame with the caret at the start of its story — the double-click's job, done
   * from the keyboard. The pane is a real tab stop (`tabIndex={0}`), so this is reachable without
   * a pointer, and the rule for *which* frame may be edited lives in `textEditEntry.ts`. The same
   * keys open a selected table at its first editable cell (`tableCellEditSeedFor` in
   * `tableCellEdit.ts`), which is the keyboard equivalent of double-clicking the grid.
   */
  const onCanvasKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const store = useDocumentStore.getState();
      // The object run (#40, A8). `Tab` and `Shift+Tab` walk the active page's visible objects in
      // paint order — the same order a click travels, bottom to top — and `cycleSelection` answers
      // `null` at either end, which returns here *without* `preventDefault` so the browser moves
      // focus on and the pane never becomes a keyboard trap. This branch sits before the modifier
      // guard below because `Shift+Tab` is the only shift chord the canvas owns; every other
      // modified key is still left to the browser and to the app-level shortcuts.
      if (event.key === "Tab" && active && store.textEdit === null) {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const direction: CanvasCycleDirection = event.shiftKey ? "previous" : "next";
        const target = cycleSelection(page, store.selectedObjectIds, direction);
        if (target === null) return;
        event.preventDefault();
        store.setSelection([target]);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (!TEXT_EDIT_KEYS.includes(event.key)) return;
      if (store.textEdit !== null) return;
      const frameId = selectedTextFrameId(store.document, index, store.selectedObjectIds);
      if (frameId !== null) {
        const seed = textEditSeedFor(store.document, index, frameId);
        if (seed === null) return;
        event.preventDefault();
        store.beginTextEdit({ kind: "frame", ...seed });
        return;
      }
      // A selected table opens for cell editing on the same keys (#40, A8 remainder), with the
      // caret in its first editable cell — the keyboard equivalent of double-clicking the grid.
      const cellSeed = tableCellEditSeedFor(store.document, index, store.selectedObjectIds);
      if (cellSeed === null) return;
      event.preventDefault();
      store.beginTextEdit(cellSeed);
    },
    [active, index, page],
  );

  /**
   * Double-click into a table cell (#168, slice 3). Capture phase, so the press is seen before the
   * canvas's own hit-test: page-box coordinates become page points (1 pt = one CSS px at zoom 1),
   * the cell is resolved by the pure `tableCellUnderPoint` rule — which bails when a text frame or
   * any other object is painted on top — and the session carries the cell's address, never a DOM
   * rect or a measured width. A single press is only recorded, so the existing click selection path
   * is untouched.
   */
  const lastPress = useRef<TablePress | null>(null);
  const onPointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || layout === null) return;
      const box = pageRef.current?.getBoundingClientRect();
      if (box === undefined || box.width <= 0 || widthPt <= 0) return;
      const scale = box.width / widthPt;
      if (!Number.isFinite(scale) || scale <= 0) return;
      const point: TablePoint = {
        x: (event.clientX - box.left) / scale,
        y: (event.clientY - box.top) / scale,
      };
      const previous = lastPress.current;
      lastPress.current = { timeMs: event.timeStamp, x: point.x, y: point.y };
      const store = useDocumentStore.getState();
      // An open session owns the pointer: a second double-click inside it must not restart it.
      if (store.textEdit !== null) return;
      if (!isDoublePress(previous, event.timeStamp, point)) return;
      const hit = tableCellUnderPoint(page.objects, point);
      if (hit === null) return;
      const object = findObjectById(page.objects, hit.tableId);
      if (object === undefined || object.type !== "table") return;
      event.preventDefault();
      store.beginTextEdit({
        kind: "tableCell",
        pageId: page.id,
        objectId: object.id,
        row: hit.row,
        column: hit.column,
        pageIndex: index,
        caret: clampCellOffset(cellText(object, hit), 0),
      });
    },
    [index, layout, page.id, page.objects, widthPt],
  );

  /**
   * Focus after a commit (#40, A15). The overlay's field unmounts on commit, so focus would fall to
   * `document.body` and the next Tab would restart at the skip link. When the editing field was the
   * thing that lost focus, hand it back to the page pane instead. A click-away commit leaves the
   * control that was clicked focused, which is what a pointer user expects.
   */
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !cellEditing) {
      const active = globalThis.document.activeElement;
      if (shouldRestoreCanvasFocus(active, pageRef.current, globalThis.document.body)) {
        pageRef.current?.focus();
      }
    }
    wasEditing.current = cellEditing;
  }, [cellEditing]);

  /**
   * Object-list semantics for the pane (#40, A8).
   *
   * While a text-editing session is open on this page the pane steps back to `role="group"`: the
   * overlay mounts a real `<textarea>` inside it, and a focusable text field inside a `listbox` is
   * invalid markup — the field would have to be an option's child. No key of the object run is live
   * then either (`onCanvasKeyDown` leaves Tab alone), so the two cannot disagree.
   */
  const objectListSemantics = !cellEditing;
  // The element the listbox's `aria-activedescendant` names: the selected object painted *here*,
  // so a selection on another page names nothing and the pane stays quiet.
  const selectedOnPage = selectedObjectIds.find((id) =>
    page.objects.some((object) => object.id === id),
  );
  const canvasHintId = `canvas-objects-hint-${page.id}`;
  /**
   * The selected frame's words (#722, A13). Exactly one selected text frame gets an sr-only
   * mirror of its story, which the pane's `aria-describedby` names after the hints.
   *
   * The text is the document model's story content — the same string the editor edits and
   * `@opub/layout` measures — never the SVG `<text>` runs, and nothing here re-measures or
   * re-wraps. Both memos depend on the selection's *story id*, never on `layout`, so moving the
   * selection cannot re-lay-out the page: the layout result is untouched by this feature.
   */
  const canvasTextId = `canvas-text-${page.id}`;
  const selectedStory = useMemo(
    () => selectedTextStory(page.objects, selectedObjectIds),
    [page.objects, selectedObjectIds],
  );
  const selectedStoryId = selectedStory?.storyId ?? null;
  const selectedStoryObjectId = selectedStory?.objectId ?? null;
  const canvasText = useMemo(
    () =>
      selectedStoryId === null || selectedStoryObjectId === null
        ? null
        : canvasTextMirror(
            { objectId: selectedStoryObjectId, storyId: selectedStoryId },
            document.stories[selectedStoryId],
          ),
    [selectedStoryId, selectedStoryObjectId, document.stories],
  );
  /**
   * The selected non-text object's own content (#727, A13): an image's alt text, or a table's
   * column headers and dimensions, taken from the document model — never `layout`, never a
   * re-measure. A shape, a group or an image without alt text yields `null`, so no region is
   * mounted for it and its option keeps announcing only its kind.
   */
  const canvasObjectId = `canvas-object-${page.id}`;
  const canvasObject = useMemo(
    () => selectedCanvasObjectAnnouncement(page.objects, selectedObjectIds),
    [page.objects, selectedObjectIds],
  );
  const objectSelection = useMemo(() => ({ selectedObjectIds }), [selectedObjectIds]);
  /**
   * The page's readable text (#40, A13): the words the canvas painted, taken from the same
   * `LayoutResult` the canvas painted them from and memoised on it, so a re-render of the pane —
   * a selection change, a grid toggle — never recomputes or duplicates them.
   */
  const pageTextId = `canvas-page-text-${page.id}`;
  const textBlocks = useMemo(
    () => (layout === null ? [] : pageTextBlocks(layout, page, index)),
    [layout, page, index],
  );

  /**
   * Object selection (#40, A8): the page becomes a named group of `option` children, which is what
   * the pane's `aria-activedescendant` has to name. Without `objectSelection` the page is one
   * picture — the semantics every non-interactive caller (thumbnail, preview, export) still wants.
   */
  return (
    <>
      {/* The hint `aria-describedby` points at — sr-only, so the canvas gains no visible chrome. */}
      <p id={canvasHintId} className="sr-only">
        {CANVAS_OBJECT_HINT}
      </p>
      {/*
        The selected frame's words (#722, A13): mounted only while exactly one text frame is
        selected, which is what makes it absent for an empty or multi selection. It is a sibling
        of the pane for the same reason the page region is — a `listbox` may hold only `option`s —
        and `aria-describedby` below names it, so a selection step announces the frame's story.
        Bounded at `CANVAS_TEXT_CAP` (500 code points plus `…`) so a long frame cannot flood a
        reader; the truncation is in `a11y/canvasText.ts` and `data-truncated` mirrors it here.
      */}
      {canvasText !== null && (
        <div
          id={canvasTextId}
          className="sr-only"
          data-testid="canvas-text"
          data-object-id={canvasText.objectId}
          data-story-id={canvasText.storyId}
          data-truncated={canvasText.truncated ? "true" : "false"}
        >
          {canvasText.text}
        </div>
      )}
      {/*
        The selected non-text object's content (#727, A13): an image's alt text or a table's
        headers and dimensions, mounted only while exactly one such object is selected, so it is
        absent for an empty or multi selection and for every kind with nothing to say. It is a
        sibling of the pane for the same reason the other regions are — a `listbox` may hold only
        `option`s — and the pane's `aria-describedby` names it alongside them. Bounded by the
        shared `CANVAS_TEXT_CAP`, with `data-truncated` mirroring whether anything was cut.
      */}
      {canvasObject !== null && (
        <div
          id={canvasObjectId}
          className="sr-only"
          data-testid="canvas-object"
          data-object-id={canvasObject.objectId}
          data-truncated={canvasObject.truncated ? "true" : "false"}
        >
          {canvasObject.text}
        </div>
      )}
      {/*
        The page's text (#40, A13): one `sr-only` region, named by the pane's `aria-describedby`
        alongside the key hint, so reaching the page announces the words on it. It is a sibling of
        the pane rather than a child because a `listbox` may hold only `option`s — the region is
        not focusable, has no `tabIndex`, and is never painted, so the pane's behaviour and the page
        box are unchanged. Blocks come from the same memoised `LayoutResult` the canvas painted —
        text-frame chains first, then each table's cell text — so a page with no text frames renders
        the region empty instead of omitting it.
      */}
      <div id={pageTextId} className="sr-only" data-testid="page-text" data-page-id={page.id}>
        {textBlocks.map((block) =>
          block.kind === "table" ? (
            <p key={`table-${block.tableId}`} data-table-id={block.tableId}>
              {block.text}
            </p>
          ) : (
            <p
              key={block.key}
              data-frame-id={block.frameId}
              data-paragraph-index={block.paragraphIndex}
            >
              {block.text}
            </p>
          ),
        )}
      </div>
      {/*
        The page's box holds two siblings: the `listbox` pane and the chrome painted over it. They
        are siblings rather than parent/child because the chrome carries real `button`s — the eight
        resize handles and the rotate handle (#40, A8) — and a `listbox` may own only `option`s; a
        focusable button inside it is invalid (axe `aria-required-children`, #729). The keyboard and
        capture handlers live on the box so both subtrees reach them exactly as before.
      */}
      <div
        data-page-index={index}
        onKeyDown={onCanvasKeyDown}
        onPointerDownCapture={onPointerDownCapture}
        style={{
          position: "absolute",
          left: leftPt,
          top: topPt,
          width: widthPt,
          height: heightPt,
        }}
      >
        <div
          data-testid="page"
          data-page-id={page.id}
          data-active={active ? "true" : "false"}
          ref={pageRef}
          // Keyboard entry (#40, A8): the pane is a tab stop so Enter/F2 can open the selected text
          // frame, and it regains focus after a commit so Tab does not restart at the skip link.
          tabIndex={0}
          // The object list: one `option` per painted object (named and selection-marked by
          // `PageCanvas`), with `aria-activedescendant` following the selection. A listbox is
          // multi-select because Shift+click and the Layers list both keep more than one object.
          role={objectListSemantics ? "listbox" : "group"}
          aria-label={label}
          aria-multiselectable={objectListSemantics ? true : undefined}
          aria-activedescendant={
            objectListSemantics && active && selectedOnPage !== undefined
              ? canvasObjectElementId(selectedOnPage)
              : undefined
          }
          aria-describedby={`${objectListSemantics ? `${canvasHintId} ` : ""}${pageTextId}${
            canvasText !== null ? ` ${canvasTextId}` : ""
          }${canvasObject !== null ? ` ${canvasObjectId}` : ""}`}
          style={{
            position: "absolute",
            inset: 0,
            background: "#ffffff",
            boxShadow: "0 2px 16px rgba(0,0,0,0.45)",
          }}
        >
          {layout !== null && registry !== null ? (
            // The page box is the trim box: `pixelWidth`/`pixelHeight` are the page's own points, so one
            // point of document is one CSS pixel here and the stack's transform owns the zoom. Bleed is
            // left out of the viewBox for the same reason — it would offset the trim inside the box.
            // `active` also opens the scratch area (#258): only the live page paints parked objects
            // outside the trim. Thumbnails and previews keep the default clip, and export reads the
            // document rather than this switch.
            <PageCanvas
              document={document}
              layout={layout}
              registry={registry}
              pageIndex={index}
              pixelWidth={widthPt}
              pixelHeight={heightPt}
              showBleed={false}
              overflowVisible={active && !previewMode}
              showGuides={!previewMode}
              className="block"
              aria-label={label}
              assets={assets}
              editingObjectId={editingFrameId}
              editingCell={editingCell}
              onTextDoubleClick={beginTextEdit}
              cropObjectId={cropObjectId}
              onCropOffsets={onCropOffsets}
              onCropScale={onCropScale}
              onCropDone={onCropDone}
              objectSelection={objectSelection}
            />
          ) : (
            <FallbackPage widthPt={widthPt} heightPt={heightPt} margins={margins} label={label} />
          )}
        </div>
        {/*
          Chrome painted over the pane, kept outside the `listbox` subtree: the selection handles
          are real tab stops and the editing overlay mounts a live field, and a listbox may own
          neither (axe `aria-required-children`, #729).
        */}
        {showGrid && !previewMode && <GridOverlay gridPt={gridPt} />}
        {/* Fold/panel labels (#224): template metadata over the pasteboard, never in the document.
          Preview Mode drops them with the rest of the editor chrome (#479) — they describe the
          panel, not the proof, so they are not mounted at all rather than left to the shell's
          stylesheet, which keeps the DOM honest about what the mode shows. */}
        {!previewMode && (
          <PanelLabelChrome
            placements={panelLabelPlacements(widthPt, page.guides, page.panelLabels)}
          />
        )}
        {/* Overflow `+` badge and text-flow chain arrows (issue #194) — editor chrome, never in a PDF.
          Every part of this overlay is chrome (badge, arrows, link targets), so Preview Mode
          unmounts it: a proof has no overflow affordance to click (#479). */}
        {layout !== null && !previewMode && (
          <TextFlowOverlay
            document={document}
            layout={layout}
            pageIndex={index}
            widthPt={widthPt}
            heightPt={heightPt}
            showChain={showFlow}
          />
        )}
        {/* Selection chrome lives in the page's own point space, above the painted objects, and is
          editor chrome: no handles, no smart guides while proofing (#479). */}
        {active && !previewMode && (
          <SelectionOverlay page={page} widthPt={widthPt} heightPt={heightPt} />
        )}
        {/* Smart guides sit above the selection frame so an alignment line is never hidden by it. */}
        {active && !previewMode && <SmartGuidesOverlay widthPt={widthPt} heightPt={heightPt} />}
        {/* The editing overlay owns the frame, the caret and the selection while a session is live. */}
        {active && cellEditing && registry !== null && (
          <TextEditingOverlay
            document={document}
            pageIndex={index}
            widthPt={widthPt}
            heightPt={heightPt}
            registry={registry}
          />
        )}
      </div>
    </>
  );
}

export const PageView = memo(PageViewImpl);
