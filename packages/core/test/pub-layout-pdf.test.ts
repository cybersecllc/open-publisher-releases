/**
 * Legacy `.pub` → `.opub` → layout → PDF round trip (#496).
 *
 * `packages/core/src/pubImport.test.ts` and `packages/core/test/pub-hardening.test.ts` stop at the
 * converted document: they prove the reader parses the container, decodes the record envelope and
 * returns a schema-valid `.opub`. Issue #496's acceptance criterion is stronger — the converted
 * document has to *lay out and export to PDF cleanly* — and nothing asserted that, so a conversion
 * that produced a document the layout engine could not place, or the exporter could not paint,
 * would have stayed green.
 *
 * This file runs that whole path against the shared synthetic `.pub` fixture
 * (`tests/fixtures/legacyPub.ts` — the same container the editor import tests upload), asked for its
 * raster variant: a US Letter page, a text frame holding one bold run, and one 2×2 PNG image. It
 * asserts:
 *
 *   1. the conversion's document passes `parseDocument` and `assertValidDocument`, and carries the
 *      text frame and the image asset (not just a page envelope);
 *   2. `layoutDocument` with the bundled registry places at least one non-empty line of text with
 *      finite, positive geometry, and the placed glyphs are the fixture's words;
 *   3. `exportToPdf` returns bytes that `pdf-lib` loads, with the document's page count;
 *   4. converting, laying out and exporting twice yields byte-identical PDFs.
 *
 * What it does not prove: that Microsoft Publisher's real container and record envelope look like
 * this fixture, and that a genuine `.pub` round-trips. That still needs a real sample file (an
 * operator item); this test pins the pipeline the converted document feeds into.
 *
 * The font files are read through `packages/pdf/test/helpers.ts`, the one place a test is allowed to
 * touch `node:fs` — the same registry the exporter's own tests use.
 */
import { PDFDocument } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { assertValidDocument, importPubToDocument, parseDocument } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import { exportToPdf } from "@opub/pdf";
import type { FontRegistry } from "@opub/templates";

import { legacyPubBytes } from "../../../tests/fixtures/legacyPub.js";

import { loadTestRegistry, readFontBinary } from "../../pdf/test/helpers.js";

const PARAGRAPH_TEXT = "Hello Publisher";

let registry: FontRegistry | undefined;

beforeAll(async () => {
  registry = await loadTestRegistry();
});

interface RoundTrip {
  readonly document: ReturnType<typeof importPubToDocument>["document"];
  readonly layout: LayoutResult;
  readonly pdf: Uint8Array;
}

/** Convert, lay out and export the shared synthetic `.pub`, asserting every intermediate result. */
async function roundTrip(): Promise<RoundTrip> {
  if (registry === undefined) throw new Error("fixture bug: the font registry is not loaded");
  const imported = importPubToDocument(legacyPubBytes({ includeImage: true }), {
    title: "Legacy .pub round trip",
  });

  // 1. The conversion result is a document, not a best-effort shell: re-parse and validate it the
  // way a caller opening the saved `.opub` would.
  const reparsed = parseDocument(imported.document);
  expect(() => assertValidDocument(reparsed)).not.toThrow();
  expect(imported.warnings).toEqual([]);

  const layout = layoutDocument(reparsed, registry);

  // 3. Paint it. The exporter needs the font bytes and the image bytes the importer extracted.
  const pdf = await exportToPdf(reparsed, layout, {
    loadFont: readFontBinary,
    images: imported.assets,
  });

  return { document: reparsed, layout, pdf };
}

describe("legacy .pub conversion output lays out and exports (#496)", () => {
  it("converts a page with a text frame and a raster image into a placed, paintable document", async () => {
    const { document, layout, pdf } = await roundTrip();

    // -- The converted document carries the constructs the fixture held ------------------------
    expect(document.pages).toHaveLength(1);
    const page = document.pages[0];
    expect(page?.objects.map((object) => object.type)).toEqual(["text", "image"]);

    const frame = page?.objects[0];
    expect(frame?.type).toBe("text");
    expect(frame !== undefined && frame.type === "text" ? frame.width : 0).toBe(468);

    const storyId = frame !== undefined && frame.type === "text" ? frame.storyId : "";
    const story = storyId === "" ? undefined : document.stories[storyId];
    expect(story?.paragraphs.map((paragraph) => paragraph.runs[0]?.text)).toEqual([PARAGRAPH_TEXT]);
    // The raster came across as an asset the exporter can embed, not a dropped image.
    expect(Object.keys(document.assets)).toHaveLength(1);

    // -- Layout: one frame, at least one non-empty line, finite positive geometry --------------
    expect(layout.frames).toHaveLength(1);
    const placed = layout.frames[0]!;
    expect(placed.pageIndex).toBe(0);
    expect(placed.lines.length).toBeGreaterThan(0);

    const filled = placed.lines.filter((line) => line.runs.length > 0);
    expect(filled.length).toBeGreaterThan(0);
    for (const line of placed.lines) {
      expect(Number.isFinite(line.x)).toBe(true);
      expect(Number.isFinite(line.baselineY)).toBe(true);
      expect(Number.isFinite(line.widthPt)).toBe(true);
      expect(line.widthPt).toBeGreaterThan(0);
      for (const run of line.runs) {
        expect(Number.isFinite(run.x)).toBe(true);
        expect(run.fontSizePt).toBeGreaterThan(0);
        expect(Number.isFinite(run.widthPt)).toBe(true);
      }
    }
    // The placed glyphs are the fixture's words: spaces are implied by `x`, so normalise the
    // implicit gaps back to single spaces before comparing.
    const placedText = filled
      .flatMap((line) => line.runs.map((run) => run.text))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    expect(placedText).toContain(PARAGRAPH_TEXT);

    // -- Export: real PDF bytes, one page ------------------------------------------------------
    expect(pdf.length).toBeGreaterThan(0);
    const loaded = await PDFDocument.load(pdf, { updateMetadata: false });
    expect(loaded.getPageCount()).toBe(document.pages.length);
    expect(loaded.getPageCount()).toBe(1);
  });

  it("is deterministic: the same .pub lays out and exports to identical bytes", async () => {
    const first = await roundTrip();
    const second = await roundTrip();

    expect(JSON.stringify(second.document)).toBe(JSON.stringify(first.document));
    expect(JSON.stringify(second.layout)).toBe(JSON.stringify(first.layout));
    expect(second.pdf.length).toBe(first.pdf.length);
    expect(second.pdf).toEqual(first.pdf);
  });
});
