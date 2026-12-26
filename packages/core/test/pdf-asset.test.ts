import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertPdfAssetBytes,
  deserializeOpub,
  hasPdfSignature,
  MAX_PDF_ASSET_BYTES,
  OpubError,
  parseDocument,
  pdfPageIndexOf,
  serializeOpub,
  validateDocument,
  type Document,
} from "@opub/core";

/**
 * Placed PDF artwork (#492) at the model layer: the schema fields that name a PDF page, the
 * relational rules in `validateDocument`, and the container checks that keep a non-PDF or oversized
 * "PDF" out of a `.opub`.
 */

const PDF_ENTRY = {
  id: "pdf-1",
  filename: "artwork.pdf",
  mimeType: "application/pdf",
  widthPx: 612,
  heightPx: 792,
  sha256: "a".repeat(64),
};

const PNG_ENTRY = {
  id: "png-1",
  filename: "photo.png",
  mimeType: "image/png",
  widthPx: 100,
  heightPx: 100,
  sha256: "b".repeat(64),
};

function imageFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "frame-1",
    type: "image",
    x: 20,
    y: 30,
    width: 180,
    height: 120,
    assetId: "pdf-1",
    ...overrides,
  };
}

function docWith(assets: Record<string, unknown>, objects: unknown[]): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "doc-pdf",
    title: "PDF artwork",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    assets,
    pages: [{ id: "page-1", objects }],
  };
}

function parsed(assets: Record<string, unknown>, objects: unknown[]): Document {
  return parseDocument(docWith(assets, objects));
}

function codes(doc: Document): string[] {
  return validateDocument(doc).map((violation) => violation.code);
}

describe("placed PDF assets — schema", () => {
  it("accepts application/pdf with a page count and a placed page index", () => {
    const doc = parsed({ "pdf-1": PDF_ENTRY }, [imageFrame({ pdfPageIndex: 2 })]);
    const asset = doc.assets["pdf-1"]!;
    expect(asset.mimeType).toBe("application/pdf");
    expect(asset.pdfPageCount).toBeUndefined();
    expect(asset.widthPx).toBe(612);
    expect(asset.heightPx).toBe(792);
    const frame = doc.pages[0]!.objects[0]!;
    expect(frame.type).toBe("image");
    if (frame.type !== "image") throw new Error("expected an image frame");
    expect(frame.pdfPageIndex).toBe(2);
  });

  it("keeps pdfPageIndex absent when it is not written (old documents parse unchanged)", () => {
    const doc = parsed({ "pdf-1": PDF_ENTRY }, [imageFrame()]);
    const frame = doc.pages[0]!.objects[0]!;
    if (frame.type !== "image") throw new Error("expected an image frame");
    expect("pdfPageIndex" in frame).toBe(false);
    expect(pdfPageIndexOf(frame)).toBe(0);
  });

  it("refuses a negative or fractional pdfPageIndex and a non-positive pdfPageCount", () => {
    expect(() => parsed({ "pdf-1": PDF_ENTRY }, [imageFrame({ pdfPageIndex: -1 })])).toThrow();
    expect(() => parsed({ "pdf-1": PDF_ENTRY }, [imageFrame({ pdfPageIndex: 1.5 })])).toThrow();
    expect(() => parsed({ "pdf-1": { ...PDF_ENTRY, pdfPageCount: 0 } }, [imageFrame()])).toThrow();
    expect(() =>
      parsed({ "pdf-1": { ...PDF_ENTRY, pdfPageCount: 2.5 } }, [imageFrame()]),
    ).toThrow();
  });

  it("pdfPageIndexOf treats an absent index as page 1", () => {
    expect(pdfPageIndexOf({})).toBe(0);
    expect(pdfPageIndexOf({ pdfPageIndex: 0 })).toBe(0);
    expect(pdfPageIndexOf({ pdfPageIndex: 7 })).toBe(7);
  });
});

describe("placed PDF assets — invariants", () => {
  it("refuses pdfPageIndex on an asset that is not a PDF", () => {
    const doc = parsed({ "png-1": PNG_ENTRY }, [imageFrame({ assetId: "png-1", pdfPageIndex: 0 })]);
    const violations = validateDocument(doc);
    const violation = violations.find((v) => v.code === "pdf-page-index-not-pdf");
    expect(violation).toBeDefined();
    expect(violation!.path).toEqual(["pages", 0, "objects", 0, "pdfPageIndex"]);
    expect(violation!.message).toContain("png-1");
  });

  it("accepts an image frame with no pdfPageIndex on a non-PDF asset", () => {
    const doc = parsed({ "png-1": PNG_ENTRY }, [imageFrame({ assetId: "png-1" })]);
    expect(codes(doc)).not.toContain("pdf-page-index-not-pdf");
  });

  it("refuses a page index at or past the declared page count", () => {
    const assets = { "pdf-1": { ...PDF_ENTRY, pdfPageCount: 3 } };
    const outOfRange = validateDocument(parsed(assets, [imageFrame({ pdfPageIndex: 3 })])).find(
      (v) => v.code === "pdf-page-out-of-range",
    );
    expect(outOfRange).toBeDefined();
    expect(outOfRange!.path).toEqual(["pages", 0, "objects", 0, "pdfPageIndex"]);
    expect(outOfRange!.message).toContain("3 page");

    const farOut = validateDocument(parsed(assets, [imageFrame({ pdfPageIndex: 12 })])).find(
      (v) => v.code === "pdf-page-out-of-range",
    );
    expect(farOut).toBeDefined();
  });

  it("accepts every page index inside the declared count, including the last", () => {
    const assets = { "pdf-1": { ...PDF_ENTRY, pdfPageCount: 3 } };
    for (const index of [0, 1, 2]) {
      expect(codes(parsed(assets, [imageFrame({ pdfPageIndex: index })]))).not.toContain(
        "pdf-page-out-of-range",
      );
    }
  });

  it("does not range-check when the asset declares no page count", () => {
    expect(codes(parsed({ "pdf-1": PDF_ENTRY }, [imageFrame({ pdfPageIndex: 99 })]))).not.toContain(
      "pdf-page-out-of-range",
    );
  });

  it("validates a placed PDF page inside groups", () => {
    const group = {
      id: "group-1",
      type: "group",
      x: 0,
      y: 0,
      width: 200,
      height: 200,
      children: [imageFrame({ id: "frame-2", pdfPageIndex: 5 })],
    };
    const violations = validateDocument(
      parsed({ "pdf-1": { ...PDF_ENTRY, pdfPageCount: 2 } }, [group]),
    );
    const violation = violations.find((v) => v.code === "pdf-page-out-of-range");
    expect(violation).toBeDefined();
    expect(violation!.path).toEqual(["pages", 0, "objects", 0, "children", 0, "pdfPageIndex"]);
  });
});

describe("placed PDF assets — container checks", () => {
  const pdfBytes = (pad = 0): Uint8Array => {
    const bytes = new Uint8Array(8 + pad);
    bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]); // "%PDF-1.7"
    return bytes;
  };

  const pngBytes = (): Uint8Array =>
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it("recognises a %PDF- header and rejects anything else", () => {
    expect(hasPdfSignature(pdfBytes())).toBe(true);
    expect(hasPdfSignature(pngBytes())).toBe(false);
    expect(hasPdfSignature(new Uint8Array())).toBe(false);
  });

  it("still finds the header after up to a kilobyte of leading junk, not past it", () => {
    const withPreamble = new Uint8Array(64 + 8);
    withPreamble.set(pdfBytes(), 64);
    expect(hasPdfSignature(withPreamble)).toBe(true);

    const tooFar = new Uint8Array(2048 + 8);
    tooFar.set(pdfBytes(), 2048);
    expect(hasPdfSignature(tooFar)).toBe(false);
  });

  it("accepts real PDF bytes and refuses bytes that are not a PDF", () => {
    expect(() => assertPdfAssetBytes("pdf-1", pdfBytes(), "test")).not.toThrow();
    let caught: unknown;
    try {
      assertPdfAssetBytes("png-1", pngBytes(), "test");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpubError);
    expect((caught as OpubError).code).toBe("pdf-asset-invalid");
  });

  it("refuses bytes over MAX_PDF_ASSET_BYTES with the too-large code", () => {
    const oversized = pdfBytes(MAX_PDF_ASSET_BYTES);
    expect(oversized.length).toBe(MAX_PDF_ASSET_BYTES + 8);
    let caught: unknown;
    try {
      assertPdfAssetBytes("pdf-1", oversized, "test");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpubError);
    expect((caught as OpubError).code).toBe("pdf-asset-too-large");

    // Exactly at the limit is allowed: the check is "over", not "at or over".
    expect(() =>
      assertPdfAssetBytes("pdf-1", pdfBytes(MAX_PDF_ASSET_BYTES - 8), "test"),
    ).not.toThrow();
  });

  it("serializeOpub refuses a PDF asset whose bytes are not a PDF", () => {
    const doc = parseDocument(docWith({ "pdf-1": PDF_ENTRY }, [imageFrame()]));
    let caught: unknown;
    try {
      serializeOpub({ document: doc, assets: { "pdf-1": pngBytes() } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpubError);
    expect((caught as OpubError).code).toBe("pdf-asset-invalid");
  });

  it("round-trips a placed PDF page through serializeOpub and deserializeOpub", () => {
    const bytes = pdfBytes();
    const digest = createHash("sha256").update(bytes).digest("hex");
    const doc = parseDocument(
      docWith({ "pdf-1": { ...PDF_ENTRY, sha256: digest, pdfPageCount: 4 } }, [
        imageFrame({ pdfPageIndex: 3 }),
      ]),
    );
    const back = deserializeOpub(serializeOpub({ document: doc, assets: { "pdf-1": bytes } }));
    expect(back.document).toEqual(doc);
    const frame = back.document.pages[0]!.objects[0]!;
    if (frame.type !== "image") throw new Error("expected an image frame");
    expect(pdfPageIndexOf(frame)).toBe(3);
    expect(back.document.assets["pdf-1"]!.pdfPageCount).toBe(4);
  });
});
