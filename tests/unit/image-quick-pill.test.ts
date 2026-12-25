/**
 * The floating Replace/Crop pill (#273), as pure decisions.
 *
 * `quickPillFrame` decides when the pill is offered (one visible, unlocked image frame) and
 * `quickPillPlacement` maps the frame's page-point box through the pasteboard transform. The
 * browser wiring is covered by `tests/e2e/image-drop.spec.ts`; these tests pin the rules that
 * are easy to get subtly wrong without a DOM.
 */
import { parseDocument, type Page } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  quickPillFrame,
  quickPillPlacement,
  QUICK_PILL_HEIGHT,
  QUICK_PILL_WIDTH,
} from "../../apps/web/src/selection/imageQuickPill.js";

const ASSET = {
  id: "img1",
  filename: "photo.png",
  mimeType: "image/png" as const,
  widthPx: 200,
  heightPx: 100,
  sha256: "a".repeat(64),
};

function pageFixture(objects: Record<string, unknown>[]): Page {
  const doc = parseDocument({
    schemaVersion: 1,
    id: "pill-doc",
    title: "Pill",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    },
    stories: {},
    pages: [{ id: "page-1", objects }],
    assets: { img1: ASSET },
  });
  return doc.pages[0]!;
}

const photo = (extra: Record<string, unknown> = {}) => ({
  id: "photo",
  type: "image",
  x: 100,
  y: 100,
  width: 200,
  height: 120,
  assetId: "img1",
  ...extra,
});

describe("quickPillFrame", () => {
  it("offers the pill for a single selected image frame", () => {
    const page = pageFixture([photo()]);
    expect(quickPillFrame(page, ["photo"])?.id).toBe("photo");
  });

  it("offers nothing for a multi-selection, even if every object is an image", () => {
    const page = pageFixture([photo(), photo({ id: "second" })]);
    // Only one frame is selected: still an image, still offered.
    expect(quickPillFrame(page, ["photo"])?.id).toBe("photo");
    // Two ids is a multi-selection — Replace/Crop act on one photo, not a set.
    expect(quickPillFrame(page, ["photo", "second"])).toBeNull();
  });

  it("offers nothing for a selected shape or group", () => {
    const page = pageFixture([
      { id: "shape", type: "shape", shapeKind: "rect", x: 0, y: 0, width: 10, height: 10 },
      { id: "group", type: "group", x: 0, y: 0, width: 10, height: 10, children: [photo()] },
    ]);
    expect(quickPillFrame(page, ["shape"])).toBeNull();
    expect(quickPillFrame(page, ["group"])).toBeNull();
  });

  it("hides the pill for a locked frame, whose actions would be refused", () => {
    const page = pageFixture([photo({ locked: true })]);
    expect(quickPillFrame(page, ["photo"])).toBeNull();
  });

  it("hides the pill for a hidden frame, which is not visible to act on", () => {
    const page = pageFixture([photo({ visible: false })]);
    expect(quickPillFrame(page, ["photo"])).toBeNull();
  });
});

describe("quickPillPlacement", () => {
  const base = { pageLeftPt: 0, pageTopPt: 0, pan: { x: 20, y: 30 }, zoom: 2 };

  it("hangs just above the frame, mapped through pan and zoom", () => {
    const placement = quickPillPlacement({
      ...base,
      bounds: { x: 100, y: 100, width: 200, height: 120 },
      viewport: { width: 800, height: 600 },
    });
    expect(placement).toEqual({
      left: 20 + 100 * 2,
      top: 30 + 100 * 2 - QUICK_PILL_HEIGHT - 8,
      below: false,
    });
  });

  it("flips below when the frame is flush with the canvas top", () => {
    const placement = quickPillPlacement({
      ...base,
      bounds: { x: 100, y: 0, width: 200, height: 120 },
      viewport: { width: 800, height: 600 },
    });
    expect(placement.below).toBe(true);
    expect(placement.top).toBe(30 + 0 + 120 * 2 + 8);
  });

  it("clamps so the pill never leaves the viewport", () => {
    const placement = quickPillPlacement({
      bounds: { x: 500, y: 100, width: 200, height: 120 },
      pageLeftPt: 0,
      pageTopPt: 0,
      pan: { x: 20, y: 30 },
      zoom: 2,
      viewport: { width: 900, height: 600 },
    });
    // 20 + 500 * 2 = 1020, far past the 900 px canvas.
    expect(placement.left).toBe(900 - QUICK_PILL_WIDTH - 4);
  });

  it("keeps the pill on-screen when the frame is above the canvas after a pan", () => {
    const placement = quickPillPlacement({
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      pageLeftPt: 0,
      pageTopPt: 0,
      pan: { x: 4, y: -400 },
      zoom: 1,
      viewport: { width: 800, height: 600 },
    });
    expect(placement.top).toBeGreaterThanOrEqual(4);
  });
});
