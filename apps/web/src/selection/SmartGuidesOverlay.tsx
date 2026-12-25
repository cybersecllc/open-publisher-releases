import { useDocumentStore } from "../state/documentStore.js";
import { formatSnapGap } from "./hud.js";

/**
 * The smart-guide layer drawn *inside* a page's point-space overlay (#26).
 *
 * It shares the page's viewBox with the selection chrome (one unit = one point), so the lines sit
 * exactly on the geometry they describe and inherit the pasteboard's zoom/pan transform. Like the
 * selection overlay, the stroke width and text size are divided by `zoom` so the chrome keeps a
 * constant screen size.
 *
 * The lines themselves are computed by `snapping.ts` during the drag and handed over through the
 * store; this component only draws them. The distance badge reads the gap each guide closed, in the
 * document's display unit, so it is the same number the inspector would show for that offset.
 */
export interface SmartGuidesOverlayProps {
  widthPt: number;
  heightPt: number;
}

const ACCENT = "#ec4899";

/**
 * Kept as a re-export so the overlay still answers for the text it draws; the formatting itself
 * lives in `hudMath.ts` beside the `W × H` and angle pills (#272), which keeps it unit-testable
 * without a DOM.
 */
export { formatSnapGap } from "./hud.js";

export function SmartGuidesOverlay({ widthPt, heightPt }: SmartGuidesOverlayProps) {
  const guides = useDocumentStore((state) => state.snapGuides);
  const zoom = useDocumentStore((state) => state.zoom);
  const unit = useDocumentStore((state) => state.document.displayUnit);

  if (guides.length === 0) return null;

  const strokeWidth = 1 / zoom;
  const fontSize = 10 / zoom;
  const badgePadding = 3 / zoom;
  const badgeOffset = 6 / zoom;

  return (
    <svg
      data-testid="smart-guides"
      className="pointer-events-none absolute inset-0"
      width={widthPt}
      height={heightPt}
      viewBox={`0 0 ${widthPt} ${heightPt}`}
      aria-hidden="true"
    >
      {guides.map((guide, index) => {
        const key = `${guide.axis}:${guide.positionPt}:${guide.kind}:${index}`;
        // An equal-spacing segment spans the gap it measures rather than the whole page, so it is
        // dashed: it says "these two gaps match", not "align to this line" (#272).
        const dashed = guide.kind === "equal-spacing";
        const strokeDasharray = dashed ? `${4 / zoom} ${3 / zoom}` : undefined;
        if (guide.axis === "x") {
          return (
            <line
              key={key}
              data-testid="smart-guide"
              data-axis="x"
              data-kind={guide.kind}
              data-position-pt={guide.positionPt}
              x1={guide.positionPt}
              y1={guide.startPt}
              x2={guide.positionPt}
              y2={guide.endPt}
              stroke={ACCENT}
              strokeWidth={strokeWidth}
              strokeDasharray={strokeDasharray}
            />
          );
        }
        return (
          <line
            key={key}
            data-testid="smart-guide"
            data-axis="y"
            data-kind={guide.kind}
            data-position-pt={guide.positionPt}
            x1={guide.startPt}
            y1={guide.positionPt}
            x2={guide.endPt}
            y2={guide.positionPt}
            stroke={ACCENT}
            strokeWidth={strokeWidth}
            strokeDasharray={strokeDasharray}
          />
        );
      })}

      {guides.map((guide, index) => {
        const label = formatSnapGap(guide.gapPt, unit);
        const badgeWidth = label.length * fontSize * 0.62 + badgePadding * 2;
        const badgeHeight = fontSize + badgePadding * 2;
        // Vertical guides put the badge to the right of the line; horizontal ones below it.
        const x =
          guide.axis === "x" ? guide.badgeXPt + badgeOffset : guide.badgeXPt - badgeWidth / 2;
        const y =
          guide.axis === "x" ? guide.badgeYPt - badgeHeight / 2 : guide.badgeYPt + badgeOffset;
        return (
          <g
            key={`badge:${guide.axis}:${guide.positionPt}:${guide.kind}:${index}`}
            data-testid="snap-distance-pill"
            data-kind={guide.kind}
            data-gap-pt={guide.gapPt}
          >
            <rect x={x} y={y} width={badgeWidth} height={badgeHeight} rx={2 / zoom} fill={ACCENT} />
            <text
              x={x + badgeWidth / 2}
              y={y + badgeHeight / 2}
              fill="#ffffff"
              fontSize={fontSize}
              textAnchor="middle"
              dominantBaseline="central"
            >
              {label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
