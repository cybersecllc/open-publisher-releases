import { describe, expect, it } from "vitest";

import type { Guide as RulerGuide, PageSetup } from "@opub/core";

import { computeSnapGuides, pageMargins, type Rect } from "./snap.js";

function page(overrides: Partial<PageSetup> = {}): PageSetup {
  return {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
    ...overrides,
  };
}

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x, y, width, height };
}

describe("computeSnapGuides — within threshold", () => {
  it("pairs a centre guide with the rect centre only, never with an edge", () => {
    // Rule (operator, 2026-12-21): page centre is a CENTRE guide — it pairs with the rect's centre.
    // An edge 4 pt from the page centre must NOT snap to it.
    const edgeNear = computeSnapGuides(rect(302, 600, 100, 50), [], page());
    expect(edgeNear.dx).toBe(0);

    // A rect whose centre is 4 pt from the page centre does snap, by +4.
    const centreNear = computeSnapGuides(rect(298, 600, 8, 50), [], page());
    expect(centreNear.dx).toBe(4);
    expect(centreNear.guides).toContainEqual({
      axis: "x",
      positionPt: 306,
      kind: "page-centre",
      withinThreshold: true,
    });
  });

  it("snaps to a sibling edge and reports its position", () => {
    const sibling = rect(200, 100, 100, 100); // right edge 300
    // moving left edge 297 → 3 pt from the sibling's right edge.
    const result = computeSnapGuides(rect(297, 400, 80, 40), [sibling], page());

    expect(result.dx).toBe(3);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 300,
      kind: "sibling-edge",
      withinThreshold: true,
    });
  });

  it("snaps on both axes when both are in range", () => {
    const sibling = rect(200, 200, 100, 100); // h: 200..300
    // left 202 (2 pt from 200), top 297 (3 pt from 300).
    const result = computeSnapGuides(rect(202, 297, 50, 50), [sibling], page());

    expect(result.dx).toBe(-2);
    expect(result.dy).toBe(3);
    expect(result.guides.some((g) => g.axis === "x" && g.positionPt === 200)).toBe(true);
    expect(result.guides.some((g) => g.axis === "y" && g.positionPt === 300)).toBe(true);
  });

  it("honours a custom threshold", () => {
    const moved = rect(298, 400, 8, 50); // centre 302, 4 pt from page centre 306
    expect(computeSnapGuides(moved, [], page(), { thresholdPt: 3 }).dx).toBe(0);
    expect(computeSnapGuides(moved, [], page(), { thresholdPt: 4 }).dx).toBe(4);
  });

  it("reports every centre candidate sitting on the same line", () => {
    // Sibling centred on the page: x 256, width 100 → centre 306 = page centre.
    const sibling = rect(256, 100, 100, 100);
    const result = computeSnapGuides(rect(300, 400, 12, 50), [sibling], page());

    expect(result.dx).toBe(0);
    const kinds = result.guides
      .filter((g) => g.axis === "x" && g.positionPt === 306)
      .map((g) => g.kind);
    expect(kinds).toContain("page-centre");
    expect(kinds).toContain("sibling-centre");
  });
});

describe("computeSnapGuides — outside threshold", () => {
  it("returns zero deltas and no guides when nothing is near", () => {
    // Page 612×792, centre 306/396, margins at 54. A 100×50 rect at (150, 600) is far from all.
    const result = computeSnapGuides(rect(150, 600, 100, 50), [], page());

    expect(result.dx).toBe(0);
    expect(result.dy).toBe(0);
    expect(result.guides).toEqual([]);
  });

  it("does not snap when a sibling is just past the threshold", () => {
    const sibling = rect(400, 100, 100, 100); // left edge 400
    const result = computeSnapGuides(rect(393, 600, 50, 50), [sibling], page(), {
      thresholdPt: 6,
    });

    expect(result.dx).toBe(0);
  });
});

describe("computeSnapGuides — tie-breaking", () => {
  it("picks the lower position when two sibling edges are equidistant", () => {
    // Edge guides pair with edges: moving edges 390 and 430 are each 10 pt from sibling edges 400
    // and 420, so the tie is resolved by the lower position (400).
    const setup = page({
      widthPt: 1000,
      heightPt: 1000,
      margins: { top: 10, bottom: 10, inside: 10, outside: 10 },
    });
    const left = rect(200, 400, 200, 100); // right edge 400
    const right = rect(420, 400, 200, 100); // left edge 420
    const result = computeSnapGuides(rect(390, 100, 40, 40), [left, right], setup, {
      thresholdPt: 12,
    });

    expect(result.dx).toBe(10); // lands the left edge on 400, the lower of the two
    expect(result.guides.filter((g) => g.withinThreshold).map((g) => g.positionPt)).toContain(400);
  });

  it("prefers an edge match over a centre match at the same distance", () => {
    // 1000 pt page, margin at 10. Moving rect x=20, width 60: left edge 20 is 10 pt from the margin,
    // centre 50 is 10 pt from a sibling centre at 40. Equal distance → edge wins.
    const setup = page({
      widthPt: 1000,
      heightPt: 1000,
      margins: { top: 10, bottom: 10, inside: 10, outside: 10 },
    });
    const sibling = rect(30, 400, 20, 100); // edges 30/50, centre 40 — none coincident with the moving rect
    const result = computeSnapGuides(rect(20, 600, 60, 40), [sibling], setup, { thresholdPt: 12 });

    expect(result.dx).toBe(-10); // edge lands on the margin at 10
    const fired = result.guides.filter((g) => g.withinThreshold);
    expect(fired.map((g) => g.kind)).toContain("margin");
    expect(fired.map((g) => g.kind)).not.toContain("sibling-centre");
  });

  it("prefers a margin over a sibling centre at the same distance", () => {
    // Left margin 54; sibling centre 54 (x 4, width 100).
    const sibling = rect(4, 100, 100, 100);
    const result = computeSnapGuides(rect(50, 600, 100, 50), [sibling], page());

    expect(result.dx).toBe(4);
    expect(result.guides.filter((g) => g.withinThreshold).map((g) => g.kind)).toContain("margin");
  });
});

describe("computeSnapGuides — page geometry", () => {
  it("snaps to 306 on a 612 pt page with the rect centred", () => {
    // A 100 pt wide rect whose centre is at 307 → centre snaps to 306, so x becomes 256.
    const moved = rect(257, 400, 100, 50);
    const result = computeSnapGuides(moved, [], page());

    expect(result.dx).toBe(-1);
    const centre = moved.x + result.dx + moved.width / 2;
    expect(centre).toBe(306);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 306,
      kind: "page-centre",
      withinThreshold: true,
    });
  });

  it("uses left=inside and right=outside margins", () => {
    const setup = page({ margins: { top: 40, bottom: 60, inside: 30, outside: 90 } });
    // Right margin line = 612 - 90 = 522; right edge 519 is 3 pt inside it.
    const result = computeSnapGuides(rect(400, 300, 119, 50), [], setup);

    expect(result.dx).toBe(3);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 522,
      kind: "margin",
      withinThreshold: true,
    });
  });

  it("ignores rotation on sibling rects (callers pass axis-aligned bounds)", () => {
    const plain: Rect = rect(300, 300, 100, 100);
    const rotated = { ...plain, rotationDeg: 45 } as unknown as Rect;

    const a = computeSnapGuides(rect(195, 500, 100, 50), [plain], page());
    const b = computeSnapGuides(rect(195, 500, 100, 50), [rotated], page());

    expect(b).toEqual(a);
  });
});

// ---------------------------------------------------------------------------------------------
// Issue #46 — ruler guides, grid snapping, mirrored facing-page margins
// ---------------------------------------------------------------------------------------------

function guide(id: string, axis: "x" | "y", positionPt: number): RulerGuide {
  return { id, axis, positionPt };
}

describe("computeSnapGuides — ruler guides (#46)", () => {
  it("snaps a rect edge to a vertical ruler guide inside the threshold and reports its id", () => {
    // Guide at x=300; moving left edge 301 → 1 pt away.
    const result = computeSnapGuides(rect(301, 300, 100, 50), [], page(), {
      guides: [guide("g-vertical", "x", 300)],
    });

    expect(result.dx).toBe(-1);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 300,
      kind: "ruler-guide",
      withinThreshold: true,
      guideId: "g-vertical",
    });
  });

  it("does nothing when the guide is outside the threshold", () => {
    // Guide at x=300; moving left edge 290 → 10 pt away, threshold 6.
    const result = computeSnapGuides(rect(290, 300, 100, 50), [], page(), {
      guides: [guide("g-vertical", "x", 300)],
    });

    expect(result.dx).toBe(0);
    expect(result.guides.filter((g) => g.kind === "ruler-guide")).toEqual([]);
  });

  it("routes a horizontal guide to the y axis only", () => {
    // Horizontal guide at y=500; moving top edge 497 → 3 pt away.
    const result = computeSnapGuides(rect(150, 497, 100, 50), [], page(), {
      guides: [guide("g-horizontal", "y", 500)],
    });

    expect(result.dy).toBe(3);
    expect(result.dx).toBe(0);
    expect(result.guides).toContainEqual({
      axis: "y",
      positionPt: 500,
      kind: "ruler-guide",
      withinThreshold: true,
      guideId: "g-horizontal",
    });
    expect(result.guides.some((g) => g.axis === "x" && g.kind === "ruler-guide")).toBe(false);
  });
});

describe("computeSnapGuides — grid (#46)", () => {
  it("snaps an edge 3 pt away from an 18 pt grid line", () => {
    // 18 pt grid → lines at 288, 306. Left edge 291 is 3 pt above 288.
    const result = computeSnapGuides(rect(291, 300, 60, 40), [], page(), { gridPt: 18 });

    expect(result.dx).toBe(-3);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 288,
      kind: "grid",
      withinThreshold: true,
    });
  });

  it("does nothing when the grid is off", () => {
    const moved = rect(291, 300, 60, 40);
    expect(computeSnapGuides(moved, [], page(), { gridPt: null }).dx).toBe(0);
    expect(computeSnapGuides(moved, [], page()).dx).toBe(0);
    expect(computeSnapGuides(moved, [], page(), { gridPt: 0 }).dx).toBe(0);
  });
});

describe("computeSnapGuides — guide classes at the same distance (#46)", () => {
  it("does not let a centre guide 2 pt from an edge capture that edge", () => {
    // Left edge 304 is 2 pt from the page centre (306), but page centre pairs with the rect centre.
    // Rect centre is 324, so nothing on this axis is in range.
    const result = computeSnapGuides(rect(304, 300, 40, 40), [], page());

    expect(result.dx).toBe(0);
    expect(result.guides.filter((g) => g.kind === "page-centre")).toEqual([]);
  });

  it("lets an edge guide 2 pt from an edge capture it", () => {
    // Ruler guide at 306 is the same 2 pt away, but an edge guide pairs with edges.
    const result = computeSnapGuides(rect(304, 300, 40, 40), [], page(), {
      guides: [guide("g-edge", "x", 306)],
    });

    expect(result.dx).toBe(2);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 306,
      kind: "ruler-guide",
      withinThreshold: true,
      guideId: "g-edge",
    });
  });
});

describe("computeSnapGuides — mirrored margins (#46)", () => {
  const spread = (): PageSetup =>
    page({
      facingPages: true,
      margins: { top: 54, bottom: 54, inside: 54, outside: 36 },
    });

  it("uses inside on the left for a right-hand (odd) page", () => {
    // Page 1: left margin 54. Left edge 57 is 3 pt inside it.
    const result = computeSnapGuides(rect(57, 300, 100, 50), [], spread(), { pageIndex: 0 });

    expect(result.dx).toBe(-3);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 54,
      kind: "margin",
      withinThreshold: true,
    });
  });

  it("swaps to outside on the left for a left-hand (even) page", () => {
    // Page 2: left margin 36, right margin 612 - 54 = 558.
    const result = computeSnapGuides(rect(39, 300, 100, 50), [], spread(), { pageIndex: 1 });

    expect(result.dx).toBe(-3);
    expect(result.guides).toContainEqual({
      axis: "x",
      positionPt: 36,
      kind: "margin",
      withinThreshold: true,
    });

    const right = computeSnapGuides(rect(455, 300, 100, 50), [], spread(), { pageIndex: 1 });
    expect(right.dx).toBe(3); // right edge 555 → 558 (inside margin on a verso page)
    expect(right.guides).toContainEqual({
      axis: "x",
      positionPt: 558,
      kind: "margin",
      withinThreshold: true,
    });
  });
});

describe("pageMargins (#46)", () => {
  it("is left=inside / right=outside on every page when facingPages is false", () => {
    const setup = page({
      facingPages: false,
      margins: { top: 40, bottom: 60, inside: 54, outside: 36 },
    });

    expect(pageMargins(setup)).toEqual({ left: 54, right: 36 });
    expect(pageMargins(setup, 0)).toEqual({ left: 54, right: 36 });
    expect(pageMargins(setup, 1)).toEqual({ left: 54, right: 36 });
    expect(pageMargins(setup, 7)).toEqual({ left: 54, right: 36 });
  });

  it("mirrors on even (left-hand) pages when facingPages is true", () => {
    const setup = page({
      facingPages: true,
      margins: { top: 40, bottom: 60, inside: 54, outside: 36 },
    });

    // pageIndex is zero-based: 0 → page 1 (right-hand, odd).
    expect(pageMargins(setup, 0)).toEqual({ left: 54, right: 36 });
    expect(pageMargins(setup, 1)).toEqual({ left: 36, right: 54 });
    expect(pageMargins(setup, 2)).toEqual({ left: 54, right: 36 });
    expect(pageMargins(setup, 3)).toEqual({ left: 36, right: 54 });
  });
});

describe("computeSnapGuides — deterministic guide order", () => {
  it("orders guides by axis code unit, then ascending position", () => {
    const options = {
      guides: [
        guide("gy-far", "y", 400),
        guide("gx-far", "x", 394),
        guide("gy-near", "y", 302),
        guide("gx-near", "x", 304),
      ],
    };
    const result = computeSnapGuides(rect(300, 300, 10, 10), [], page(), options);

    // Code-unit order: "x" < "y"; within an axis, ascending position.
    const codeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    expect(result.guides.map((entry) => entry.axis)).toEqual(
      [...result.guides.map((g) => g.axis)].sort(codeUnit),
    );
    const xPositions = result.guides
      .filter((entry) => entry.axis === "x")
      .map((entry) => entry.positionPt);
    const yPositions = result.guides
      .filter((entry) => entry.axis === "y")
      .map((entry) => entry.positionPt);
    expect(xPositions).toEqual([...xPositions].sort((a, b) => a - b));
    expect(yPositions).toEqual([...yPositions].sort((a, b) => a - b));
    expect(result.guides[0]?.axis).toBe("x");
  });
});
