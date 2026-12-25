import { parseDocument, type Page } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  objectParkedAtPoint,
  pointOutsidePage,
  type PageSize,
} from "../../apps/web/src/selection/objects.js";

/**
 * Scratch area (#258): the off-page hit-test decision.
 *
 * A press beyond the page's trim box lands on the pasteboard, not on a `[data-page-index]` element,
 * so `Pasteboard` asks this pure helper whether an object is parked there before it falls back to
 * dropping the selection. The tests pin the five things that decision must get right: the page
 * keeps owning its own points, a parked object is addressable outside it, empty pasteboard is not,
 * locked and hidden frames are skipped, and master-page chrome is never a page selection.
 */

const PAGE_SIZE: PageSize = { widthPt: 612, heightPt: 792 };

function shape(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, type: "shape", shapeKind: "rect", x, y, width, height, ...extra };
}

function pageFixture(): Page {
  const doc = parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Scratch area fixture",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    masterPages: {
      "master-1": {
        id: "master-1",
        name: "Master",
        // Painted on the page but never listed in `page.objects`, so it is not selectable.
        objects: [shape("master-parked", 640, 400, 100, 20)],
      },
    },
    pages: [
      {
        id: "page-1",
        masterPageId: "master-1",
        objects: [
          shape("on-page", 10, 10, 100, 50),
          shape("parked", 640, 10, 100, 20),
          shape("parked-locked", 640, 100, 100, 20, { locked: true }),
          shape("parked-hidden", 640, 150, 100, 20, { visible: false }),
          shape("parked-below", 640, 300, 100, 20),
          shape("parked-above", 640, 300, 100, 20),
        ],
      },
    ],
  });
  return doc.pages[0]!;
}

describe("pointOutsidePage", () => {
  it("treats the trim box and its edges as inside the page", () => {
    expect(pointOutsidePage({ x: 0, y: 0 }, PAGE_SIZE)).toBe(false);
    expect(pointOutsidePage({ x: 300, y: 400 }, PAGE_SIZE)).toBe(false);
    expect(pointOutsidePage({ x: 612, y: 792 }, PAGE_SIZE)).toBe(false);
  });

  it("accepts any point past an edge, in either direction", () => {
    expect(pointOutsidePage({ x: 613, y: 400 }, PAGE_SIZE)).toBe(true);
    expect(pointOutsidePage({ x: -1, y: 400 }, PAGE_SIZE)).toBe(true);
    expect(pointOutsidePage({ x: 300, y: 793 }, PAGE_SIZE)).toBe(true);
    expect(pointOutsidePage({ x: 300, y: -1 }, PAGE_SIZE)).toBe(true);
  });
});

describe("objectParkedAtPoint", () => {
  const page = pageFixture();

  it("returns null inside the page, where the ordinary page path owns hit-testing", () => {
    expect(objectParkedAtPoint(page, { x: 50, y: 30 }, PAGE_SIZE)).toBeNull();
  });

  it("finds a parked object outside the page", () => {
    expect(objectParkedAtPoint(page, { x: 700, y: 20 }, PAGE_SIZE)?.id).toBe("parked");
  });

  it("returns null on empty pasteboard", () => {
    expect(objectParkedAtPoint(page, { x: 900, y: 700 }, PAGE_SIZE)).toBeNull();
  });

  it("skips a locked parked object, exactly like a locked frame on the page", () => {
    expect(objectParkedAtPoint(page, { x: 700, y: 110 }, PAGE_SIZE)).toBeNull();
  });

  it("skips a hidden parked object", () => {
    expect(objectParkedAtPoint(page, { x: 700, y: 160 }, PAGE_SIZE)).toBeNull();
  });

  it("never turns a master-page object into a page selection", () => {
    expect(objectParkedAtPoint(page, { x: 700, y: 410 }, PAGE_SIZE)).toBeNull();
  });

  it("walks the page's objects topmost-first", () => {
    expect(objectParkedAtPoint(page, { x: 700, y: 310 }, PAGE_SIZE)?.id).toBe("parked-above");
  });
});
