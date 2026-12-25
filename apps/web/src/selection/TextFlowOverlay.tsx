/**
 * The canvas chrome for linked text frames (issue #194):
 *
 *   - a red `+` badge at the bottom-right of the **last** frame of a chain that still has text left
 *     over (`FrameLayout.hasOverflow`), clickable to start the existing link gesture;
 *   - a visible chain indicator: an arrow from each frame of a chain to the frame its story flows
 *     into next;
 *   - while a gesture is live, a highlight over every frame `LinkFrames` accepts as the target.
 *
 * Everything is editor UI only. The overlay lives in `apps/web`, is painted above the SVG page and
 * imports nothing from `@opub/pdf`, so it can never reach a PDF. It also never re-wraps or measures
 * text: the badge predicate is `overflowBadges()` in `textFlow.ts`, reading the page's own
 * `LayoutResult`.
 *
 * The one mutation is the target click, and it goes through `DocumentStore.linkFrames` — the same
 * `LinkFrames` command the Inspector's picker dispatches — so the link is one undo step and the
 * document stays the single source of truth.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";

import { frameLabel, linkCandidates } from "./frames.js";
import { useDocumentStore } from "../state/documentStore.js";
import {
  boxEdgePoint,
  cancelLinkGesture,
  flowConnectors,
  framePageIndex,
  OVERFLOW_BADGE_SIZE_PT,
  overflowBadges,
  pendingLinkFrom,
  startLinkGesture,
  subscribePendingLink,
} from "./textFlow.js";

/** Props for {@link TextFlowOverlay}; all coordinates are page points (72 pt/in). */
export interface TextFlowOverlayProps {
  readonly document: Document;
  readonly layout: LayoutResult;
  /** 0-based page this overlay is painted on. */
  readonly pageIndex: number;
  readonly widthPt: number;
  readonly heightPt: number;
  /**
   * Whether the `Flow` view toggle is on (issue #194). The chain arrows are optional chrome — the
   * issue asks for "an optional visual overlay" — so a document whose chains are already obvious
   * can hide them. The overflow `+` badge and the click-to-link gesture are *not* gated: they are
   * how the user fixes an overflow, not decoration.
   */
  readonly showChain: boolean;
}

const BADGE_COLOR = "#dc2626";
const FLOW_COLOR = "#38bdf8";

/** Geometry of a flow arrow: the two edge points plus the arrowhead triangle at the target. */
function arrowGeometry(connector: ReturnType<typeof flowConnectors>[number]) {
  const fromCentre = {
    x: connector.from.x + connector.from.width / 2,
    y: connector.from.y + connector.from.height / 2,
  };
  const toCentre = {
    x: connector.to.x + connector.to.width / 2,
    y: connector.to.y + connector.to.height / 2,
  };
  const start = boxEdgePoint(connector.from, toCentre);
  const end = boxEdgePoint(connector.to, fromCentre);
  const length = Math.hypot(end.x - start.x, end.y - start.y);
  const ux = length === 0 ? 1 : (end.x - start.x) / length;
  const uy = length === 0 ? 0 : (end.y - start.y) / length;
  const headLength = 6;
  const headHalfWidth = 3;
  const baseX = end.x - ux * headLength;
  const baseY = end.y - uy * headLength;
  const head = [
    `${end.x},${end.y}`,
    `${baseX - uy * headHalfWidth},${baseY + ux * headHalfWidth}`,
    `${baseX + uy * headHalfWidth},${baseY - ux * headHalfWidth}`,
  ].join(" ");
  return { start, end: { x: baseX, y: baseY }, head };
}

export function TextFlowOverlay({
  document,
  layout,
  pageIndex,
  widthPt,
  heightPt,
  showChain,
}: TextFlowOverlayProps) {
  const linkFrames = useDocumentStore((state) => state.linkFrames);
  const pending = useSyncExternalStore(subscribePendingLink, pendingLinkFrom, pendingLinkFrom);

  // Escape ends the gesture, like every other canvas gesture in `Pasteboard`.
  useEffect(() => {
    if (pending === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelLinkGesture();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pending]);

  const badges = overflowBadges(document, layout).filter((badge) => badge.pageIndex === pageIndex);
  const connectors = showChain
    ? flowConnectors(document).filter(
        (connector) => connector.fromPageIndex === pageIndex || connector.toPageIndex === pageIndex,
      )
    : [];
  const targets =
    pending === null
      ? []
      : linkCandidates(document, pending).filter(
          (frame) => framePageIndex(document, frame.id) === pageIndex,
        );

  /** The badge is not a selection press: keep it out of the pasteboard's drag gestures. */
  const stopPress = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  return (
    <div
      data-testid="text-flow-overlay"
      style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
    >
      {showChain && (
        <svg
          data-testid="text-flow-chain"
          aria-hidden="true"
          width={widthPt}
          height={heightPt}
          viewBox={`0 0 ${widthPt} ${heightPt}`}
          style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "visible" }}
        >
          {connectors.map((connector) => {
            // A cross-page link has no second box on this page: draw a stub instead of a line.
            if (connector.fromPageIndex !== pageIndex || connector.toPageIndex !== pageIndex) {
              const box = connector.fromPageIndex === pageIndex ? connector.from : connector.to;
              const label =
                connector.fromPageIndex === pageIndex
                  ? `→ p${connector.toPageIndex + 1}`
                  : `p${connector.fromPageIndex + 1} →`;
              return (
                <text
                  key={`${connector.fromFrameId}-${connector.toFrameId}`}
                  data-testid="text-flow-stub"
                  x={box.x + box.width - 2}
                  y={box.y + 2}
                  textAnchor="end"
                  fontSize={8}
                  fill={FLOW_COLOR}
                  fillOpacity={0.9}
                >
                  {label}
                </text>
              );
            }
            const { start, end, head } = arrowGeometry(connector);
            return (
              <g
                key={`${connector.fromFrameId}-${connector.toFrameId}`}
                data-testid="text-flow-connector"
                data-from-frame-id={connector.fromFrameId}
                data-to-frame-id={connector.toFrameId}
              >
                <line
                  x1={start.x}
                  y1={start.y}
                  x2={end.x}
                  y2={end.y}
                  stroke={FLOW_COLOR}
                  strokeOpacity={0.8}
                  strokeWidth={0.75}
                  strokeDasharray="4 3"
                />
                <polygon points={head} fill={FLOW_COLOR} fillOpacity={0.9} />
              </g>
            );
          })}
        </svg>
      )}

      {pending !== null && (
        <div
          data-testid="link-gesture-hint"
          style={{
            position: "absolute",
            left: 6,
            top: 6,
            padding: "2px 6px",
            borderRadius: 3,
            background: "rgba(15,23,42,0.85)",
            color: "#e2e8f0",
            fontSize: 10,
            pointerEvents: "none",
          }}
        >
          Click a text frame to flow into it · Esc cancels
        </div>
      )}

      {targets.map((frame) => (
        <button
          key={`target-${frame.id}`}
          type="button"
          data-testid="link-target"
          data-frame-id={frame.id}
          title={`Flow the text into ${frameLabel(document, frame.id)}`}
          aria-label={`Flow the text into ${frameLabel(document, frame.id)}`}
          style={{
            position: "absolute",
            left: frame.x,
            top: frame.y,
            width: frame.width,
            height: frame.height,
            border: `1px dashed ${FLOW_COLOR}`,
            background: "rgba(56,189,248,0.12)",
            pointerEvents: "auto",
            cursor: "pointer",
          }}
          onPointerDown={stopPress}
          onClick={() => {
            if (pending === null) return;
            linkFrames(pending, frame.id);
            cancelLinkGesture();
          }}
        />
      ))}

      {badges.map((badge) => {
        const running = pending === badge.frameId;
        return (
          <button
            key={`overflow-${badge.frameId}`}
            type="button"
            data-testid="overflow-badge"
            data-frame-id={badge.frameId}
            title="Text overflows this frame — click to link it to another text frame"
            aria-label={`Text overflows ${badge.frameId} — link it to another text frame`}
            style={{
              position: "absolute",
              left: badge.x,
              top: badge.y,
              width: OVERFLOW_BADGE_SIZE_PT,
              height: OVERFLOW_BADGE_SIZE_PT,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              border: "1px solid rgba(255,255,255,0.9)",
              borderRadius: 3,
              background: running ? "#f59e0b" : BADGE_COLOR,
              color: "#ffffff",
              fontSize: 9,
              fontWeight: 700,
              lineHeight: 1,
              pointerEvents: "auto",
              cursor: "pointer",
            }}
            onPointerDown={stopPress}
            onClick={() => startLinkGesture(badge.frameId)}
          >
            +
          </button>
        );
      })}
    </div>
  );
}
