import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { generateTicks } from "../lib/rulers";
import { guideCreatePosition } from "../selection/guideKeyboard.js";
import { pageLeftPt, pageTopPt, useDocumentStore, type Point } from "../state/documentStore.js";

/** Which edge of the active page the ruler measures from, and where that page sits. */
export interface RulerOriginInput {
  axis: "x" | "y";
  zoom: number;
  pan: Point;
  /** Left edge of the active page in document points; non-zero on a facing-page spread. */
  pageLeftPt: number;
  /** Top edge of the active page in document points. */
  pageTopPt: number;
}

/**
 * Screen offset, in CSS px, of the active page's top-left corner from the ruler's own origin.
 *
 * Pan is the offset of the *document* origin (page 1's top-left), so the page's own offset on the
 * pasteboard must be added on both axes. On a spread page 1 sits in the right-hand column, so
 * omitting `pageLeftPt` on the X axis would put value 0 over empty pasteboard and drop guides from
 * the ruler at the wrong X. This is the one place the origin is derived: the ticks, the page band
 * and the guide-drop position all read it.
 */
export function rulerOriginPx({
  axis,
  zoom,
  pan,
  pageLeftPt,
  pageTopPt,
}: RulerOriginInput): number {
  return axis === "x" ? pan.x + pageLeftPt * zoom : pan.y + pageTopPt * zoom;
}

/** Input for {@link rulerGuidePositionPt}: a pointer position already seen by `rulerOriginPx`. */
export interface RulerGuideInput {
  /** Screen offset of the active page's top-left corner from the ruler's origin, in CSS px. */
  originPx: number;
  /** Pointer position along the ruler, in CSS px from the ruler's own origin. */
  localPx: number;
  zoom: number;
  /** Active page's extent along this axis, in points. */
  pageLengthPt: number;
  snapToGrid: boolean;
  gridPt: number;
}

/**
 * Converts a pointer position on a ruler to a guide position in points from the active page's
 * top-left corner, clamped to the page so a guide can never be dropped on the pasteboard.
 *
 * Takes the origin from `rulerOriginPx` rather than re-deriving it, so the guide lands exactly
 * under the pointer at the ruler's own zero — on a spread that means on page 1's left edge, not
 * next to it (#180).
 */
export function rulerGuidePositionPt({
  originPx,
  localPx,
  zoom,
  pageLengthPt,
  snapToGrid,
  gridPt,
}: RulerGuideInput): number {
  const raw = (localPx - originPx) / zoom;
  const snapped = snapToGrid && gridPt > 0 ? Math.round(raw / gridPt) * gridPt : raw;
  return Math.min(pageLengthPt, Math.max(0, snapped));
}

/**
 * A ruler in the document's display unit.
 *
 * The ruler measures the *active page*: value 0 sits at that page's top-left corner, negative values
 * to the left of / above it. Tick positions come from `generateTicks`, which is the single place the
 * `1 in = 72 pt` conversion is applied to screen pixels, so the ruler and the page can never
 * disagree at any zoom.
 *
 * Dragging on a ruler pulls a new guide out of it: the draft is written to `guideDraft` on every
 * pointer move (so the pasteboard can draw it live) and committed with `addGuide` on release. The
 * pointer is captured, so the gesture keeps updating after it leaves the 24 px ruler strip.
 */
export function Ruler({ axis }: { axis: "x" | "y" }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ pointerId: number } | null>(null);
  const [lengthPx, setLengthPx] = useState(0);

  const unit = useDocumentStore((state) => state.document.displayUnit);
  const zoom = useDocumentStore((state) => state.zoom);
  const pan = useDocumentStore((state) => state.pan);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const activePageTopPt = useDocumentStore((state) =>
    pageTopPt(state.document, state.activePageIndex),
  );
  const activePageLeftPt = useDocumentStore((state) =>
    pageLeftPt(state.document, state.activePageIndex),
  );
  const pageWidthPt = useDocumentStore((state) => state.document.pageSetup.widthPt);
  const pageHeightPt = useDocumentStore((state) => state.document.pageSetup.heightPt);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      setLengthPx(axis === "x" ? element.clientWidth : element.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [axis]);

  const originPx = rulerOriginPx({
    axis,
    zoom,
    pan,
    pageLeftPt: activePageLeftPt,
    pageTopPt: activePageTopPt,
  });

  const ticks = useMemo(
    () => generateTicks({ unit, zoom, originPx, lengthPx }),
    [unit, zoom, originPx, lengthPx],
  );

  // Faint band showing the active page's extent along the ruler.
  const pageExtent = useMemo(() => {
    const length = (axis === "x" ? pageWidthPt : pageHeightPt) * zoom;
    return { start: originPx, length };
  }, [axis, originPx, zoom, pageWidthPt, pageHeightPt]);

  const pageLengthPt = axis === "x" ? pageWidthPt : pageHeightPt;

  /**
   * The guide a keyboard press just created (#40, A9). `addGuide` hands back the new id, and the
   * effect below focuses that guide's handle once React has painted it, so the press that creates a
   * guide also puts the arrow keys on it — a keyboard user never has to hunt for the handle in the
   * tab order. The handle itself is a focusable `separator` inside `Pasteboard`.
   */
  const [createdGuideId, setCreatedGuideId] = useState<string | null>(null);
  useEffect(() => {
    if (createdGuideId === null) return;
    const handle = globalThis.document.querySelector<HTMLElement>(
      `[data-guide-id="${createdGuideId}"]`,
    );
    handle?.focus();
  }, [createdGuideId]);

  /**
   * The ruler as a keyboard control. `Enter`/`Space` drops a guide at the page centre — the one
   * position the ruler can state without a pointer, named in its accessible label — and the new
   * handle takes focus. The pointer drag out of the ruler is unchanged and still lands under the
   * pointer, because a drag is the one gesture that already knows where it is going.
   */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // The ticks and labels are decorative children; only a press on the ruler itself counts.
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const guideId = useDocumentStore.getState().addGuide(axis, guideCreatePosition(pageLengthPt));
    if (guideId !== null) setCreatedGuideId(guideId);
  };

  /** Guide position for a pointer event, in points from the active page's top-left corner. */
  const guidePositionFor = (event: ReactPointerEvent<HTMLDivElement>): number => {
    const element = ref.current;
    if (element === null) return 0;
    const rect = element.getBoundingClientRect();
    const {
      document,
      activePageIndex: currentPage,
      zoom: currentZoom,
      pan: currentPan,
      snapToGrid,
      gridPt,
    } = useDocumentStore.getState();
    // Same origin derivation as the ticks and the page band: a guide dropped from the ruler lands
    // under the pointer on the active page, spread or not (#180).
    const originPx = rulerOriginPx({
      axis,
      zoom: currentZoom,
      pan: currentPan,
      pageLeftPt: pageLeftPt(document, currentPage),
      pageTopPt: pageTopPt(document, currentPage),
    });
    const localPx = axis === "x" ? event.clientX - rect.left : event.clientY - rect.top;
    return rulerGuidePositionPt({
      originPx,
      localPx,
      zoom: currentZoom,
      pageLengthPt,
      snapToGrid,
      gridPt,
    });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    dragRef.current = { pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    useDocumentStore.getState().setGuideDraft({ axis, positionPt: guidePositionFor(event) });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    useDocumentStore.getState().setGuideDraft({ axis, positionPt: guidePositionFor(event) });
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const positionPt = guidePositionFor(event);
    useDocumentStore.getState().setGuideDraft(null);
    useDocumentStore.getState().addGuide(axis, positionPt);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const cancelDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    useDocumentStore.getState().setGuideDraft(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  /**
   * The ruler is a tab stop with one stated action (#40, A9): `Enter` drops a guide at the page
   * centre, so guides are creatable without a pointer. The band, ticks and labels below are its
   * decoration — `aria-hidden` — because a screen reader stepping through every tick label hears
   * the ruler's arithmetic, not its purpose.
   */
  return (
    <div
      ref={ref}
      data-testid={axis === "x" ? "ruler-x" : "ruler-y"}
      data-axis={axis}
      data-unit={unit}
      data-zoom={zoom}
      data-active-page={activePageIndex}
      className="relative overflow-hidden bg-neutral-800 text-[10px] text-neutral-400 select-none"
      style={{
        ...(axis === "x" ? { height: 24 } : { width: 24 }),
        cursor: axis === "x" ? "col-resize" : "row-resize",
        touchAction: "none",
      }}
      tabIndex={0}
      role="group"
      aria-label={
        axis === "x"
          ? `Horizontal ruler. Press Enter to add a vertical guide at the page centre, ${guideCreatePosition(pageLengthPt)} pt.`
          : `Vertical ruler. Press Enter to add a horizontal guide at the page centre, ${guideCreatePosition(pageLengthPt)} pt.`
      }
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={cancelDrag}
    >
      <div aria-hidden="true" style={{ position: "absolute", inset: 0 }}>
        <div
          style={{
            position: "absolute",
            left: axis === "x" ? pageExtent.start : 0,
            top: axis === "x" ? 0 : pageExtent.start,
            width: axis === "x" ? pageExtent.length : 24,
            height: axis === "x" ? 24 : pageExtent.length,
            background: "rgba(99,102,241,0.10)",
          }}
        />
        {ticks.map((tick) =>
          axis === "x" ? (
            <div
              key={tick.value}
              data-testid="ruler-tick-x"
              data-value={tick.value}
              data-major={tick.major ? "true" : "false"}
              data-label={tick.label ?? ""}
              style={{
                position: "absolute",
                left: tick.offsetPx,
                top: 0,
                width: 1,
                height: tick.major ? 8 : 4,
                background: tick.major ? "#a3a3a3" : "#525252",
              }}
            />
          ) : (
            <div
              key={tick.value}
              data-testid="ruler-tick-y"
              data-value={tick.value}
              data-major={tick.major ? "true" : "false"}
              data-label={tick.label ?? ""}
              style={{
                position: "absolute",
                left: 0,
                top: tick.offsetPx,
                height: 1,
                width: tick.major ? 8 : 4,
                background: tick.major ? "#a3a3a3" : "#525252",
              }}
            />
          ),
        )}
        {ticks
          .filter((tick) => tick.label !== undefined)
          .map((tick) =>
            axis === "x" ? (
              <span
                key={`label-${tick.value}`}
                data-testid="ruler-label-x"
                data-value={tick.value}
                style={{ position: "absolute", left: tick.offsetPx + 3, top: 7 }}
              >
                {tick.label}
              </span>
            ) : (
              <span
                key={`label-${tick.value}`}
                data-testid="ruler-label-y"
                data-value={tick.value}
                style={{
                  position: "absolute",
                  top: tick.offsetPx + 3,
                  left: 7,
                  writingMode: "vertical-rl",
                }}
              >
                {tick.label}
              </span>
            ),
          )}
      </div>
    </div>
  );
}
