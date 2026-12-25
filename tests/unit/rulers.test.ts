import { POINTS_PER_INCH, POINTS_PER_MM } from "@opub/core";
import { describe, expect, it } from "vitest";
import { generateTicks, labelStepFor, minorStepFor } from "../../apps/web/src/lib/rulers";

/**
 * Ruler tick math is the one place the editor applies `1 in = 72 pt` to screen pixels. If it drifts,
 * every ruler in the app lies about the page, so it is tested without a browser.
 */
describe("ruler tick steps", () => {
  it("labels an inch ruler every inch at 100%", () => {
    expect(labelStepFor("in", 1)).toBe(1);
    // 1/16 in is 4.5 px at 100% — below the 5 px floor, so ticks land on eighths.
    expect(minorStepFor("in", 1)).toBeCloseTo(1 / 8, 10);
  });

  it("labels a millimetre ruler every 20 mm at 100%", () => {
    expect(labelStepFor("mm", 1)).toBe(20);
    expect(minorStepFor("mm", 1)).toBe(2);
  });

  it("coarsens the steps when zoomed out so labels never collide", () => {
    const zoomedOut = labelStepFor("in", 0.25);
    expect(zoomedOut).toBeGreaterThan(1);
    expect(zoomedOut * POINTS_PER_INCH * 0.25).toBeGreaterThanOrEqual(56);
  });

  it("keeps a labelled interval at least 56 css px wide at every stop", () => {
    for (const unit of ["in", "mm", "cm", "pt"] as const) {
      for (const zoom of [0.1, 0.25, 0.5, 1, 2, 4, 8]) {
        const step = labelStepFor(unit, zoom);
        const ptPerUnit =
          unit === "in"
            ? POINTS_PER_INCH
            : unit === "mm"
              ? POINTS_PER_MM
              : unit === "cm"
                ? POINTS_PER_MM * 10
                : 1;
        expect(step * ptPerUnit * zoom).toBeGreaterThanOrEqual(56);
      }
    }
  });
});

describe("generateTicks", () => {
  it("places inch ticks one inch apart at 100%, with the page origin at 0", () => {
    const ticks = generateTicks({ unit: "in", zoom: 1, originPx: 0, lengthPx: 612 });
    const labelled = ticks.filter((tick) => tick.major);
    expect(labelled.slice(0, 3).map((tick) => tick.label)).toEqual(["0", "1", "2"]);
    expect(labelled[1]?.offsetPx).toBeCloseTo(POINTS_PER_INCH, 6);
    expect(labelled[2]?.offsetPx).toBeCloseTo(POINTS_PER_INCH * 2, 6);
  });

  it("places millimetre ticks at 20 mm intervals at 100%", () => {
    const ticks = generateTicks({ unit: "mm", zoom: 1, originPx: 0, lengthPx: 612 });
    const labelled = ticks.filter((tick) => tick.major);
    expect(labelled[1]?.label).toBe("20");
    expect(labelled[1]?.offsetPx).toBeCloseTo(20 * POINTS_PER_MM, 6);
  });

  it("moves ticks with the pan origin and survives negative space", () => {
    const zoom = 2;
    const ticks = generateTicks({ unit: "in", zoom, originPx: -120, lengthPx: 400 });
    expect(ticks.length).toBeGreaterThan(0);
    // Document value 0 sits 120 px left of the ruler, so it is not drawn, but the grid still starts
    // at the first tick inside the ruler — no offset accumulating from the pan.
    const zero = ticks.find((tick) => tick.value === 0);
    expect(zero).toBeUndefined();
    expect(ticks[0]?.offsetPx).toBeGreaterThanOrEqual(-120);
    expect(ticks[0]?.offsetPx).toBeLessThan(0);

    const centred = generateTicks({ unit: "in", zoom, originPx: 0, lengthPx: 400 });
    expect(centred.find((tick) => tick.value === 0)?.offsetPx).toBe(0);
    expect(centred.find((tick) => tick.value === 1)?.offsetPx).toBeCloseTo(72 * zoom, 6);
  });

  it("returns nothing for a degenerate viewport instead of looping", () => {
    expect(generateTicks({ unit: "in", zoom: 0, originPx: 0, lengthPx: 100 })).toEqual([]);
    expect(generateTicks({ unit: "in", zoom: 1, originPx: 0, lengthPx: 0 })).toEqual([]);
  });
});
