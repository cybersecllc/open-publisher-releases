import type { PageSetup } from "@opub/core";
import { describe, expect, it } from "vitest";

import type { Box } from "../../apps/web/src/selection/geometry.js";
import { formatSnapGap } from "../../apps/web/src/selection/hud.js";
import {
  EQUAL_SPACING_TOLERANCE_PT,
  equalSpacingGuides,
  snapDuringDrag,
  type SnapCandidates,
  type SmartGuide,
} from "../../apps/web/src/selection/snapping.js";

/**
 * The equal-spacing badge (#272): an object dropped evenly between two neighbours (siblings or the
 * page's margin lines) reports the gap twice — once on each side — instead of only the line it
 * happened to snap to. These are the numbers the overlay prints, so a badge that disagreed with the
 * gaps on screen would fail here.
 */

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

function box(x: number, y: number, width: number, height: number): Box {
  return { x, y, width, height };
}

function candidates(overrides: Partial<SnapCandidates> = {}): SnapCandidates {
  return { pageSetup: page(), ...overrides };
}

/** Only the equal-spacing badges, so a test says nothing about coincidental smart guides. */
function spacing(guides: readonly SmartGuide[]): SmartGuide[] {
  return guides.filter((guide) => guide.kind === "equal-spacing");
}

describe("equalSpacingGuides", () => {
  it("badges both gaps of a box sitting evenly between two siblings", () => {
    // Left neighbour ends at 100, right neighbour starts at 260, the box spans 120..240 → 20 pt
    // of air on each side.
    const guides = equalSpacingGuides(box(120, 300, 120, 40), [
      box(0, 300, 100, 40),
      box(260, 300, 100, 40),
    ]);

    expect(guides).toHaveLength(2);
    expect(guides.map((guide) => guide).map((g) => [g.startPt, g.endPt, g.gapPt])).toEqual([
      [100, 120, 20],
      [240, 260, 20],
    ]);
    // The segments run along x at the box's centre line and read as horizontal indicator lines.
    for (const guide of guides) {
      expect(guide.axis).toBe("y");
      expect(guide.positionPt).toBe(320);
      expect(guide.badgeYPt).toBe(320);
    }
    expect(guides[0]?.badgeXPt).toBe(110);
    expect(guides[1]?.badgeXPt).toBe(250);
  });

  it("says nothing when the two gaps differ by more than the tolerance", () => {
    // Gaps of 20 and 60 pt: not evenly spaced, so no equal-spacing badge at all.
    expect(
      equalSpacingGuides(box(120, 300, 60, 40), [box(0, 300, 100, 40), box(240, 300, 100, 40)]),
    ).toEqual([]);
  });

  it("treats gaps inside the tolerance as equal and badges their average", () => {
    // 19 pt on the left, 20 pt on the right: within the 1 pt tolerance, so the badge reads 19.5.
    const guides = equalSpacingGuides(box(119, 300, 120, 40), [
      box(0, 300, 100, 40),
      box(259, 300, 100, 40),
    ]);

    expect(guides).toHaveLength(2);
    expect(guides.map((guide) => guide.gapPt)).toEqual([19.5, 19.5]);
  });

  it("honours a caller-supplied tolerance", () => {
    const peers = [box(0, 300, 100, 40), box(260, 300, 100, 40)];
    // Gaps of 20 and 20 are equal at any tolerance…
    expect(equalSpacingGuides(box(120, 300, 120, 40), peers, 0)).toHaveLength(2);
    // …but a 19.5 / 20 pair only is when a tolerance allows it.
    const nearly = [box(0, 300, 100, 40), box(260, 300, 100, 40)];
    expect(equalSpacingGuides(box(120.5, 300, 119.5, 40), nearly, 0)).toEqual([]);
    expect(equalSpacingGuides(box(120.5, 300, 119.5, 40), nearly, 0.5)).toHaveLength(2);
  });

  it("badges the vertical gaps of a box sitting evenly between two stacked siblings", () => {
    // Above ends at 100, below starts at 300, the box spans 150..250 → 50 pt above and below.
    const guides = equalSpacingGuides(box(200, 150, 80, 100), [
      box(200, 0, 80, 100),
      box(200, 300, 80, 100),
    ]);

    expect(guides).toHaveLength(2);
    for (const guide of guides) {
      expect(guide.axis).toBe("x");
      expect(guide.positionPt).toBe(240);
      expect(guide.gapPt).toBe(50);
    }
    expect(guides.map((guide) => [guide.startPt, guide.endPt])).toEqual([
      [100, 150],
      [250, 300],
    ]);
  });

  it("measures a gap to the page margin as a neighbour too", () => {
    // Page margins 54 / 54; a 396 pt wide box starting at 108 ends at 504, leaving exactly 54 pt of
    // air to each margin line. `snapDuringDrag` adds the margins as peers, so both gaps badge.
    const result = snapDuringDrag(box(108, 300, 396, 40), candidates({ thresholdPt: 0 }));

    const badges = spacing(result.guides);
    expect(badges).toHaveLength(2);
    expect(badges.map((guide) => guide.gapPt)).toEqual([54, 54]);
    expect(badges.map((guide) => [guide.startPt, guide.endPt])).toEqual([
      [54, 108],
      [504, 558],
    ]);
  });

  it("does not treat a neighbour that overlaps the box as spacing", () => {
    // Both peers overlap the box on x, so neither is "behind" or "in front" of it.
    expect(
      equalSpacingGuides(box(100, 300, 100, 40), [box(50, 300, 100, 40), box(150, 300, 100, 40)]),
    ).toEqual([]);
  });

  it("does not badge two neighbours butted flush against the box", () => {
    expect(
      equalSpacingGuides(box(100, 300, 100, 40), [box(0, 300, 100, 40), box(200, 300, 100, 40)]),
    ).toEqual([]);
  });
});

describe("equal-spacing badges survive a drag through snapDuringDrag", () => {
  it("reports both gaps against the page margins when a drag lands evenly between them", () => {
    // Margins 36 / 36 (lines at x = 36 and 576): a 468 pt wide box from 72 to 540 leaves 36 pt of
    // air to each margin line. `snapDuringDrag` adds the margins as peers, so the drag badges both
    // gaps; the box's centre is the page centre, so the snap correction is zero and it stays put.
    const result = snapDuringDrag(
      box(72, 300, 468, 40),
      candidates({
        thresholdPt: 0,
        siblings: [],
        pageSetup: page({ margins: { top: 54, bottom: 54, inside: 36, outside: 36 } }),
      }),
    );

    const badges = spacing(result.guides);
    expect(result.box).toEqual(box(72, 300, 468, 40));
    expect(badges).toHaveLength(2);
    expect(badges.map((guide) => guide.gapPt)).toEqual([36, 36]);
    expect(badges.map((guide) => [guide.startPt, guide.endPt])).toEqual([
      [36, 72],
      [540, 576],
    ]);
  });

  it("keeps equal-spacing badges out of the way when the drag is not even", () => {
    const result = snapDuringDrag(
      box(100, 300, 100, 40),
      candidates({ thresholdPt: 0, siblings: [box(0, 300, 40, 40)] }),
    );

    expect(spacing(result.guides)).toEqual([]);
  });

  it("draws no badges at all while Alt suppresses snapping", () => {
    const result = snapDuringDrag(box(54, 300, 504, 40), candidates(), true);
    expect(result.guides).toEqual([]);
  });
});

describe("the equal-spacing badge label", () => {
  it("formats the shared gap in the document's display unit", () => {
    // 20 pt of air on both sides reads the way the inspector would show that offset.
    const guides = equalSpacingGuides(box(120, 300, 120, 40), [
      box(0, 300, 100, 40),
      box(260, 300, 100, 40),
    ]);
    const gapPt = guides[0]?.gapPt ?? 0;

    expect(formatSnapGap(gapPt, "pt")).toBe("20 pt");
    expect(formatSnapGap(gapPt, "in")).toBe("0.28 in");
    expect(formatSnapGap(gapPt, "mm")).toBe("7.06 mm");
    expect(formatSnapGap(gapPt, "cm")).toBe("0.71 cm");
  });

  it("defaults the tolerance to the documented one point", () => {
    expect(EQUAL_SPACING_TOLERANCE_PT).toBe(1);
  });
});
