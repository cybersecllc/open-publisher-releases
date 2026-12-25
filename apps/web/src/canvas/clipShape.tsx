/**
 * Paints one `ImageClipGeometry` from `@opub/core` as an SVG outline (#211).
 *
 * Both the pasteboard canvas and the rail thumbnail draw their `<clipPath>` contents and their
 * frame border through this module. The geometry — the ellipse radii, the already-clamped corner
 * radius, and whether there is a clip at all — is decided by `imageFrameClip` in core; nothing
 * here divides a width, clamps a radius or compares an overflow. Keeping the painter in one place
 * also means the canvas and the miniature cannot drift apart.
 */
import type { ReactElement } from "react";

import type { ImageClipGeometry } from "@opub/core";

import type { SvgBox } from "./model.js";

/** The frame's outline element, positioned at `box` in page points. */
export function clipOutline(
  geometry: ImageClipGeometry,
  box: SvgBox,
  props: {
    readonly fill?: string;
    readonly stroke?: string;
    readonly strokeOpacity?: number;
    readonly strokeWidth?: number;
  } = {},
): ReactElement {
  if (geometry.kind === "ellipse") {
    return (
      <ellipse
        cx={box.x + box.width / 2}
        cy={box.y + box.height / 2}
        rx={geometry.widthPt / 2}
        ry={geometry.heightPt / 2}
        {...props}
      />
    );
  }
  return (
    <rect
      x={box.x}
      y={box.y}
      width={geometry.widthPt}
      height={geometry.heightPt}
      rx={geometry.kind === "roundedRect" ? geometry.radiusPt : undefined}
      ry={geometry.kind === "roundedRect" ? geometry.radiusPt : undefined}
      {...props}
    />
  );
}
