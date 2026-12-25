/**
 * Photo replacement by drag-and-drop (issue #273).
 *
 * The window drop handler (#200) always placed a dropped photo as a *new* frame, which on a
 * template means an overlapping copy of the placeholder instead of the photo. These tests pin the
 * two pure decisions the handler makes: which frame a drop lands on (the topmost image frame under
 * the pointer, and nothing else), and how a multi-file drop is split between a replacement and new
 * frames.
 */
import { parseDocument, type Page } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  imageDropTarget,
  imageReplaceTarget,
  planImageDrop,
} from "../../apps/web/src/selection/imageDrop.js";

const ASSET = {
  id: "img1",
  filename: "placeholder.png",
  mimeType: "image/png" as const,
  widthPx: 200,
  heightPx: 100,
  sha256: "a".repeat(64),
};

function pageFixture(objects: Record<string, unknown>[]): Page {
  const doc = parseDocument({
    schemaVersion: 1,
    id: "drop-doc",
    title: "Drop",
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

const png = (name: string) =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: "image/png",
  });

describe("imageReplaceTarget", () => {
  it("returns the image frame under the pointer", () => {
    const page = pageFixture([photo()]);
    const target = imageReplaceTarget(page, { x: 150, y: 150 });
    expect(target?.id).toBe("photo");
  });

  it("returns null over empty page space, so the drop places a new frame", () => {
    const page = pageFixture([photo()]);
    expect(imageReplaceTarget(page, { x: 500, y: 600 })).toBeNull();
  });

  it("ignores a non-image object, so a photo never mutates a shape", () => {
    const page = pageFixture([
      photo(),
      {
        id: "caption-box",
        type: "shape",
        shapeKind: "rect",
        x: 100,
        y: 100,
        width: 200,
        height: 120,
      },
    ]);
    // The rectangle paints over the photo; the topmost object is not an image, so there is no
    // replacement target — the handler creates a frame instead of editing the shape.
    expect(imageReplaceTarget(page, { x: 150, y: 150 })).toBeNull();
  });

  it("does not target a locked image frame", () => {
    const page = pageFixture([photo({ locked: true })]);
    expect(imageReplaceTarget(page, { x: 150, y: 150 })).toBeNull();
  });

  it("does not reach an image nested in a group: the group is the click target", () => {
    const page = pageFixture([
      {
        id: "group",
        type: "group",
        x: 100,
        y: 100,
        width: 200,
        height: 120,
        children: [photo({ x: 0, y: 0 })],
      },
    ]);
    expect(imageReplaceTarget(page, { x: 150, y: 150 })).toBeNull();
  });
});

describe("imageDropTarget", () => {
  it("reports a replacement for an unlocked image frame", () => {
    const page = pageFixture([photo()]);
    expect(imageDropTarget(page, { x: 150, y: 150 })).toMatchObject({
      kind: "replace",
      frame: { id: "photo" },
    });
  });

  it("misses empty page space, so the drop places a new frame", () => {
    const page = pageFixture([photo()]);
    expect(imageDropTarget(page, { x: 500, y: 600 })).toBeNull();
  });

  it("refuses a locked image frame instead of creating a second frame on top of it", () => {
    const page = pageFixture([photo({ locked: true })]);
    const target = imageDropTarget(page, { x: 150, y: 150 });
    expect(target).toEqual({ kind: "locked", frame: expect.objectContaining({ id: "photo" }) });
    // The editing hit-test still skips it: the drop path is the one that must explain the refusal.
    expect(imageReplaceTarget(page, { x: 150, y: 150 })).toBeNull();
  });

  it("refuses an image inside a locked group, whose lock is inherited", () => {
    const page = pageFixture([
      {
        id: "locked-group",
        type: "group",
        x: 100,
        y: 100,
        width: 200,
        height: 120,
        locked: true,
        children: [photo({ id: "nested-photo", x: 0, y: 0, width: 200, height: 120 })],
      },
    ]);
    expect(imageDropTarget(page, { x: 150, y: 150 })).toEqual({
      kind: "locked",
      frame: expect.objectContaining({ id: "nested-photo" }),
    });
  });

  it("does not treat an unlocked group as a replacement target", () => {
    const page = pageFixture([
      {
        id: "group",
        type: "group",
        x: 100,
        y: 100,
        width: 200,
        height: 120,
        children: [photo({ x: 0, y: 0 })],
      },
    ]);
    expect(imageDropTarget(page, { x: 150, y: 150 })).toBeNull();
  });

  it("does not refuse a locked shape that has no image frame to replace", () => {
    const page = pageFixture([
      {
        id: "locked-shape",
        type: "shape",
        shapeKind: "rect",
        x: 100,
        y: 100,
        width: 200,
        height: 120,
        locked: true,
      },
    ]);
    expect(imageDropTarget(page, { x: 150, y: 150 })).toBeNull();
  });
});

describe("planImageDrop", () => {
  it("replaces with the first file and places the rest", () => {
    const page = pageFixture([photo()]);
    const target = imageReplaceTarget(page, { x: 150, y: 150 });
    const plan = planImageDrop([png("a.png"), png("b.png"), png("c.png")], target);
    expect(plan.replace?.name).toBe("a.png");
    expect(plan.place.map((file) => file.name)).toEqual(["b.png", "c.png"]);
  });

  it("places every file when the drop misses a frame", () => {
    const plan = planImageDrop([png("a.png"), png("b.png")], null);
    expect(plan.replace).toBeNull();
    expect(plan.place.map((file) => file.name)).toEqual(["a.png", "b.png"]);
  });

  it("plans nothing for an empty list", () => {
    const plan = planImageDrop([], null);
    expect(plan.replace).toBeNull();
    expect(plan.place).toEqual([]);
  });
});
