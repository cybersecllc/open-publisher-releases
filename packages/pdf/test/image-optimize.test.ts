/**
 * Export-time image downsampling (M9.2): the four promises the issue makes, each asserted against
 * the produced bytes rather than against the planner's return value.
 *
 *   1. a large high-resolution photo exports measurably smaller in compact mode;
 *   2. the same inputs export byte-identically twice (determinism);
 *   3. SVG assets pass through untouched — the whole file is bit-identical to an unoptimised run;
 *   4. the source bytes in `document.assets` are unchanged after the export.
 *
 * A transparent PNG is checked the same way as the SVG: JPEG cannot carry its alpha, so it must
 * come out lossless and byte-identical.
 *
 * `@napi-rs/canvas` is a devDependency of this package; it generates the photo fixture here and
 * backs `createNodeImageDownsampler`, which is the backend under test.
 */
import { createHash } from "node:crypto";

import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type PageObjectInput } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import {
  exportToPdf,
  planImageDownsample,
  readRasterInfo,
  type ImageDownsampler,
  type ImageOptimization,
} from "../src/index.js";
import { createNodeImageDownsampler } from "../src/imageOptimizeNode.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** The compact preset the dialog ships: 150 dpi at quality 80. */
const COMPACT: ImageOptimization = { maxDpi: 150, jpegQuality: 80 };

let registry: FontRegistry;

beforeAll(async () => {
  registry = await loadTestRegistry();
});

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/**
 * A 2400 x 1800 opaque photo: a deterministic gradient with banding, encoded as JPEG.
 *
 * JPEG, not PNG, on purpose. `@napi-rs/canvas` always writes PNG colour type 6 (RGBA) even for a
 * fully opaque canvas, so a PNG fixture would read back as "may be transparent" and correctly be
 * passed through. A phone photo arrives as JPEG anyway, which is the case this option targets.
 */
function photoJpeg(): Uint8Array {
  const width = 2400;
  const height = 1800;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  const gradient = context.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, "#1d3557");
  gradient.addColorStop(0.5, "#e63946");
  gradient.addColorStop(1, "#f1faee");
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  // Deterministic texture, so the JPEG is large and the downsample saving is realistic.
  for (let index = 0; index < 900; index += 1) {
    const x = (index * 137) % width;
    const y = (index * 271) % height;
    context.fillStyle = index % 2 === 0 ? "#ffffff" : "#111111";
    context.fillRect(x, y, 24, 24);
  }
  return new Uint8Array(canvas.encodeSync("jpeg", { quality: 92 }));
}

/** A 1200 x 900 PNG with a real alpha channel: large enough that an opaque copy would downsample. */
function transparentPng(): Uint8Array {
  const canvas = createCanvas(1200, 900);
  const context = canvas.getContext("2d");
  context.fillStyle = "rgba(20, 120, 200, 0.5)";
  context.fillRect(120, 120, 960, 660);
  return new Uint8Array(canvas.encodeSync("png"));
}

const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150">' +
    '<rect x="0" y="0" width="200" height="150" fill="#3366cc"/></svg>',
);

function assetEntry(
  id: string,
  mimeType: AssetEntry["mimeType"],
  widthPx: number,
  heightPx: number,
): AssetEntry {
  return { id, filename: `${id}.bin`, mimeType, widthPx, heightPx, sha256: "a".repeat(64) };
}

interface DocSpec {
  readonly assets: Record<string, AssetEntry>;
  readonly objects: readonly PageObjectInput[];
}

function makeDoc(spec: DocSpec): ReturnType<typeof parseDocument> {
  return parseDocument({
    schemaVersion: 1,
    id: "image-optimize-doc",
    title: "Image optimisation",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "pg0", objects: spec.objects }],
    assets: spec.assets,
  });
}

function imageFrame(assetId: string, width = 240, height = 180): PageObjectInput {
  return { id: `img-${assetId}`, type: "image", x: 40, y: 40, width, height, assetId };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The pixel dimensions of every image XObject written into `pdf`.
 *
 * `pdf-lib` wraps an image in `PDFImage` only while it is being embedded; a document read back from
 * bytes keeps it as a raw stream, so the size comes from the stream's `/Width` and `/Height` entries.
 */
function embeddedImageSizes(pdf: PDFDocument): { width: number; height: number }[] {
  const sizes: { width: number; height: number }[] = [];
  const imageName = PDFName.of("Image").asString();
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    const subtype = object.dict.get(PDFName.of("Subtype"));
    if (!(subtype instanceof PDFName) || subtype.asString() !== imageName) continue;
    const width = object.dict.lookup(PDFName.of("Width"));
    const height = object.dict.lookup(PDFName.of("Height"));
    if (width instanceof PDFNumber && height instanceof PDFNumber) {
      sizes.push({ width: width.asNumber(), height: height.asNumber() });
    }
  }
  return sizes;
}

/** Marks a downsampler as called, so "no optimisation happened" is proven, not assumed. */
function countingDownsampler(): ImageDownsampler & { readonly calls: () => number } {
  const node = createNodeImageDownsampler();
  let calls = 0;
  const wrapper: ImageDownsampler = async (task) => {
    calls += 1;
    return node(task);
  };
  return Object.assign(wrapper, { calls: () => calls });
}

// ---------------------------------------------------------------------------------------------
// Header reading and planning
// ---------------------------------------------------------------------------------------------

describe("readRasterInfo", () => {
  it("reads a JPEG's intrinsic size and sees no alpha on an opaque photo", () => {
    const info = readRasterInfo(photoJpeg(), "image/jpeg");
    expect(info).toEqual({ widthPx: 2400, heightPx: 1800, hasAlpha: false });
  });

  it("reports alpha for a transparent PNG", () => {
    const info = readRasterInfo(transparentPng(), "image/png");
    expect(info?.hasAlpha).toBe(true);
  });

  it("reads a JPEG's intrinsic size from its SOF header", () => {
    const canvas = createCanvas(320, 240);
    const context = canvas.getContext("2d");
    context.fillStyle = "#884422";
    context.fillRect(0, 0, 320, 240);
    const jpeg = new Uint8Array(canvas.encodeSync("jpeg", { quality: 70 }));
    expect(readRasterInfo(jpeg, "image/jpeg")).toEqual({
      widthPx: 320,
      heightPx: 240,
      hasAlpha: false,
    });
  });

  it("returns null for bytes that are not a raster header", () => {
    expect(readRasterInfo(SVG_BYTES, "image/png")).toBeNull();
    expect(readRasterInfo(SVG_BYTES, "image/svg+xml")).toBeNull();
  });
});

describe("planImageDownsample", () => {
  const info = { widthPx: 2400, heightPx: 1800, hasAlpha: false };

  it("caps the pixels at the placed size and the requested dpi", () => {
    // 240 pt = 10/3 in. At 150 dpi that is 500 px wide, 375 px tall.
    expect(planImageDownsample(info, { widthPt: 240, heightPt: 180 }, 150)).toEqual({
      widthPx: 500,
      heightPx: 375,
    });
    expect(planImageDownsample(info, { widthPt: 240, heightPt: 180 }, 300)).toEqual({
      widthPx: 1000,
      heightPx: 750,
    });
  });

  it("does nothing for an image that is already small enough", () => {
    expect(
      planImageDownsample(
        { widthPx: 100, heightPx: 75, hasAlpha: false },
        { widthPt: 240, heightPt: 180 },
        300,
      ),
    ).toBeNull();
  });

  it("does nothing for an asset that is never placed", () => {
    expect(planImageDownsample(info, undefined, 150)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------------------------

describe("exportToPdf with imageOptimization", () => {
  it("reduces the file size of a large photo without moving it", async () => {
    const photo = photoJpeg();
    const doc = makeDoc({
      assets: { photo: assetEntry("photo", "image/jpeg", 2400, 1800) },
      objects: [imageFrame("photo")],
    });
    const layout = layoutDocument(doc, registry);
    const images = { photo };

    const original = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images });
    const downsampler = countingDownsampler();
    const compact = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images,
      imageOptimization: COMPACT,
      downsampleImage: downsampler,
    });

    expect(downsampler.calls()).toBe(1);
    expect(compact.byteLength).toBeLessThan(original.byteLength / 2);

    const before = await PDFDocument.load(original);
    const after = await PDFDocument.load(compact);
    expect(after.getPageCount()).toBe(before.getPageCount());
    // Same MediaBox: the optimisation changes pixels, never page geometry.
    expect(after.getPage(0).getMediaBox()).toEqual(before.getPage(0).getMediaBox());
  });

  it("embeds the photo at the capped pixel size", async () => {
    const photo = photoJpeg();
    const doc = makeDoc({
      assets: { photo: assetEntry("photo", "image/jpeg", 2400, 1800) },
      objects: [imageFrame("photo")],
    });
    const layout = layoutDocument(doc, registry);
    const compact = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images: { photo },
      imageOptimization: COMPACT,
      downsampleImage: createNodeImageDownsampler(),
    });

    const parsed = await PDFDocument.load(compact);
    expect(embeddedImageSizes(parsed)).toEqual([{ width: 500, height: 375 }]);
  });

  it("is deterministic: the same inputs produce identical bytes", async () => {
    const photo = photoJpeg();
    const doc = makeDoc({
      assets: { photo: assetEntry("photo", "image/jpeg", 2400, 1800) },
      objects: [imageFrame("photo")],
    });
    const layout = layoutDocument(doc, registry);
    const options = {
      ...FONT_OPTIONS,
      images: { photo },
      imageOptimization: COMPACT,
      downsampleImage: createNodeImageDownsampler(),
    } as const;

    const first = await exportToPdf(doc, layout, options);
    const second = await exportToPdf(doc, layout, options);
    expect(sha256(second)).toBe(sha256(first));
  });

  it("passes SVG assets through, so the file is byte-identical to an unoptimised export", async () => {
    const doc = makeDoc({
      assets: { logo: assetEntry("logo", "image/svg+xml", 200, 150) },
      objects: [imageFrame("logo")],
    });
    const layout = layoutDocument(doc, registry);
    const images = { logo: SVG_BYTES };

    const original = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images });
    const downsampler = countingDownsampler();
    const compact = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images,
      imageOptimization: COMPACT,
      downsampleImage: downsampler,
    });

    expect(downsampler.calls()).toBe(0);
    expect(sha256(compact)).toBe(sha256(original));
  });

  it("passes a transparent PNG through losslessly", async () => {
    const png = transparentPng();
    const doc = makeDoc({
      assets: { badge: assetEntry("badge", "image/png", 1200, 900) },
      objects: [imageFrame("badge", 400, 300)],
    });
    const layout = layoutDocument(doc, registry);
    const images = { badge: png };

    const original = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images });
    const downsampler = countingDownsampler();
    const compact = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images,
      imageOptimization: COMPACT,
      downsampleImage: downsampler,
    });

    expect(downsampler.calls()).toBe(0);
    expect(sha256(compact)).toBe(sha256(original));
  });

  it("never mutates the source asset bytes", async () => {
    const photo = photoJpeg();
    const original = photo.slice();
    const doc = makeDoc({
      assets: { photo: assetEntry("photo", "image/jpeg", 2400, 1800) },
      objects: [imageFrame("photo")],
    });
    const layout = layoutDocument(doc, registry);

    await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images: { photo },
      imageOptimization: COMPACT,
      downsampleImage: createNodeImageDownsampler(),
    });

    expect(sha256(photo)).toBe(sha256(original));
    expect(doc.assets["photo"]?.sha256).toBe("a".repeat(64));
  });
});
