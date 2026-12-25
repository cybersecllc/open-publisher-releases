/**
 * Fold/panel labels (#224) are editor chrome and must not reach the exported PDF.
 *
 * The labels are template metadata (`Page.panelLabels`), not page objects, so `@opub/layout` never
 * lays them out and `@opub/pdf` — which paints only a `LayoutResult` — cannot draw them. That claim
 * is about the *artifact*, so this test exports the two folded templates through the real exporter
 * with the real bundled fonts, then reads the bytes back with an independent reader (pdfjs-dist,
 * the harness `render.test.ts` and `continued-notice.test.ts` already use) and asserts:
 *
 *   1. no label string is a text item of any page, compared exactly (so the flap's own prose "ask at
 *      the front desk" cannot mask or fake a "Front Cover" label), and
 *   2. the real template content *is* there — a test that found an empty PDF would otherwise pass
 *      the absence check for the wrong reason.
 *
 * No rasteriser is involved: pixel guards need `@napi-rs/canvas`, which this assertion does not.
 */
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { exportToPdf } from "@opub/pdf";
import type { FontRegistry } from "@opub/templates";
import { buildGreetingCard, buildTriFoldBrochure } from "@opub/templates";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** Extracted text items of every page of `bytes`, one array per page. */
async function textItemsByPage(bytes: Uint8Array): Promise<string[][]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const pages: string[][] = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      pages.push(
        content.items.flatMap((item) => ("str" in item && item.str.length > 0 ? [item.str] : [])),
      );
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/** Every text item of every page, trimmed and lower-cased for the exact-match comparison. */
function normalisedItems(pages: readonly string[][]): string[] {
  return pages.flatMap((items) => items.map((item) => item.trim().toLowerCase()));
}

function labelsOf(doc: Document): string[] {
  return doc.pages.flatMap((page) => page.panelLabels);
}

async function exportTemplate(doc: Document, registry: FontRegistry): Promise<Uint8Array> {
  return exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
}

describe("fold/panel labels never reach the PDF", () => {
  let registry: FontRegistry;
  let brochure: Document;
  let card: Document;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    brochure = parseDocument(buildTriFoldBrochure());
    card = parseDocument(buildGreetingCard());
  });

  it("exports the brochure's two sides with no panel label as text", async () => {
    const labels = labelsOf(brochure);
    expect(labels).toEqual(["Inside Flap", "Back Panel", "Front Cover"]);

    const bytes = await exportTemplate(brochure, registry);
    const pages = await textItemsByPage(bytes);
    expect(pages).toHaveLength(2);

    const items = normalisedItems(pages);
    for (const label of labels) {
      expect(items).not.toContain(label.toLowerCase());
    }
    // The pages carry real content, so the absence above is not an empty document.
    expect(pages[0]?.join(" ").toLowerCase()).toContain("autumn open studio");
    expect(pages[1]?.join(" ").toLowerCase()).toContain("see the work being made");
  });

  it("exports the greeting card with no Back/Front panel label as text", async () => {
    const labels = labelsOf(card);
    expect(labels).toEqual(["Back", "Front"]);

    const bytes = await exportTemplate(card, registry);
    const pages = await textItemsByPage(bytes);
    expect(pages).toHaveLength(2);

    const items = normalisedItems(pages);
    for (const label of labels) {
      expect(items).not.toContain(label.toLowerCase());
    }
    expect(pages[0]?.join(" ").toLowerCase()).toContain("thank you");
    expect(pages[1]?.join(" ").toLowerCase()).toContain("dear sam and ada");
  });

  it("writes the same bytes with the labels present as without them (they are inert metadata)", async () => {
    const stripped = parseDocument({
      ...buildTriFoldBrochure(),
      pages: (buildTriFoldBrochure().pages ?? []).map((page) => ({ ...page, panelLabels: [] })),
    });
    const withLabels = parseDocument(buildTriFoldBrochure());

    const [a, b] = await Promise.all([
      exportTemplate(withLabels, registry),
      exportTemplate(stripped, registry),
    ]);
    // Deterministic exporter: identical content streams byte for byte, so a label cannot have
    // influenced one glyph — only the PDF's own metadata could differ, and pdf-lib writes none here.
    expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);
  });
});
