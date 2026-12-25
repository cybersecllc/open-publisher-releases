/**
 * Image frame geometry and crop/fit/scale commands (issue #50).
 *
 * Two halves. The pure geometry is tested as arithmetic: `clampCropOffset`, `imageFitScale`,
 * `imageFitPlacement`, `imageOverflow` and the drag/mapping helpers that the on-canvas crop
 * interaction calls. Then the same arithmetic is exercised through the document commands
 * (`SetImageCrop`, `SetImageFit`, `ReplaceImageAsset`) so the invariants a UI depends on — offsets
 * stay in `-1..1`, a cover scale never drops below 1, a reset returns the frame to centre — are
 * enforced by the command layer and not only by the component that happens to clamp today.
 */
import { describe, expect, it } from "vitest";

import { CommandError, DocumentStore, applyCommand } from "./commands.js";
import {
  cropOffsetFromDrag,
  cropOffsetToPoint,
  clampCropOffset,
  imageFitPlacement,
  imageFitScale,
  imageOverflow,
  panCropOffset,
} from "./image.js";
import { parseDocument, type Document } from "./schema.js";

const INTRINSIC = { width: 200, height: 100 };

/** The photo a replacement points the frame at (#273). */
const NEW_ASSET = {
  id: "img2",
  filename: "new.png",
  mimeType: "image/png" as const,
  widthPx: 10,
  heightPx: 20,
  sha256: "b".repeat(64),
};

function imageDoc(extraImage: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "image-doc",
    title: "Image",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    },
    stories: {},
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "photo",
            type: "image",
            x: 100,
            y: 200,
            width: 100,
            height: 100,
            assetId: "img1",
            ...extraImage,
          },
        ],
      },
    ],
    assets: {
      img1: {
        id: "img1",
        filename: "photo.png",
        mimeType: "image/png",
        widthPx: INTRINSIC.width,
        heightPx: INTRINSIC.height,
        sha256: "a".repeat(64),
      },
    },
  });
}

function imageObject(doc: Document) {
  const object = doc.pages[0]?.objects[0];
  if (object === undefined || object.type !== "image") throw new Error("fixture image missing");
  return object;
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CommandError) return error.code;
    return `unexpected:${String(error)}`;
  }
  return "no-error";
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

describe("clampCropOffset", () => {
  it("clamps to -1..1 and maps a non-finite value to the centre", () => {
    expect(clampCropOffset(0)).toBe(0);
    expect(clampCropOffset(0.37)).toBe(0.37);
    expect(clampCropOffset(-0.37)).toBe(-0.37);
    expect(clampCropOffset(2)).toBe(1);
    expect(clampCropOffset(-2)).toBe(-1);
    expect(clampCropOffset(Number.NaN)).toBe(0);
    expect(clampCropOffset(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("imageFitScale", () => {
  const frame = { width: 100, height: 100 };

  it("contain takes the smaller axis ratio, cover the larger, stretch is the frame", () => {
    // 200×100 into 100×100: contain 0.5, cover 1.
    expect(imageFitScale(INTRINSIC, frame, { fit: "contain" })).toBeCloseTo(0.5, 12);
    expect(imageFitScale(INTRINSIC, frame, { fit: "cover" })).toBeCloseTo(1, 12);
    expect(imageFitScale(INTRINSIC, frame, { fit: "stretch" })).toBe(0);
  });

  it("never lets a cover scale drop below 1, even when asked to", () => {
    expect(imageFitScale(INTRINSIC, frame, { fit: "cover", scale: 0.25 })).toBeCloseTo(1, 12);
    expect(imageFitScale(INTRINSIC, frame, { fit: "cover", scale: 2 })).toBeCloseTo(2, 12);
    // Scale is a cover-only zoom: contain ignores it.
    expect(imageFitScale(INTRINSIC, { width: 100, height: 50 }, { fit: "contain", scale: 3 })).toBe(
      0.5,
    );
  });

  it("reports 0 for a degenerate intrinsic size", () => {
    expect(imageFitScale({ width: 0, height: 100 }, frame, { fit: "cover" })).toBe(0);
    expect(imageFitScale({ width: 100, height: 0 }, frame, { fit: "contain" })).toBe(0);
  });
});

describe("imageFitPlacement", () => {
  const frame = { x: 10, y: 20, width: 100, height: 100 };

  it("letterboxes a contain fit and leaves the frame alone on stretch", () => {
    expect(imageFitPlacement(INTRINSIC, frame, { fit: "contain" })).toEqual({
      x: 10,
      y: 20 + 25,
      width: 100,
      height: 50,
    });
    expect(imageFitPlacement(INTRINSIC, frame, { fit: "stretch" })).toEqual(frame);
  });

  it("centres a cover fit so both axes overflow evenly", () => {
    // 200×100 cover into 100×100 → 200×100, centred: 50 pt of horizontal overflow each side.
    expect(imageFitPlacement(INTRINSIC, frame, { fit: "cover" })).toEqual({
      x: 10 - 50,
      y: 20,
      width: 200,
      height: 100,
    });
  });

  it("pins the image edges at cropOffset ±1 and never exposes the frame", () => {
    const left = imageFitPlacement(INTRINSIC, frame, { fit: "cover", cropOffsetX: 1 });
    const right = imageFitPlacement(INTRINSIC, frame, { fit: "cover", cropOffsetX: -1 });
    // +1 pins the image's left edge to the frame's left edge; -1 pins its right edge.
    expect(left.x).toBe(frame.x);
    expect(right.x).toBe(frame.x - 100);
    expect(left.x + left.width).toBeGreaterThanOrEqual(frame.x + frame.width);
    expect(right.x).toBeLessThanOrEqual(frame.x);

    const up = imageFitPlacement(INTRINSIC, frame, { fit: "cover", cropOffsetY: 1 });
    const down = imageFitPlacement(INTRINSIC, frame, { fit: "cover", cropOffsetY: -1 });
    expect(up.y).toBe(frame.y);
    expect(down.y).toBe(frame.y);
  });

  it("zooms a cover fit by scale without moving the centre", () => {
    const placed = imageFitPlacement(INTRINSIC, frame, { fit: "cover", scale: 2 });
    expect(placed.width).toBe(400);
    expect(placed.height).toBe(200);
    expect(placed.x + placed.width / 2).toBeCloseTo(frame.x + frame.width / 2, 12);
    expect(placed.y + placed.height / 2).toBeCloseTo(frame.y + frame.height / 2, 12);
  });

  it("clamps an out-of-range crop offset instead of exposing the frame", () => {
    expect(imageFitPlacement(INTRINSIC, frame, { fit: "cover", cropOffsetX: 9 })).toEqual(
      imageFitPlacement(INTRINSIC, frame, { fit: "cover", cropOffsetX: 1 }),
    );
  });
});

describe("imageOverflow", () => {
  const frame = { x: 0, y: 0, width: 100, height: 100 };

  it("is zero for contain and grows with a cover zoom", () => {
    expect(imageOverflow(INTRINSIC, frame, { fit: "contain" })).toEqual({ x: 0, y: 0 });
    expect(imageOverflow(INTRINSIC, frame, { fit: "cover" })).toEqual({ x: 100, y: 0 });
    expect(imageOverflow(INTRINSIC, frame, { fit: "cover", scale: 2 })).toEqual({ x: 300, y: 100 });
  });
});

describe("crop drag arithmetic", () => {
  it("maps a normalised offset onto the allowed translation, both edges included", () => {
    expect(cropOffsetToPoint(0, 100)).toBe(-50);
    expect(cropOffsetToPoint(1, 100)).toBe(0);
    expect(cropOffsetToPoint(-1, 100)).toBe(-100);
    expect(cropOffsetToPoint(0.5, 100)).toBe(-25);
    expect(cropOffsetToPoint(0, 0)).toBe(0);
  });

  it("turns a drag delta into an offset in -1..1", () => {
    // Dragging the image right by half its overflow moves the offset by +1.
    expect(panCropOffset(0, 50, 100)).toBeCloseTo(1, 12);
    expect(panCropOffset(0, -50, 100)).toBeCloseTo(-1, 12);
    expect(panCropOffset(0, 10, 100)).toBeCloseTo(0.2, 12);
    // A drag past the edge clamps rather than running away.
    expect(panCropOffset(0, 400, 100)).toBe(1);
    expect(panCropOffset(0.9, 400, 100)).toBe(1);
    expect(panCropOffset(0, Number.NaN, 100)).toBe(0);
    // No overflow means nothing to pan: the offset stays where it was, clamped.
    expect(panCropOffset(0.4, 80, 0)).toBe(0.4);
  });

  it("exposes the same arithmetic as cropOffsetFromDrag", () => {
    expect(cropOffsetFromDrag(0.2, 30, 120)).toBeCloseTo(panCropOffset(0.2, 30, 120), 12);
    expect(cropOffsetFromDrag(0, 1e6, 50)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

describe("SetImageCrop", () => {
  it("stores offsets, including the exact -1 and 1 boundaries", () => {
    const doc = imageDoc();
    const { document } = applyCommand(doc, {
      type: "SetImageCrop",
      pageId: "page-1",
      objectId: "photo",
      cropOffsetX: 1,
      cropOffsetY: -1,
    });
    const image = imageObject(document);
    expect(image.cropOffsetX).toBe(1);
    expect(image.cropOffsetY).toBe(-1);
    // The input document is untouched.
    expect(imageObject(doc).cropOffsetX).toBe(0);
  });

  it("rejects an offset outside -1..1 or a non-finite one", () => {
    for (const value of [1.0001, -1.0001, 12, Number.NaN]) {
      expect(
        codeOf(() =>
          applyCommand(imageDoc(), {
            type: "SetImageCrop",
            pageId: "page-1",
            objectId: "photo",
            cropOffsetX: value,
            cropOffsetY: 0,
          }),
        ),
      ).toBe("invalid-image");
    }
  });

  it("resets the crop to centre on (0, 0)", () => {
    const cropped = applyCommand(imageDoc({ cropOffsetX: 0.8, cropOffsetY: -0.6 }), {
      type: "SetImageCrop",
      pageId: "page-1",
      objectId: "photo",
      cropOffsetX: 0,
      cropOffsetY: 0,
    }).document;
    const image = imageObject(cropped);
    expect(image.cropOffsetX).toBe(0);
    expect(image.cropOffsetY).toBe(0);
  });

  it("refuses a non-image object and an unknown object", () => {
    const doc = parseDocument({
      ...imageDoc(),
      pages: [
        {
          id: "page-1",
          objects: [
            { id: "box", type: "shape", x: 0, y: 0, width: 10, height: 10, shapeKind: "rect" },
          ],
        },
      ],
    });
    expect(
      codeOf(() =>
        applyCommand(doc, {
          type: "SetImageCrop",
          pageId: "page-1",
          objectId: "box",
          cropOffsetX: 0,
          cropOffsetY: 0,
        }),
      ),
    ).toBe("not-image-frame");
    expect(
      codeOf(() =>
        applyCommand(imageDoc(), {
          type: "SetImageCrop",
          pageId: "page-1",
          objectId: "nope",
          cropOffsetX: 0,
          cropOffsetY: 0,
        }),
      ),
    ).toBe("missing-object");
  });
});

describe("SetImageFit", () => {
  it("changes the fit and leaves the scale alone when it is omitted", () => {
    const doc = imageDoc({ scale: 1.4 });
    const { document } = applyCommand(doc, {
      type: "SetImageFit",
      pageId: "page-1",
      objectId: "photo",
      fit: "cover",
    });
    const image = imageObject(document);
    expect(image.fit).toBe("cover");
    expect(image.scale).toBe(1.4);
  });

  it("accepts a scale of exactly 1 and above, and rejects anything lower", () => {
    const atMin = applyCommand(imageDoc(), {
      type: "SetImageFit",
      pageId: "page-1",
      objectId: "photo",
      fit: "cover",
      scale: 1,
    }).document;
    expect(imageObject(atMin).scale).toBe(1);

    for (const scale of [0.999, 0, -1, Number.NaN]) {
      expect(
        codeOf(() =>
          applyCommand(imageDoc(), {
            type: "SetImageFit",
            pageId: "page-1",
            objectId: "photo",
            fit: "cover",
            scale,
          }),
        ),
      ).toBe("invalid-image");
    }
  });

  it("rejects an unknown fit mode", () => {
    expect(
      codeOf(() =>
        applyCommand(imageDoc(), {
          type: "SetImageFit",
          pageId: "page-1",
          objectId: "photo",
          fit: "squish" as never,
        }),
      ),
    ).toBe("invalid-image");
  });
});

describe("ReplaceImageAsset", () => {
  it("records the new asset metadata and points the frame at it", () => {
    const asset = {
      id: "img2",
      filename: "new.png",
      mimeType: "image/png" as const,
      widthPx: 10,
      heightPx: 20,
      sha256: "b".repeat(64),
    };
    const { document } = applyCommand(imageDoc(), {
      type: "ReplaceImageAsset",
      pageId: "page-1",
      objectId: "photo",
      asset,
    });
    expect(document.assets.img2).toEqual(asset);
    expect(imageObject(document).assetId).toBe("img2");
    // Geometry, fit and crop are untouched by a replacement.
    expect(imageObject(document).width).toBe(100);
    expect(imageObject(document).fit).toBe("contain");
  });

  it("rejects malformed asset metadata", () => {
    expect(
      codeOf(() =>
        applyCommand(imageDoc(), {
          type: "ReplaceImageAsset",
          pageId: "page-1",
          objectId: "photo",
          asset: { id: "img2", filename: "x.png", mimeType: "image/gif", sha256: "short" } as never,
        }),
      ),
    ).toBe("invalid-image");
  });

  it("refits the frame to a clean cover when the replacement asks for it (#273)", () => {
    const { document } = applyCommand(
      imageDoc({ fit: "contain", cropOffsetX: 0.8, cropOffsetY: -0.6, scale: 2.5 }),
      {
        type: "ReplaceImageAsset",
        pageId: "page-1",
        objectId: "photo",
        asset: NEW_ASSET,
        refit: true,
      },
    );
    const object = imageObject(document);
    expect(object.assetId).toBe("img2");
    // A new photo arrives with its own subject in the middle: panning the old photo's crop onto it
    // would frame the wrong part of the new image, so a refit centres it and covers the frame.
    expect(object.fit).toBe("cover");
    expect(object.cropOffsetX).toBe(0);
    expect(object.cropOffsetY).toBe(0);
    expect(object.scale).toBe(1);
    // Geometry and stacking are the point of an in-place replacement.
    expect(object.x).toBe(100);
    expect(object.y).toBe(200);
    expect(object.width).toBe(100);
  });

  it("undo restores the previous asset and the crop it was framed with (#273)", () => {
    const cropped = imageDoc({ fit: "cover", cropOffsetX: 0.35, cropOffsetY: -0.2, scale: 1.75 });
    const before = JSON.parse(JSON.stringify(cropped)) as Document;
    const store = new DocumentStore({ initialDocument: cropped, now: () => 0 });
    store.execute({
      type: "ReplaceImageAsset",
      pageId: "page-1",
      objectId: "photo",
      asset: NEW_ASSET,
      refit: true,
    });
    const replaced = imageObject(store.getDocument());
    expect(replaced.assetId).toBe("img2");
    expect(replaced.cropOffsetX).toBe(0);

    // ONE undo step: the frame points back at img1 *and* its pan/zoom come back, so crop mode can
    // continue on the photo the user was actually cropping.
    expect(store.undo()).toEqual(before);
    const restored = imageObject(store.getDocument());
    expect(restored.assetId).toBe("img1");
    expect(restored.fit).toBe("cover");
    expect(restored.cropOffsetX).toBe(0.35);
    expect(restored.cropOffsetY).toBe(-0.2);
    expect(restored.scale).toBe(1.75);
    expect(store.canUndo).toBe(false);
  });
});
