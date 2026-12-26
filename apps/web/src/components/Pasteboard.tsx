import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { fromPt } from "@opub/core";
import type { CreatableKind, Guide, Page, PageObject, PageSetup } from "@opub/core";

import { useAssetUrls } from "../hooks/useAssetUrls.js";
import { useDocumentLayout } from "../hooks/useDocumentLayout.js";
import {
  nudgeDelta,
  rectFromPoints,
  type Box,
  type Point,
  type ResizeHandle,
} from "../selection/geometry.js";
import { clampPointToPage, handleDrawModeKey } from "../selection/drawPlacement.js";
import { resizeFeedback, rotateFeedback } from "../selection/gestureFeedback.js";
import {
  moveCommand,
  moveStart,
  nudgeCommand,
  objectUnderPoint,
  pagePointFromClient,
  resizeStart,
  rotateStart,
  type GeometryGesture,
} from "../selection/interactions.js";
import {
  objectBounds,
  objectParkedAtPoint,
  objectsInRect,
  selectedObjects,
} from "../selection/objects.js";
import { duplicateDragPlan, duplicateGhosts, duplicateOffset } from "../selection/duplicateDrag.js";
import { snapDuringDrag, type SnapCandidates } from "../selection/snapping.js";
import { isTextEntryTarget, spacePanAllowed } from "../editing/shortcuts.js";
import { guideKeyboardIntent, guideLabel } from "../selection/guideKeyboard.js";
import { useAssetStore } from "../io/assetStore.js";
import {
  findObjectById,
  pageHeightPt,
  pagePosition,
  pageSides,
  pageWidthPt,
  stackSizePt,
  useDocumentStore,
} from "../state/documentStore.js";
import { PageView } from "./PageView";
import { CanvasContextMenu, type CanvasContextMenuBounds } from "./CanvasContextMenu";
import { ImageQuickPill } from "./ImageQuickPill";
import { formatUnitValue } from "./ui/UnitNumberInput.js";

/**
 * The centre canvas: the page stack, the selection gestures, the guides and the view transform.
 *
 * Panning and zooming are pure view state: the page stack is laid out once in points and moved
 * with a single `translate(...) scale(...)`, so neither re-runs page layout.
 *
 * With `pageSetup.facingPages` the same stack lays pages out in spreads (page 1 alone on the right,
 * then 2–3, 4–5 …), positioned by `state/pageLayout.ts`; nothing here decides pairing.
 *
 * Selection gestures (#25) all start here because every one of them is a pointer drag:
 *
 *   - click an object selects it, Shift-click toggles it in the selection;
 *   - dragging empty page space draws a marquee (`data-testid="marquee"`);
 *   - dragging an object moves the whole selection (`MoveObjects`);
 *   - dragging an object with Alt held duplicates the selection instead (#272): the copy is
 *     previewed as a ghost and pointer-up commits one `AddObjects` at the drag offset, so the
 *     duplicate and its displacement are a single undo step;
 *   - dragging a `data-selection-handle` resizes (`SetObjectGeometry`, anchored opposite edge);
 *   - dragging `data-selection-rotate` rotates around the object's centre (`SetObjectGeometry`).
 *
 * Panning is a view gesture, not a selection one: the middle button and `Space`+left-drag both pan
 * (#217), and either one takes the press before any selection gesture sees it.
 *
 * Guides (#49) sit above the pages and can be dragged with the left button: dragging a guide moves
 * it live, releasing it outside its page deletes it, and a double-click removes it too. Rulers
 * create guides by dragging a draft (`guideDraft`) onto the page; the commit happens in `Ruler`.
 * Grid display is read from the store's view options.
 *
 * Moves and resizes also run through the smart guides (#26): each pointer-move snaps the gesture's
 * target box to the page centre, margins, sibling objects and ruler guides, so the *command* — and
 * therefore the document — lands exactly on the guide. Holding Alt suppresses snapping and keeps
 * the raw pointer delta. The lines are transient view state (`snapGuides`) drawn by the page overlay.
 *
 * Each pointer-move produces a *command* through the store; `@opub/core` coalesces the run into a
 * single undo entry, and no component writes to the document directly.
 */

const PAN_BUTTON = 1;

const GUIDE_COLOR = "#38bdf8";

type PanGesture = {
  mode: "pan";
  pointerId: number;
  startX: number;
  startY: number;
  panX: number;
  panY: number;
};

type MarqueeGesture = {
  mode: "marquee";
  pointerId: number;
  pageId: string;
  /** The page the marquee started on; pointer capture retargets events to the container. */
  pageElement: HTMLElement;
  start: Point;
  current: Point;
  startClient: { x: number; y: number };
  /** Selection to union with, for Shift-marquee. */
  baseSelection: string[];
  containerRect: DOMRect;
};

type ObjectGesture = {
  mode: "object";
  pointerId: number;
  pageElement: HTMLElement;
  gesture: GeometryGesture;
};

/** A guide being dragged with the pointer, in document points relative to the pointer's page. */
type GuideGesture = {
  mode: "guide";
  pointerId: number;
  guideId: string;
  axis: "x" | "y";
  pageIndex: number;
};

/**
 * Click-and-drag placement (#259). Armed by the Insert menu; pointer-up turns the two corners into
 * one `CreateObject`, so the document only ever sees a single undoable edit.
 */
type DrawGesture = {
  mode: "draw";
  pointerId: number;
  kind: CreatableKind;
  pageId: string;
  pageIndex: number;
  pageElement: HTMLElement;
  start: Point;
  current: Point;
};

type Gesture =
  PanGesture | MarqueeGesture | ObjectGesture | GuideGesture | DrawGesture | DuplicateGesture;

/**
 * Alt+drag duplicate (#272). Pressing an object with Alt held copies the selection instead of
 * moving it: the drag previews the copy as a ghost, and pointer-up commits one `AddObjects` at the
 * drag offset — a duplicate is one undo step, never a create followed by a move.
 */
type DuplicateGesture = {
  mode: "duplicate";
  pointerId: number;
  pageId: string;
  pageIndex: number;
  pageElement: HTMLElement;
  /** The top-level objects copied, captured at pointer-down so the drag cannot change them. */
  objects: PageObject[];
  start: Point;
  current: Point;
};

/** The live ghost boxes for a duplicate in flight, in page points. */
interface DuplicateGhost {
  pageIndex: number;
  boxes: Box[];
}

/** The live ghost box for a draw in flight, in page points. */
interface DrawGhost {
  pageIndex: number;
  box: Box;
}

/** Screen-space marquee rectangle, relative to the pasteboard container. */
interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The open right-click menu (#201): its client-space anchor and the canvas viewport it clamps to. */
interface ContextMenuState {
  x: number;
  y: number;
  bounds: CanvasContextMenuBounds;
}

function clientToPage(
  event: { clientX: number; clientY: number },
  pageElement: HTMLElement,
  widthPt: number,
  heightPt: number,
): Point {
  return pagePointFromClient(event, pageElement, widthPt, heightPt);
}

export function Pasteboard() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastGuideIdRef = useRef<string | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);

  const document = useDocumentStore((state) => state.document);
  const zoom = useDocumentStore((state) => state.zoom);
  const pan = useDocumentStore((state) => state.pan);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const showGrid = useDocumentStore((state) => state.showGrid);
  const gridPt = useDocumentStore((state) => state.gridPt);
  const showGuides = useDocumentStore((state) => state.showGuides);
  const guideDraft = useDocumentStore((state) => state.guideDraft);
  const setViewport = useDocumentStore((state) => state.setViewport);
  const cropObjectId = useDocumentStore((state) => state.cropObjectId);
  const setCropObject = useDocumentStore((state) => state.setCropObject);
  const drawTool = useDocumentStore((state) => state.drawTool);
  const [drawGhost, setDrawGhost] = useState<DrawGhost | null>(null);
  const [duplicateGhost, setDuplicateGhost] = useState<DuplicateGhost | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  // `Space` held down: the left button pans instead of selecting (#217).
  const [spaceHeld, setSpaceHeld] = useState(false);
  // An open text-edit session owns the keyboard, so the pan modifier stands down (see `spacePanAllowed`).
  const textEditOpen = useDocumentStore((state) => state.textEdit !== null);

  // Blob URLs for the asset side-car; without them an image frame has no `href` and paints nothing.
  // The declared `sha256` is the stable identity used to reuse a URL across undo/redo, which hand
  // back fresh byte arrays for the same asset (#206).
  const mimeById = useMemo(() => {
    const entries = Object.entries(document.assets).map(
      ([assetId, entry]) => [assetId, entry.mimeType] as const,
    );
    return Object.fromEntries(entries) as Readonly<Record<string, string>>;
  }, [document.assets]);
  const sha256ById = useMemo(() => {
    const entries = Object.entries(document.assets).map(
      ([assetId, entry]) => [assetId, entry.sha256] as const,
    );
    return Object.fromEntries(entries) as Readonly<Record<string, string>>;
  }, [document.assets]);
  const assets = useAssetUrls(mimeById, sha256ById);

  /**
   * On-canvas crop (#50). Crop mode is view state; the edits it produces are ordinary commands, so
   * every drag step is one undoable `SetImageCrop` and a wheel notch one `SetImageFit`.
   */
  const onCropOffsets = useCallback(
    (objectId: string, offsets: { cropOffsetX: number; cropOffsetY: number }) => {
      const state = useDocumentStore.getState();
      const pageId = state.document.pages[state.activePageIndex]?.id;
      if (pageId === undefined) return;
      state.executeCommand({
        type: "SetImageCrop",
        pageId,
        objectId,
        cropOffsetX: offsets.cropOffsetX,
        cropOffsetY: offsets.cropOffsetY,
      });
    },
    [],
  );

  const onCropScale = useCallback((objectId: string, scale: number) => {
    const state = useDocumentStore.getState();
    const page = state.document.pages[state.activePageIndex];
    if (page === undefined) return;
    const object = findObjectById(page.objects, objectId);
    if (object === undefined || object.type !== "image") return;
    state.executeCommand({
      type: "SetImageFit",
      pageId: page.id,
      objectId,
      fit: object.fit,
      scale,
    });
  }, []);

  const onCropDone = useCallback(() => setCropObject(null), [setCropObject]);

  // Laid out once per document (see `useDocumentLayout`); `null` until the bundled fonts load.
  // Panning and zooming never change either input, so the page stack is never re-laid out here.
  const documentLayout = useDocumentLayout();

  const widthPt = pageWidthPt(document);
  const heightPt = pageHeightPt(document);
  // The unit guide handles announce their position in: the document's own display unit.
  const displayUnit = document.displayUnit;
  const stack = stackSizePt(document);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => {
      setViewport({ width: element.clientWidth, height: element.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [setViewport]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const store = useDocumentStore.getState();
      if (event.ctrlKey || event.metaKey) {
        // Pinch and ctrl+wheel zoom; the anchor keeps the point under the cursor fixed.
        store.setZoom(store.zoom * Math.exp(-event.deltaY * 0.002), anchor);
      } else {
        store.panBy({ x: -event.deltaX, y: -event.deltaY });
      }
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  // Arrow keys nudge the selection (1 pt, 10 pt with Shift); Escape clears it. Listening on the
  // window keeps the canvas usable without first having to focus it by hand.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Text entry wins here too: the arrow keys belong to the focused field, not the canvas.
      if (isTextEntryTarget(event.target)) return;
      const store = useDocumentStore.getState();
      if (event.key === "Escape") {
        // The Format painter leaves first: it is armed over an existing selection, so falling
        // through to `clearSelection` would both disarm it and drop the user's selection.
        if (store.formatPainter !== null) {
          store.cancelFormatPainter();
          event.preventDefault();
          return;
        }
        // Draw mode owns Escape: cancel the armed tool (and any drag in flight) without creating.
        // This runs before the guide guard below on purpose: the insert menu's own Escape handler
        // can have called `preventDefault` already, and swallowing the press there would leave the
        // draw tool armed (it did, and `tests/e2e/draw-mode.spec.ts` caught it).
        if (handleDrawModeKey(event.key, store)) {
          if (gestureRef.current?.mode === "draw") gestureRef.current = null;
          setDrawGhost(null);
          event.preventDefault();
          return;
        }
        // Preview Mode (#479) owns Escape while it is on: `EditingLayer`'s window listener leaves
        // the mode, and the selection that the mode must give back survives this press untouched.
        if (store.previewMode) return;
        // …and when that listener has already run, the mode is off by the time this one sees the
        // press, so the flag above no longer proves anything. `EditingLayer` marks every action it
        // runs with `preventDefault`; a consumed Escape is therefore not this listener's to act on,
        // or leaving Preview Mode would also clear the selection it just restored (the regression
        // `tests/e2e/preview-mode.spec.ts` caught).
        if (event.defaultPrevented) return;
        if (store.selectedObjectIds.length > 0) store.clearSelection();
        return;
      }
      // A focused guide consumes its own arrow keys / Delete (#40 A9). The document-level listener
      // runs after the handle's React handler has already marked the press handled, so this guard
      // is what keeps one arrow from moving the guide *and* nudging the selected object.
      if (event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest("[data-guide-id]") !== null)
        return;
      if (store.selectedObjectIds.length === 0) return;
      const delta = nudgeDelta(event.key, event.shiftKey);
      if (delta === null) return;
      const page = store.document.pages[store.activePageIndex];
      if (page === undefined) return;
      event.preventDefault();
      const command = nudgeCommand(page, store.selectedObjectIds, delta);
      if (command !== null) store.executeCommand(command);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  /**
   * `Space` is a pan modifier (#217): holding it turns a left-drag into a pasteboard pan, which is
   * the gesture the spec asks for on laptops where a middle-button drag is not available.
   *
   * Tracked at the window so it works wherever focus sits, and ignored while a text field or an
   * open text-edit session owns the keyboard (`spacePanAllowed`) — there the space bar is a typed
   * character, not a modifier. `blur` clears it so a `Space` held while switching windows cannot
   * leave the canvas panning, and so does a text-edit session opening mid-hold.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== " ") return;
      if (!spacePanAllowed(event.target, useDocumentStore.getState().textEdit !== null)) return;
      setSpaceHeld(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " ") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    if (textEditOpen) setSpaceHeld(false);
  }, [textEditOpen]);

  /** Pointer position in document points (the page stack's coordinate space). */
  const documentPoint = useCallback((clientX: number, clientY: number) => {
    const element = containerRef.current;
    if (element === null) return { x: 0, y: 0 };
    const rect = element.getBoundingClientRect();
    const { pan: currentPan, zoom: currentZoom } = useDocumentStore.getState();
    return {
      x: (clientX - rect.left - currentPan.x) / currentZoom,
      y: (clientY - rect.top - currentPan.y) / currentZoom,
    };
  }, []);

  /** A guide's position along its axis for a pointer at (clientX, clientY), in points. */
  const guidePositionFor = useCallback(
    (axis: "x" | "y", pageIndex: number, clientX: number, clientY: number): number => {
      const point = documentPoint(clientX, clientY);
      const position = pagePosition(document, pageIndex);
      return axis === "x" ? point.x - position.leftPt : point.y - position.topPt;
    },
    [document, documentPoint],
  );

  /**
   * Selects `object` and, unless it is locked, starts the move gesture for the selection (#258 uses
   * this for objects parked off-page as well as ordinary on-page presses).
   */
  const startObjectPress = useCallback(
    (
      event: ReactPointerEvent<HTMLDivElement>,
      pageElement: HTMLElement,
      page: Page,
      point: Point,
      object: PageObject,
    ): void => {
      const store = useDocumentStore.getState();
      const ids = store.selectedObjectIds;
      if (event.shiftKey) {
        store.toggleSelection(object.id);
      } else if (!ids.includes(object.id)) {
        store.setSelection([object.id]);
      }
      const nextIds = useDocumentStore.getState().selectedObjectIds;
      if (nextIds.includes(object.id)) {
        if (event.altKey) {
          // Alt+drag duplicates (#272): the copies are committed on release as one `AddObjects`,
          // and the ghost below previews them at the offset the commit will use.
          const copies = selectedObjects(page, nextIds);
          const pageIndex = store.document.pages.findIndex((candidate) => candidate.id === page.id);
          if (copies.length === 0 || pageIndex < 0) return;
          store.setSnapGuides([]);
          gestureRef.current = {
            mode: "duplicate",
            pointerId: event.pointerId,
            pageId: page.id,
            pageIndex,
            pageElement,
            objects: copies,
            start: point,
            current: point,
          };
          setDuplicateGhost({
            pageIndex,
            boxes: duplicateGhosts(copies, duplicateOffset(point, point)),
          });
          event.currentTarget.setPointerCapture(event.pointerId);
          event.preventDefault();
          return;
        }
        const move = moveStart(page, nextIds, point);
        if (move !== null) {
          store.setSnapGuides([]);
          gestureRef.current = {
            mode: "object",
            pointerId: event.pointerId,
            pageElement,
            gesture: move,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }
      }
    },
    [],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const target = event.target as Element;
      const store = useDocumentStore.getState();

      // The context menu (#201) renders inside this container, so a press on one of its items
      // bubbles here before the item's own onClick runs. Left unhandled it reads as a press on the
      // canvas — starting a marquee or dropping the selection — and Duplicate then finds an empty
      // selection and does nothing. It wins over the space-pan gesture too: a menu click is a menu
      // click, never a view drag.
      if (target.closest("[data-testid='canvas-context-menu']") !== null) return;
      // The image pill (#273) is chrome over the pasteboard, not the page: a press on it must not
      // fall through to the scratch-area hit-test and start moving the frame it describes.
      if (target.closest("[data-testid='image-quick-pill']") !== null) return;

      // A previous gesture's readout never outlives its gesture: the fresh press starts with none,
      // and the first pointer move of a resize/rotate draws the new one (#272).
      store.setTransformHud(null);

      // Format painter (#484) owns the next left press: the armed capture is painted onto whatever
      // object sits under it through the store's ONE command (`SetObjectStyle` or a single
      // `UpdateText`), so applying it is one undo step. The press never starts a move or a marquee;
      // an empty press, a locked target or an incompatible one simply leaves Select mode.
      if (store.formatPainter !== null && event.button === 0) {
        const painterPageElement = target.closest<HTMLElement>("[data-page-index]");
        const painterPageIndex =
          painterPageElement === null ? Number.NaN : Number(painterPageElement.dataset.pageIndex);
        const painterPage = store.document.pages[painterPageIndex];
        if (painterPageElement === null || painterPage === undefined) {
          store.cancelFormatPainter();
          event.preventDefault();
          return;
        }
        const painterPoint = clientToPage(event, painterPageElement, widthPt, heightPt);
        const painted = objectUnderPoint(painterPage, painterPoint);
        event.preventDefault();
        if (painted === null) {
          // Nothing to paint: the painter returns to Select mode rather than staying armed over a
          // click that could never have applied it.
          store.cancelFormatPainter();
          return;
        }
        if (painterPageIndex !== store.activePageIndex) store.setActivePage(painterPageIndex);
        store.applyFormatPainter(painted.id);
        return;
      }

      // Space+left-drag pans (#217), before draw mode, guides, handles, objects and the marquee: it
      // is a view gesture, so it must not start a marquee or move whatever sits under the pointer.
      // The press asks the same `spacePanAllowed` question the key did: a text-edit session that
      // opened while the key was held owns this press.
      if (
        event.button === 0 &&
        spaceHeld &&
        spacePanAllowed(event.target, store.textEdit !== null)
      ) {
        const { pan: current } = useDocumentStore.getState();
        store.setSnapGuides([]);
        lastGuideIdRef.current = null;
        gestureRef.current = {
          mode: "pan",
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          panX: current.x,
          panY: current.y,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
        return;
      }

      // Draw mode (#259) owns the left button before guides, handles, objects and the marquee:
      // pressing a page starts the ghost box, and pointer-up commits one CreateObject.
      if (store.drawTool !== null && event.button === 0) {
        const pageElement = target.closest<HTMLElement>("[data-page-index]");
        if (pageElement !== null) {
          const pageIndex = Number(pageElement.dataset.pageIndex);
          const page = store.document.pages[pageIndex];
          if (page === undefined) return;
          if (pageIndex !== store.activePageIndex) store.setActivePage(pageIndex);
          const point = clampPointToPage(
            clientToPage(event, pageElement, widthPt, heightPt),
            widthPt,
            heightPt,
          );
          gestureRef.current = {
            mode: "draw",
            pointerId: event.pointerId,
            kind: store.drawTool,
            pageId: page.id,
            pageIndex,
            pageElement,
            start: point,
            current: point,
          };
          setDrawGhost({ pageIndex, box: rectFromPoints(point, point) });
          event.currentTarget.setPointerCapture(event.pointerId);
          event.preventDefault();
          return;
        }
      }

      // Guides sit above the pages, so a left press on one starts a guide drag before anything else.
      const guideElement = target.closest<HTMLElement>("[data-guide-id]");
      if (event.button === 0 && guideElement?.dataset.guideId !== undefined) {
        const guideId = guideElement.dataset.guideId;
        // Remember what the press landed on: the drag below takes pointer capture, so the click
        // and dblclick that follow are retargeted to the pasteboard and lose the guide element.
        lastGuideIdRef.current = guideId;
        const axis = guideElement.dataset.guideAxis === "y" ? "y" : "x";
        gestureRef.current = {
          mode: "guide",
          pointerId: event.pointerId,
          guideId,
          axis,
          pageIndex: store.activePageIndex,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
        return;
      }

      if (event.button !== 0 && event.button !== PAN_BUTTON) return;

      // A new gesture starts with no guides: the previous drag's lines must not linger. Forget the
      // remembered guide too — otherwise a double-click anywhere later would delete it.
      store.setSnapGuides([]);
      if (event.button === 0) lastGuideIdRef.current = null;

      // Middle button pans; left-drag on empty page space belongs to the marquee (#25).
      if (event.button === PAN_BUTTON) {
        const { pan: current } = useDocumentStore.getState();
        gestureRef.current = {
          mode: "pan",
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          panX: current.x,
          panY: current.y,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }

      const pageElement = target.closest<HTMLElement>("[data-page-index]");

      if (pageElement === null) {
        // The scratch area (#258): an object parked beyond its page is still addressable at a point
        // outside `0..widthPt` / `0..heightPt`. Hit-test the active page in page points, through the
        // active page element — the one page->pasteboard conversion the UI boundary is allowed to
        // own — before treating the press as empty pasteboard and dropping the selection.
        const activePage = store.document.pages[store.activePageIndex];
        const activePageElement = containerRef.current?.querySelector<HTMLElement>(
          `[data-page-index="${store.activePageIndex}"]`,
        );
        if (
          activePage !== undefined &&
          activePageElement !== null &&
          activePageElement !== undefined
        ) {
          const point = clientToPage(event, activePageElement, widthPt, heightPt);
          const parked = objectParkedAtPoint(activePage, point, { widthPt, heightPt });
          if (parked !== null) {
            startObjectPress(event, activePageElement, activePage, point, parked);
            return;
          }
        }
        // Clicking the pasteboard itself drops the selection.
        store.clearSelection();
        return;
      }

      const pageIndex = Number(pageElement.dataset.pageIndex);
      if (Number.isInteger(pageIndex) && pageIndex !== store.activePageIndex) {
        store.setActivePage(pageIndex);
      }
      const page = store.document.pages[Number.isInteger(pageIndex) ? pageIndex : 0];
      if (page === undefined) return;

      const point = clientToPage(event, pageElement, widthPt, heightPt);
      const ids = useDocumentStore.getState().selectedObjectIds;

      const handleElement = target.closest<HTMLElement>("[data-selection-handle]");
      if (handleElement !== null) {
        const handle = handleElement.dataset.selectionHandle as ResizeHandle | undefined;
        if (handle !== undefined) {
          const gesture = resizeStart(page, ids, handle, point);
          if (gesture !== null) {
            gestureRef.current = {
              mode: "object",
              pointerId: event.pointerId,
              pageElement,
              gesture,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }
        }
        event.preventDefault();
        return;
      }

      if (target.closest("[data-selection-rotate]") !== null) {
        const gesture = rotateStart(page, ids, point);
        if (gesture !== null) {
          gestureRef.current = { mode: "object", pointerId: event.pointerId, pageElement, gesture };
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        event.preventDefault();
        return;
      }

      const object = objectUnderPoint(page, point);
      if (object !== null) {
        startObjectPress(event, pageElement, page, point, object);
        return;
      }

      // Empty page space: marquee-select (Shift adds to the current selection).
      if (!event.shiftKey) store.clearSelection();
      gestureRef.current = {
        mode: "marquee",
        pointerId: event.pointerId,
        pageId: page.id,
        pageElement,
        start: point,
        current: point,
        startClient: { x: event.clientX, y: event.clientY },
        baseSelection: event.shiftKey ? ids : [],
        containerRect: event.currentTarget.getBoundingClientRect(),
      };
      setMarquee(null);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [heightPt, spaceHeld, widthPt],
  );

  /**
   * Right-click on the canvas (#201). The hit-test is the same `objectUnderPoint` walk the left
   * button uses, so a grouped child is addressed through its group and later (topmost) objects win.
   * An object that is not part of the selection is selected first — the menu then describes the
   * object the user just pointed at, not a stale selection elsewhere. With nothing under the
   * pointer the current selection stays, so Paste and clipboard actions remain reachable on empty
   * page space.
   */
  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      const target = event.target as Element;
      const pageElement = target.closest<HTMLElement>("[data-page-index]");
      const rect = containerRef.current?.getBoundingClientRect();
      const bounds: CanvasContextMenuBounds =
        rect === null || rect === undefined
          ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
          : { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      if (pageElement === null) {
        // Right-clicking the pasteboard's scratch area outside a page still opens the menu — Paste
        // acts on the active page — but no object can be picked there, so the selection stands.
        setContextMenu({ x: event.clientX, y: event.clientY, bounds });
        return;
      }
      const pageIndex = Number(pageElement.dataset.pageIndex);
      const store = useDocumentStore.getState();
      if (pageIndex !== store.activePageIndex) store.setActivePage(pageIndex);
      const state = useDocumentStore.getState();
      const page = state.document.pages[pageIndex];
      if (page === undefined) return;
      const point = clientToPage(event, pageElement, widthPt, heightPt);
      const object = objectUnderPoint(page, point);
      if (object !== null && !state.selectedObjectIds.includes(object.id)) {
        state.setSelection([object.id]);
      }
      setContextMenu({ x: event.clientX, y: event.clientY, bounds });
    },
    [heightPt, widthPt],
  );

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (gesture === null || gesture.pointerId !== event.pointerId) return;
      const store = useDocumentStore.getState();

      if (gesture.mode === "draw") {
        const point = clampPointToPage(
          clientToPage(event, gesture.pageElement, widthPt, heightPt),
          widthPt,
          heightPt,
        );
        gesture.current = point;
        setDrawGhost({ pageIndex: gesture.pageIndex, box: rectFromPoints(gesture.start, point) });
        return;
      }

      if (gesture.mode === "guide") {
        store.setGuidePosition(
          gesture.guideId,
          guidePositionFor(gesture.axis, gesture.pageIndex, event.clientX, event.clientY),
        );
        return;
      }

      if (gesture.mode === "pan") {
        store.setPan({
          x: gesture.panX + (event.clientX - gesture.startX),
          y: gesture.panY + (event.clientY - gesture.startY),
        });
        return;
      }

      if (gesture.mode === "marquee") {
        const page = store.document.pages.find((candidate) => candidate.id === gesture.pageId);
        if (page === undefined) return;
        gesture.current = clientToPage(event, gesture.pageElement, widthPt, heightPt);
        // The marquee is drawn in screen space: constant 1 px border at any zoom.
        const x0 = gesture.startClient.x - gesture.containerRect.left;
        const y0 = gesture.startClient.y - gesture.containerRect.top;
        const x1 = event.clientX - gesture.containerRect.left;
        const y1 = event.clientY - gesture.containerRect.top;
        setMarquee({
          left: Math.min(x0, x1),
          top: Math.min(y0, y1),
          width: Math.abs(x1 - x0),
          height: Math.abs(y1 - y0),
        });
        return;
      }

      if (gesture.mode === "duplicate") {
        gesture.current = clientToPage(event, gesture.pageElement, widthPt, heightPt);
        setDuplicateGhost({
          pageIndex: gesture.pageIndex,
          boxes: duplicateGhosts(gesture.objects, duplicateOffset(gesture.start, gesture.current)),
        });
        return;
      }

      const point = clientToPage(event, gesture.pageElement, widthPt, heightPt);
      const inner = gesture.gesture;
      const page = store.document.pages.find((candidate) => candidate.id === inner.pageId);
      if (page === undefined) return;
      const pageIndex = store.document.pages.indexOf(page);
      const exclude = new Set(
        inner.kind === "rotate" ? [inner.objectId] : inner.items.map((item) => item.id),
      );

      if (inner.kind === "move") {
        const rawDelta = { x: point.x - inner.start.x, y: point.y - inner.start.y };
        const rawBox = {
          x: inner.frame.x + rawDelta.x,
          y: inner.frame.y + rawDelta.y,
          width: inner.frame.width,
          height: inner.frame.height,
        };
        const snap = snapDuringDrag(
          rawBox,
          snapCandidates(page, pageIndex, store.document.pageSetup, exclude, {
            snapToGuides: store.snapToGuides,
            snapToGrid: store.snapToGrid,
            gridPt: store.gridPt,
          }),
          // Ctrl/Cmd cancels snapping for one gesture (#272 moved this off Alt, which now
          // duplicates): the industry convention, and the shortcut sheet says so.
          event.ctrlKey || event.metaKey,
        );
        store.setSnapGuides(snap.guides);
        // The snapped offset is part of the delta, so MoveObjects commits the aligned position.
        const command = moveCommand(inner, {
          x: rawDelta.x + snap.delta.x,
          y: rawDelta.y + snap.delta.y,
        });
        if (command !== null) store.executeCommand(command);
        return;
      }

      if (inner.kind === "resize") {
        // A rotated single object resizes along its own axes; a page-space pointer nudge would tilt
        // it, so snapping is off for that case (multi-selection frames are axis-aligned).
        const canSnap = !(inner.items.length === 1 && inner.rotationDeg !== 0);
        // The command and the live `W × H` pill (#272) come out of one call, so the number on screen
        // is the geometry being committed — snapped frame included.
        const feedback = resizeFeedback(inner, point, {
          unit: store.document.displayUnit,
          aspectLock: event.shiftKey,
          altKey: event.altKey,
          minSize: inner.items.length === 1 ? (inner.items[0]?.minSize ?? 0) : 0,
          candidates: canSnap
            ? snapCandidates(page, pageIndex, store.document.pageSetup, exclude, {
                snapToGuides: store.snapToGuides,
                snapToGrid: store.snapToGrid,
                gridPt: store.gridPt,
              })
            : null,
        });
        if (feedback === null) return;
        store.setSnapGuides(feedback.guides);
        store.setTransformHud(feedback.hud);
        if (feedback.command !== null) store.executeCommand(feedback.command);
        return;
      }

      store.setSnapGuides([]);
      // Same contract for the rotate handle: the angle pill reads the degrees the command sets.
      const rotate = rotateFeedback(inner, point, { snap: event.shiftKey });
      store.setTransformHud(rotate.hud);
      if (rotate.command !== null) store.executeCommand(rotate.command);
    },
    [guidePositionFor, heightPt, widthPt],
  );

  const endGesture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (gesture === null || gesture.pointerId !== event.pointerId) return;
      gestureRef.current = null;
      setMarquee(null);
      setDrawGhost(null);
      setDuplicateGhost(null);
      // The guides and the readout describe a drag in flight; the committed document now speaks
      // for itself, so the pill disappears on release (#272).
      useDocumentStore.getState().setSnapGuides([]);
      useDocumentStore.getState().setTransformHud(null);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }

      if (gesture.mode === "draw") {
        // One draw per armed tool: the store commits the `CreateObject` at the dragged bounds,
        // selects it and returns to Select mode (#259). A drag too thin to be a box is cancelled
        // there instead — no command, no history entry, tool still armed — and the ghost is
        // already gone, so the canvas shows exactly what the document holds.
        useDocumentStore.getState().commitDraw({
          kind: gesture.kind,
          pageId: gesture.pageId,
          start: gesture.start,
          end: gesture.current,
          pageWidthPt: widthPt,
          pageHeightPt: heightPt,
        });
        return;
      }

      if (gesture.mode === "duplicate") {
        // The whole duplicate is one command: the copies arrive already translated by the drag, so
        // a duplicate+move pair is a single undo step and one undo restores the pre-drag document.
        const store = useDocumentStore.getState();
        const page = store.document.pages.find((candidate) => candidate.id === gesture.pageId);
        if (page === undefined) return;
        const plan = duplicateDragPlan(
          store.document,
          page.id,
          gesture.objects.map((object) => object.id),
          duplicateOffset(gesture.start, gesture.current),
          useAssetStore.getState().assets,
        );
        if (plan === null) return;
        store.executeCommand(plan.command);
        // The command declares fresh asset metadata; the bytes belong in the side-car, written
        // after the command succeeded so a refused duplicate never leaves orphan bytes behind.
        const assetStore = useAssetStore.getState();
        for (const [id, asset] of Object.entries(plan.assets)) assetStore.setAsset(id, asset.bytes);
        useDocumentStore.getState().setSelection([...plan.objectIds]);
        return;
      }

      if (gesture.mode === "guide") {
        const position = guidePositionFor(
          gesture.axis,
          gesture.pageIndex,
          event.clientX,
          event.clientY,
        );
        const limit = gesture.axis === "x" ? widthPt : heightPt;
        // Dragging a guide off its page deletes it.
        if (position < 0 || position > limit) {
          useDocumentStore.getState().removeGuide(gesture.guideId);
        }
        return;
      }

      if (gesture.mode === "marquee") {
        const store = useDocumentStore.getState();
        const page = store.document.pages.find((candidate) => candidate.id === gesture.pageId);
        if (page === undefined) return;
        const rect = rectFromPoints(gesture.start, gesture.current);
        const hits = objectsInRect(page, rect);
        const next = new Set(gesture.baseSelection);
        for (const id of hits) next.add(id);
        store.setSelection([...next]);
      }
    },
    [guidePositionFor, heightPt, widthPt],
  );

  const onDoubleClick = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const guideId = target.closest<HTMLElement>("[data-guide-id]")?.dataset.guideId;
    if (guideId !== undefined) {
      useDocumentStore.getState().removeGuide(guideId);
      return;
    }

    // A guide drag sets pointer capture on the pasteboard, so the dblclick that follows arrives
    // with the pasteboard as its target and no [data-guide-id] in its path. Fall back to the guide
    // the preceding press actually hit (recorded in onPointerDown), which is also the line the user
    // just double-clicked.
    const remembered = lastGuideIdRef.current;
    if (remembered !== null) {
      useDocumentStore.getState().removeGuide(remembered);
      lastGuideIdRef.current = null;
    }
  }, []);

  /**
   * Keyboard control of one guide handle (#40, A9). The rule itself is `guideKeyboardIntent`: an
   * `Arrow` along the guide's own axis moves it 1 pt (`Shift` 10 pt) clamped to the page, and
   * `Delete`/`Backspace` removes it. The handle is the widget, so the press is consumed here —
   * `preventDefault` is also what the document-level nudge listener above keys off, so the same
   * arrow never moves the guide and the selected object.
   */
  const onGuideKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>, guide: Guide) => {
      const intent = guideKeyboardIntent(event, {
        axis: guide.axis,
        guideId: guide.id,
        positionPt: guide.positionPt,
        pageLengthPt: guide.axis === "x" ? widthPt : heightPt,
      });
      if (intent === null) return;
      event.preventDefault();
      const store = useDocumentStore.getState();
      if (intent.kind === "move") {
        // The handle survives a move (same key), so it keeps focus and the next arrow repeats.
        store.setGuidePosition(intent.guideId, intent.positionPt);
        return;
      }
      store.removeGuide(intent.guideId);
      // Removal unmounts the focused handle, so park focus on that axis's ruler — the control that
      // creates guides — instead of letting it fall back to the document body.
      globalThis.document
        .querySelector<HTMLElement>(`[data-testid="ruler-${guide.axis}"]`)
        ?.focus();
    },
    [heightPt, widthPt],
  );

  const pages = useMemo(
    () =>
      document.pages.map((page, index) => {
        const position = pagePosition(document, index);
        const sides = pageSides(document, index);
        return {
          page,
          index,
          topPt: position.topPt,
          leftPt: position.leftPt,
          margins: {
            top: document.pageSetup.margins.top,
            bottom: document.pageSetup.margins.bottom,
            left: sides.left,
            right: sides.right,
          },
        };
      }),
    [document],
  );

  const activePage = document.pages[activePageIndex];
  const activePosition = pagePosition(document, Math.max(0, activePageIndex));

  return (
    // `overflow-clip`, not `overflow-hidden`: a hidden box is still a scroll container, and the
    // translated page stack overflows it (scrollHeight ≈ stack height + |pan.y|). Focusing the page
    // pane - a tab stop - then makes the browser scroll that box to reveal it, silently offsetting
    // the canvas under the transform-based pan/zoom. With `clip` there is no scroll container, so
    // the pan stays the only thing that moves the page and screen -> page mapping cannot drift.
    <div
      ref={containerRef}
      data-testid="pasteboard"
      data-draw-tool={drawTool ?? "select"}
      className={`relative h-full w-full touch-none overflow-clip bg-neutral-950 select-none ${
        drawTool !== null ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing"
      }`}
      style={
        {
          /* Print needs the sheet's physical size and `@media print` cannot read a React prop:
             the page box is drawn in points at 1 px = 1 pt, so these carry `612pt` / `792pt`
             (letter) as real points and each printed sheet is that size on paper. */
          "--opub-page-width": `${widthPt}pt`,
          "--opub-page-height": `${heightPt}pt`,
        } as CSSProperties
      }
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endGesture}
      onPointerCancel={endGesture}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      <div
        data-testid="page-stack"
        data-spreads={document.pageSetup.facingPages ? "true" : "false"}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: stack.widthPt,
          height: stack.heightPt,
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: "0 0",
          willChange: "transform",
        }}
      >
        {pages.map(({ page, index, topPt, leftPt, margins }) => (
          <PageView
            key={page.id}
            document={document}
            page={page}
            index={index}
            active={index === activePageIndex}
            topPt={topPt}
            leftPt={leftPt}
            widthPt={widthPt}
            heightPt={heightPt}
            margins={margins}
            label={index === activePageIndex ? "Page canvas" : `Page ${index + 1} canvas`}
            layout={documentLayout?.layout ?? null}
            registry={documentLayout?.registry ?? null}
            showGrid={showGrid}
            gridPt={gridPt}
            assets={assets}
            cropObjectId={cropObjectId}
            onCropOffsets={onCropOffsets}
            onCropScale={onCropScale}
            onCropDone={onCropDone}
          />
        ))}

        {drawGhost !== null && (
          <div
            data-testid="draw-ghost"
            data-page-index={drawGhost.pageIndex}
            data-x={drawGhost.box.x}
            data-y={drawGhost.box.y}
            data-width={drawGhost.box.width}
            data-height={drawGhost.box.height}
            style={{
              position: "absolute",
              left: pagePosition(document, drawGhost.pageIndex).leftPt + drawGhost.box.x,
              top: pagePosition(document, drawGhost.pageIndex).topPt + drawGhost.box.y,
              width: drawGhost.box.width,
              height: drawGhost.box.height,
              border: "1px solid #6366f1",
              background: "rgba(99, 102, 241, 0.12)",
              pointerEvents: "none",
            }}
          />
        )}

        {duplicateGhost !== null &&
          duplicateGhost.boxes.map((box, index) => (
            <div
              key={`duplicate-ghost:${String(index)}`}
              data-testid="duplicate-ghost"
              data-page-index={duplicateGhost.pageIndex}
              data-x={box.x}
              data-y={box.y}
              data-width={box.width}
              data-height={box.height}
              style={{
                position: "absolute",
                left: pagePosition(document, duplicateGhost.pageIndex).leftPt + box.x,
                top: pagePosition(document, duplicateGhost.pageIndex).topPt + box.y,
                width: box.width,
                height: box.height,
                border: "1px dashed #ec4899",
                background: "rgba(236, 72, 153, 0.12)",
                pointerEvents: "none",
              }}
            />
          ))}

        {showGuides &&
          activePage?.guides.map((guide) => {
            const left = activePosition.leftPt + (guide.axis === "x" ? guide.positionPt : 0);
            const top = activePosition.topPt + (guide.axis === "y" ? guide.positionPt : 0);
            // The page extent along the guide's own axis: the range the handle's value may take.
            const limitPt = guide.axis === "x" ? widthPt : heightPt;
            const inUnit = (pt: number) => Math.round(fromPt(pt, displayUnit) * 100) / 100;
            return (
              <div
                key={guide.id}
                data-testid="guide-line"
                data-guide-id={guide.id}
                data-guide-axis={guide.axis}
                data-position={guide.positionPt}
                title={`${guide.axis === "x" ? "Vertical" : "Horizontal"} guide — drag to move, double-click to delete`}
                // A guide is a focusable widget (#40, A9): `separator` carries its orientation and
                // its value, so assistive tech reads "Vertical guide at 100 pt, 100" rather than an
                // unnamed sliver, and the handle is in the tab order.
                tabIndex={0}
                role="separator"
                aria-orientation={guide.axis === "x" ? "vertical" : "horizontal"}
                aria-valuemin={0}
                aria-valuemax={inUnit(limitPt)}
                aria-valuenow={inUnit(guide.positionPt)}
                aria-valuetext={`${formatUnitValue(guide.positionPt, displayUnit)} ${displayUnit}`}
                aria-label={guideLabel(guide)}
                onKeyDown={(event) => onGuideKeyDown(event, guide)}
                className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
                style={{
                  position: "absolute",
                  left,
                  top: guide.axis === "x" ? top : top - 3,
                  width: guide.axis === "x" ? 5 : widthPt,
                  height: guide.axis === "x" ? heightPt : 7,
                  cursor: guide.axis === "x" ? "col-resize" : "row-resize",
                  background:
                    guide.axis === "x"
                      ? `linear-gradient(to right, transparent 2px, ${GUIDE_COLOR} 2px, ${GUIDE_COLOR} 3px, transparent 3px)`
                      : `linear-gradient(to bottom, transparent 2px, ${GUIDE_COLOR} 2px, ${GUIDE_COLOR} 3px, transparent 3px)`,
                }}
              />
            );
          })}

        {guideDraft !== null && activePage !== undefined && (
          <div
            data-testid="guide-draft"
            data-guide-axis={guideDraft.axis}
            data-position={guideDraft.positionPt}
            style={{
              position: "absolute",
              left: activePosition.leftPt + (guideDraft.axis === "x" ? guideDraft.positionPt : 0),
              top: activePosition.topPt + (guideDraft.axis === "y" ? guideDraft.positionPt : 0),
              width: guideDraft.axis === "x" ? 1 : widthPt,
              height: guideDraft.axis === "x" ? heightPt : 1,
              background: GUIDE_COLOR,
              opacity: 0.8,
              pointerEvents: "none",
            }}
          />
        )}
      </div>

      {/* The selected image frame's Replace/Crop pill (#273), in viewport space so its size does
          not change with zoom. It is chrome, so it sits above the page stack but outside the
          transformed element. */}
      {activePage !== undefined && (
        <ImageQuickPill document={document} page={activePage} pageIndex={activePageIndex} />
      )}

      {marquee !== null && (
        <div
          data-testid="marquee"
          style={{
            position: "absolute",
            left: marquee.left,
            top: marquee.top,
            width: marquee.width,
            height: marquee.height,
            border: "1px solid #6366f1",
            background: "rgba(99, 102, 241, 0.12)",
            pointerEvents: "none",
          }}
        />
      )}

      {contextMenu !== null && (
        <CanvasContextMenu
          anchor={{ x: contextMenu.x, y: contextMenu.y }}
          bounds={contextMenu.bounds}
          onClose={closeContextMenu}
        />
      )}
    </div>
  );
}

/**
 * What a drag on `page` may align to: the page setup (centre and margins), the page's saved ruler
 * guides (when `snapToGuides` is enabled), the layout grid (when `snapToGrid` is enabled), and
 * every *other* visible object (the ones being dragged must not snap to themselves).
 */
function snapCandidates(
  page: Page,
  pageIndex: number,
  pageSetup: PageSetup,
  exclude: ReadonlySet<string>,
  options: { snapToGuides: boolean; snapToGrid: boolean; gridPt: number },
): SnapCandidates {
  return {
    pageSetup,
    pageIndex,
    guides: options.snapToGuides ? page.guides : [],
    gridPt: options.snapToGrid ? options.gridPt : null,
    siblings: page.objects
      .filter((object) => object.visible && !exclude.has(object.id))
      .map(objectBounds),
  };
}
