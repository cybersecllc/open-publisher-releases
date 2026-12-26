/**
 * Image import hardening (issue #232): a picked image is untrusted input.
 *
 * `readImageAsset` must refuse anything larger than the upload cap before it reads the file into
 * memory and hashes it, so a dropped 2 GB file cannot stall the editor. The tests build `File`s in
 * Node (no DOM): only `name`, `type`, `size` and `arrayBuffer()` are touched by the import path.
 */
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { MAX_IMAGE_BYTES, readImageAsset } from "../apps/web/src/io/imageAsset.js";

describe("readImageAsset size cap", () => {
  it("rejects a file larger than the upload cap without reading it", async () => {
    let read = false;
    const oversized = new File([new Uint8Array(8)], "huge.png", { type: "image/png" });
    Object.defineProperty(oversized, "size", { value: MAX_IMAGE_BYTES + 1 });
    Object.defineProperty(oversized, "arrayBuffer", {
      value: async () => {
        read = true;
        return new ArrayBuffer(0);
      },
    });

    await expect(readImageAsset(oversized)).rejects.toThrow(/too large/i);
    await expect(readImageAsset(oversized)).rejects.toThrow(/25 MiB/);
    expect(read).toBe(false);
  });
});

/** A real 1×1 PNG, so acceptance tests exercise the same bytes an editor would import. */
const ONE_PIXEL_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function fileOf(bytes: Uint8Array, name: string, type = ""): File {
  return new File([bytes as BlobPart], name, { type });
}

describe("readImageAsset magic-byte check", () => {
  it("accepts a real PNG whose extension only says so", async () => {
    const { asset, bytes } = await readImageAsset(fileOf(ONE_PIXEL_PNG, "logo.png"));
    expect(asset.mimeType).toBe("image/png");
    expect(bytes).toEqual(ONE_PIXEL_PNG);
  });

  it("rejects a JPEG renamed .png instead of trusting the extension", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    await expect(readImageAsset(fileOf(jpeg, "cat.png", "image/png"))).rejects.toThrow(
      /does not match|not a valid/i,
    );
  });

  it("rejects arbitrary bytes declared image/png", async () => {
    const text = new TextEncoder().encode("<?php system($_GET['c']); ?>");
    await expect(readImageAsset(fileOf(text, "payload.png", "image/png"))).rejects.toThrow(
      /not a valid|does not match/i,
    );
  });

  it("rejects a truncated PNG signature", async () => {
    const truncated = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]);
    await expect(readImageAsset(fileOf(truncated, "cut.png", "image/png"))).rejects.toThrow(
      /not a valid|does not match/i,
    );
  });

  it("accepts a WebP container and reports its real type", async () => {
    const webp = new Uint8Array(16);
    webp.set(new TextEncoder().encode("RIFF"), 0);
    webp.set(new TextEncoder().encode("WEBP"), 8);
    const { asset } = await readImageAsset(fileOf(webp, "photo.webp", "image/webp"));
    expect(asset.mimeType).toBe("image/webp");
  });
});

function svgOf(body: string): Uint8Array {
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`,
  );
}

describe("readImageAsset SVG sanitising", () => {
  it("accepts an inert SVG", async () => {
    const { asset } = await readImageAsset(
      fileOf(svgOf("<rect width='5' height='5'/>"), "mark.svg"),
    );
    expect(asset.mimeType).toBe("image/svg+xml");
  });

  it("rejects an SVG containing a script element", async () => {
    await expect(
      readImageAsset(fileOf(svgOf("<script>alert(1)</script>"), "bad.svg", "image/svg+xml")),
    ).rejects.toThrow(/unsafe svg/i);
  });

  it("rejects an SVG containing foreignObject", async () => {
    await expect(
      readImageAsset(
        fileOf(
          svgOf("<foreignObject><body xmlns='http://www.w3.org/1999/xhtml'/></foreignObject>"),
          "bad.svg",
        ),
      ),
    ).rejects.toThrow(/unsafe svg/i);
  });
});

/**
 * A placed PDF is an artwork asset like any other (#492): the importer sniffs the `%PDF-` signature
 * rather than trusting the extension, records the page count so `validateDocument` can range-check
 * `pdfPageIndex`, and refuses a file that only claims to be a PDF.
 */
describe("readImageAsset PDF artwork", () => {
  it("accepts a real PDF, reports its type and page count, and omits pixel size", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([400, 400]);
    pdf.addPage([400, 400]);
    const bytes = new Uint8Array(await pdf.save());

    const { asset } = await readImageAsset(fileOf(bytes, "artwork.pdf"));
    expect(asset.mimeType).toBe("application/pdf");
    expect(asset.pdfPageCount).toBe(2);
    expect(asset.widthPx).toBeUndefined();
    expect(asset.heightPx).toBeUndefined();
  });

  it("rejects bytes that only claim to be a PDF", async () => {
    const text = new TextEncoder().encode("<?php system($_GET['c']); ?>");
    await expect(readImageAsset(fileOf(text, "payload.pdf", "application/pdf"))).rejects.toThrow(
      /not a valid|does not match/i,
    );
  });
});
