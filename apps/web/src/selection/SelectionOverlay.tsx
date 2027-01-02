import type { Page } from "@opub/core";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { objectLabel } from "../components/objectLabels.js";
import { useDocumentStore } from "../state/documentStore.js";
import {
  boxCentre,
  handlePoint,
  RESIZE_HANDLES,
  rotatedBounds,
  type ResizeHandle,
  unionBoxes,
} from "./geometry.js";
import {
  handleAccessibleName,
  handleKeyboardCommand,
  handleKeyboardOwnsKey,
  type HandleKeyboardTarget,
} from "./handleKeyboard.js";
import { hudPillLayout } from "./hud.js";
import { objectBounds, objectBox, selectedObjects, transformableObjects } from "./objects.js";
import { wrapExclusionBox } from "./wrapOutline.js";

/**
 * The selection frame drawn *inside* a page's point-space overlay (#25).
 *
 * The SVG shares the page's viewBox (one unit = one point), so the frame sits exactly over the
 * painted objects and inherits the pasteboard's zoom/pan transform for free. Only the chrome is
 * drawn here — the drag itself belongs to `Pasteboard`, which sees the pointer events these
 * handles bubble up. Handle size and stroke width are divided by `zoom` so the chrome stays a
 * constant size on screen at any zoom level.
 *
 * One frame is drawn for the whole selection: the object's own (rotated) box for a single
 * selection, the union bounds for a multi-selection. Rotation is only offered for a single
 * selection — rotating a group of objects around *their own* centres is a different gesture and is
 * deliberately not invented here.
 */
export interface SelectionOverlayProps {
  page: Page;
  widthPt: number;
  heightPt: number;
}

const HANDLE_CURSORS: Record<ResizeHandle, string> = {
  nw: "nwse-resize",
  n: "ns-resize",
  ne: "nesw-resize",
  e: "ew-resize",
  se: "nwse-resize",
  s: "ns-resize",
  sw: "nesw-resize",
  w: "ew-resize",
};

const ACCENT = "#6366f1";

export function SelectionOverlay({ page, widthPt, heightPt }: SelectionOverlayProps) {
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const zoom = useDocumentStore((state) => state.zoom);
  const transformHud = useDocumentStore((state) => state.transformHud);
  // Only for the handles' accessible names — the same label the Layers panel and the object list
  // read, so one object has one name across the editor (#40, A8 handles half).
  const stories = useDocumentStore((state) => state.document.stories);
  const assets = useDocumentStore((state) => state.document.assets);

  const objects = selectedObjects(page, selectedObjectIds);
  if (objects.length === 0) return null;

  // Locked objects stay selected but offer no handles and never contribute to the frame a resize
  // scales (#27): a mixed selection frames exactly the objects its gestures may transform.
  const transformable = transformableObjects(page, selectedObjectIds);
  const lockedOnly = transformable.length === 0;
  const frameObjects = lockedOnly ? objects : transformable;
  const single =
    !lockedOnly && objects.length === 1 && frameObjects.length === 1 ? frameObjects[0]! : null;
  const box = single ? objectBox(single) : unionBoxes(frameObjects.map(objectBounds));
  if (box === null) return null;

  const rotationDeg = single?.rotationDeg ?? 0;
  const centre = boxCentre(box);
  const handleSize = 8 / zoom;
  const strokeWidth = 1 / zoom;
  const rotateOffset = 24 / zoom;
  const transform =
    rotationDeg === 0 ? undefined : `rotate(${rotationDeg} ${centre.x} ${centre.y})`;

  // The name every handle of this frame says it transforms. Only a single unlocked selection gets
  // keyboard handles, so `single` is exactly the object they act on.
  const objectName = single === null ? "" : objectLabel(single, { stories, assets });

  /**
   * One key press on a focused handle (#40, A8 handles half). The rule — which command, how far —
   * is the pure `handleKeyboardCommand`; this only consumes the press and runs the one command, so
   * undo is one step. `Tab` is stopped but not prevented: focus walks on to the next handle instead
   * of the pane's own `Tab` run changing the selection behind it. An arrow the handle owns but that
   * changes nothing is still consumed, so the window-level nudge listener cannot move the object.
   */
  const onHandleKeyDown = (event: ReactKeyboardEvent<SVGElement>, target: HandleKeyboardTarget) => {
    if (event.key === "Tab") {
      event.stopPropagation();
      return;
    }
    if (!handleKeyboardOwnsKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (single === null) return;
    const command = handleKeyboardCommand(page, single.id, target, event);
    if (command !== null) useDocumentStore.getState().executeCommand(command);
  };

  return (
    <svg
      data-testid="selection-overlay"
      className="pointer-events-none absolute inset-0"
      width={widthPt}
      height={heightPt}
      viewBox={`0 0 ${widthPt} ${heightPt}`}
      style={{ overflow: "visible" }}
    >
      {/*
        The chrome is decorative, but the handles are not: a single unlocked selection's eight
        resize handles and its rotate handle are real tab stops with names (#40, A8 handles half).
        Each drawn element that is not a handle therefore carries `aria-hidden` itself rather than
        the SVG hiding the whole subtree.
      */}
      <g transform={transform}>
        {objects.length > 1 &&
          objects.map((object) => {
            const bounds = objectBounds(object);
            return (
              <rect
                key={object.id}
                aria-hidden="true"
                x={bounds.x}
                y={bounds.y}
                width={bounds.width}
                height={bounds.height}
                fill="none"
                stroke={ACCENT}
                strokeOpacity={0.4}
                strokeWidth={strokeWidth}
              />
            );
          })}

        <rect
          aria-hidden="true"
          data-testid="selection-box"
          data-object-id={single?.id}
          data-locked={lockedOnly ? "true" : "false"}
          x={box.x}
          y={box.y}
          width={box.width}
          height={box.height}
          fill="none"
          stroke={lockedOnly ? "#f59e0b" : ACCENT}
          strokeDasharray={lockedOnly ? `${4 / zoom} ${3 / zoom}` : undefined}
          strokeWidth={strokeWidth}
        />

        {!lockedOnly &&
          RESIZE_HANDLES.map((handle) => {
            // Local coordinates: the group's rotate() below places them in page space.
            const point = handlePoint(box, handle);
            // Keyboard handles exist only for a single unlocked object: the frame is that object's
            // own box, so "Resize <object> from the top-left corner" names exactly what it does.
            const keyboard = single !== null;
            return (
              <rect
                key={handle}
                data-testid={`selection-handle-${handle}`}
                data-selection-handle={handle}
                aria-hidden={keyboard ? undefined : "true"}
                role={keyboard ? "button" : undefined}
                tabIndex={keyboard ? 0 : undefined}
                aria-label={keyboard ? handleAccessibleName(handle, objectName) : undefined}
                onKeyDown={keyboard ? (event) => onHandleKeyDown(event, handle) : undefined}
                x={point.x - handleSize / 2}
                y={point.y - handleSize / 2}
                width={handleSize}
                height={handleSize}
                fill="#ffffff"
                stroke={ACCENT}
                strokeWidth={strokeWidth}
                style={{ pointerEvents: "all", cursor: HANDLE_CURSORS[handle] }}
              />
            );
          })}

        {single !== null && (
          <g>
            <line
              aria-hidden="true"
              x1={centre.x}
              y1={box.y}
              x2={centre.x}
              y2={box.y - rotateOffset}
              stroke={ACCENT}
              strokeWidth={strokeWidth}
            />
            <circle
              data-testid="selection-rotate"
              data-selection-rotate="true"
              role="button"
              tabIndex={0}
              aria-label={handleAccessibleName("rotate", objectName)}
              onKeyDown={(event) => onHandleKeyDown(event, "rotate")}
              cx={centre.x}
              cy={box.y - rotateOffset}
              r={Math.max(4, handleSize * 0.6)}
              fill="#ffffff"
              stroke={ACCENT}
              strokeWidth={strokeWidth}
              style={{ pointerEvents: "all", cursor: "grab" }}
            />
          </g>
        )}
      </g>

      {/*
        The area a wrapping object reserves (#188). `@opub/layout` owns the rule; this rectangle is
        the same exclusion rect drawn over the page (axis-aligned, so it sits outside the rotated
        group), faded so it reads as chrome beside the selection frame.
      */}
      {objects.map((object) => {
        const exclusion = wrapExclusionBox(object);
        if (exclusion === null) return null;
        return (
          <rect
            key={`wrap-exclusion:${object.id}`}
            aria-hidden="true"
            data-testid="wrap-exclusion-box"
            data-object-id={object.id}
            data-wrap-mode={object.wrap.mode}
            x={exclusion.x}
            y={exclusion.y}
            width={exclusion.width}
            height={exclusion.height}
            fill={ACCENT}
            fillOpacity={0.04}
            stroke={ACCENT}
            strokeOpacity={0.45}
            strokeDasharray={`${4 / zoom} ${3 / zoom}`}
            strokeWidth={strokeWidth}
          />
        );
      })}

      {/*
        The live `W × H` / angle readout (#272). Drawn outside the rotated group so the text stays
        upright while the frame turns, anchored on the bounding box's bottom-right corner. It exists
        only while the store says a resize/rotate is in flight, so pointer-up hides it.
      */}
      {transformHud !== null &&
        (() => {
          const anchorBox = rotatedBounds(box, rotationDeg);
          const layout = hudPillLayout(
            { x: anchorBox.x + anchorBox.width, y: anchorBox.y + anchorBox.height },
            transformHud.label,
            zoom,
          );
          return (
            <g
              aria-hidden="true"
              data-testid={transformHud.kind === "resize" ? "size-hud" : "angle-hud"}
              data-hud-kind={transformHud.kind}
              data-hud-label={transformHud.label}
              data-width-pt={transformHud.kind === "resize" ? transformHud.widthPt : undefined}
              data-height-pt={transformHud.kind === "resize" ? transformHud.heightPt : undefined}
              data-rotation-deg={
                transformHud.kind === "rotate" ? transformHud.rotationDeg : undefined
              }
            >
              <rect
                x={layout.x}
                y={layout.y}
                width={layout.width}
                height={layout.height}
                rx={layout.radius}
                fill={ACCENT}
                fillOpacity={0.95}
              />
              <text
                x={layout.textX}
                y={layout.textY}
                fill="#ffffff"
                fontSize={layout.fontSize}
                textAnchor="middle"
                dominantBaseline="central"
              >
                {transformHud.label}
              </text>
            </g>
          );
        })()}
    </svg>
  );
}
