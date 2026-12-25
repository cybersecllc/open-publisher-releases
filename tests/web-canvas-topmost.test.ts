/**
 * Double-click entry addresses the TOP-MOST object (#168).
 *
 * `PageCanvas`'s window-capture double-click listener used to find the first text frame containing
 * the point (`objects.find`), so a body frame painted under an inserted table claimed the gesture
 * and `stopPropagation()`ed — the table-cell handler in `PageView` never ran. `topmostObjectAt`
 * answers what a press actually lands on, in paint order, and is what the listener consults now.
 */
import { describe, expect, it } from "vitest";

import {
  topmostObjectAt,
  type SvgEllipseModel,
  type SvgLineShapeModel,
  type SvgObjectModel,
  type SvgPolygonModel,
  type SvgTableModel,
  type SvgTextModel,
} from "../apps/web/src/canvas/model.js";

function textFrame(id: string, box: { x: number; y: number }): SvgTextModel {
  return {
    kind: "text",
    id,
    box: { x: box.x, y: box.y, width: 200, height: 100 },
    rotationDeg: 0,
    fill: null,
    gradient: null,
    shadow: null,
    stroke: null,
    strokeWidthPt: 0,
    opacity: 1,
    lines: [],
  };
}

function tableAt(id: string, x: number, y: number): SvgTableModel {
  return {
    kind: "table",
    id,
    box: { x, y, width: 120, height: 60 },
    rotationDeg: 0,
    opacity: 1,
    rows: 2,
    cols: 2,
    columnLefts: [x, x + 60],
    rowTops: [y, y + 30],
    border: null,
    borderWidthPt: 0,
    cells: [],
  };
}

function ellipse(id: string): SvgEllipseModel {
  return {
    kind: "ellipse",
    id,
    cx: 100,
    cy: 100,
    rx: 10,
    ry: 20,
    rotationDeg: 0,
    fill: null,
    gradient: null,
    shadow: null,
    stroke: null,
    strokeWidthPt: 0,
    dash: null,
    opacity: 1,
  };
}

function polygon(id: string): SvgPolygonModel {
  return {
    kind: "polygon",
    id,
    points: [
      { x: 10, y: 10 },
      { x: 40, y: 10 },
      { x: 40, y: 30 },
    ],
    fill: null,
    gradient: null,
    shadow: null,
    stroke: null,
    strokeWidthPt: 0,
    opacity: 1,
  };
}

function line(id: string): SvgLineShapeModel {
  return {
    kind: "line",
    id,
    x1: 50,
    y1: 60,
    x2: 20,
    y2: 30,
    stroke: null,
    strokeWidthPt: 0,
    opacity: 1,
  };
}

describe("topmostObjectAt", () => {
  it("returns the table painted over a text frame, not the frame beneath it", () => {
    const frame = textFrame("body", { x: 0, y: 0 });
    const table = tableAt("table", 40, 20);
    const objects: SvgObjectModel[] = [frame, table];

    // Inside both: the table is later in paint order, so a press lands on the table.
    expect(topmostObjectAt(objects, { x: 50, y: 30 })?.id).toBe("table");
    // Inside the frame only: the frame is still the target.
    expect(topmostObjectAt(objects, { x: 5, y: 5 })?.id).toBe("body");
  });

  it("returns null over bare page", () => {
    expect(topmostObjectAt([textFrame("body", { x: 0, y: 0 })], { x: 600, y: 700 })).toBeNull();
  });

  it("derives bounds for shapes that carry no box", () => {
    expect(topmostObjectAt([ellipse("oval")], { x: 100, y: 100 })?.id).toBe("oval");
    expect(topmostObjectAt([ellipse("oval")], { x: 100, y: 150 })).toBeNull();
    // A polygon's bounds are the min/max of its points; the inside test is the box, as on canvas.
    expect(topmostObjectAt([polygon("tri")], { x: 20, y: 20 })?.id).toBe("tri");
    // A segment's bounds are normalised, not assumed ordered.
    expect(topmostObjectAt([line("rule")], { x: 30, y: 40 })?.id).toBe("rule");
    expect(topmostObjectAt([line("rule")], { x: 10, y: 40 })).toBeNull();
  });

  it("walks paint order from the end, so later objects win a tie", () => {
    const objects: SvgObjectModel[] = [
      textFrame("under", { x: 0, y: 0 }),
      textFrame("over", { x: 0, y: 0 }),
    ];
    expect(topmostObjectAt(objects, { x: 10, y: 10 })?.id).toBe("over");
  });
});
