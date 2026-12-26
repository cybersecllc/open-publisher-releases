/**
 * Structural and content tests for `exportToPdf`.
 *
 * These assert against the produced bytes and an independent reader (pdfjs-dist), never against
 * the exporter's internals: page count and MediaBox, deterministic bytes (SHA-256 over two exports
 * of the same input), extracted glyph text in reading order, the embedded face name, and the
 * bottom-left flip of the first baseline. `no-linebreak.test.ts` covers the parity guard.
 */
import { createHash } from "node:crypto";

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream,
} from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument } from "@opub/core";
import type { FontRegistry } from "@opub/templates";
import { layoutDocument, type LayoutResult } from "@opub/layout";

import { exportToPdf } from "../src/index.js";

import { letterDoc, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** The trailer id, as written by pdf-lib: `/ID [ <hex> <hex> ]`. */
const PDF_DOCUMENT_ID_RE = /\/ID \[ <([0-9a-f]+)> <([0-9a-f]+)> \]/;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface ExtractedTextItem {
  readonly str: string;
  readonly transform: readonly number[];
}

async function extractTextItems(bytes: Uint8Array, pageNumber = 1): Promise<ExtractedTextItem[]> {
  const task = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
  });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const out: ExtractedTextItem[] = [];
    for (const item of content.items) {
      if ("str" in item && item.str.length > 0) {
        out.push({ str: item.str, transform: [...item.transform] });
      }
    }
    return out;
  } finally {
    await task.destroy();
  }
}

/** Decoded content stream of one page, as the PDF operators the exporter wrote. */
function contentStream(pdf: PDFDocument, pageIndex = 0): string {
  const contents = pdf.getPage(pageIndex).node.Contents();
  if (contents === undefined) return "";
  const streams: PDFRawStream[] = [];
  const collect = (value: unknown): void => {
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (resolved instanceof PDFRawStream) streams.push(resolved);
  };
  if (contents instanceof PDFArray) contents.asArray().forEach(collect);
  else collect(contents);
  const decoder = new TextDecoder("latin1");
  return streams.map((stream) => decoder.decode(decodePDFRawStream(stream).decode())).join("\n");
}

describe("exportToPdf", () => {
  let registry: FontRegistry;
  let doc: ReturnType<typeof letterDoc>;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await (await import("./helpers.js")).loadTestRegistry();
    doc = letterDoc({
      paragraphs: [
        { id: "p1", text: "Hello" },
        { id: "p2", text: "World" },
      ],
      frame: { fillColor: "#ffeecc", strokeColor: "#112233", strokeWidthPt: 2 },
    });
    layout = layoutDocument(doc, registry);
  });

  it("writes one page per document page with the exact US Letter MediaBox", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getPage(0).getMediaBox()).toEqual({ x: 0, y: 0, width: 612, height: 792 });

    const multiPage = letterDoc({ paragraphs: [{ id: "p1", text: "Two" }], pageCount: 2 });
    const multiBytes = await exportToPdf(
      multiPage,
      layoutDocument(multiPage, registry),
      FONT_OPTIONS,
    );
    const multiPdf = await PDFDocument.load(multiBytes);
    expect(multiPdf.getPageCount()).toBe(2);
    for (const page of multiPdf.getPages()) {
      expect(page.getMediaBox()).toEqual({ x: 0, y: 0, width: 612, height: 792 });
    }
  });

  it("produces byte-identical output for the same input", async () => {
    const first = await exportToPdf(doc, layout, FONT_OPTIONS);
    const second = await exportToPdf(doc, layout, FONT_OPTIONS);
    expect(second).toEqual(first);
    expect(sha256(second)).toBe(sha256(first));

    // A freshly laid-out result is also byte-identical: layout determinism plus export
    // determinism means the whole pipeline is reproducible.
    const third = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    expect(sha256(third)).toBe(sha256(first));
  });

  it("stamps fixed dates and a fixed trailer id", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    // updateMetadata:false — pdf-lib's loader calls updateInfoDict() by default, which rewrites
    // ModDate with the current clock on the *loaded* copy. The bytes on disk carry our fixed date.
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(pdf.getCreationDate()?.toISOString()).toBe("2000-01-01T00:00:00.000Z");
    expect(pdf.getModificationDate()?.toISOString()).toBe("2000-01-01T00:00:00.000Z");

    const latin1 = new TextDecoder("latin1").decode(bytes);
    const id = PDF_DOCUMENT_ID_RE;
    expect(latin1).toMatch(id);
    const match = id.exec(latin1);
    expect(match?.[1]).toBe(match?.[2]);
  });

  it("extracts the expected strings in reading order", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const items = await extractTextItems(bytes);
    expect(items.map((item) => item.str)).toEqual(["Hello", "World"]);
  });

  it("places glyphs on the flipped baseline", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const items = await extractTextItems(bytes);
    const expected = layout.frames[0]?.lines.map((line) => 792 - line.baselineY) ?? [];

    expect(items).toHaveLength(expected.length);
    items.forEach((item, index) => {
      expect(item.transform[5]).toBeCloseTo(expected[index] as number, 4);
    });
  });

  it("emits the authored point size for a soft-hyphenated word", async () => {
    // U+00AD is a zero-width break opportunity: the breaker drops it, so the run text is
    // "supercalifragilistic" and its advance is the plain string's. An exporter that recovers the
    // size from `widthPt` instead of carrying `fontSizePt` divides a hyphenated measurement by a
    // plain one and emits 12.913 — or 11.999999… from float noise — instead of the authored 12.
    const softHyphenDoc = letterDoc({
      paragraphs: [{ id: "shy", text: "super\u00ADcalifragilistic", fontSizePt: 12 }],
    });
    const softLayout = layoutDocument(softHyphenDoc, registry);
    const runs = softLayout.frames.flatMap((frame) => frame.lines.flatMap((line) => line.runs));
    expect(runs.map((run) => run.text)).toEqual(["supercalifragilistic"]);

    const bytes = await exportToPdf(softHyphenDoc, softLayout, FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    // pdf-lib tags the resource `/<PostScriptName>-<digits>`; the size is what the contract pins.
    const sizes = [...content.matchAll(/\/[^\s/]+ ([\d.]+) Tf/g)].map((match) => match[1]);
    expect(sizes).toEqual(["12"]);
    expect(content).toContain(" 12 Tf");
    expect(content).not.toContain("12.913");
    expect(content).not.toMatch(/11\.9{3,}/);
  });

  it("embeds a subset of the measured face", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);
    const fonts = pdf.getPage(0).node.Resources()?.lookup(PDFName.of("Font"), PDFDict);
    expect(fonts).toBeInstanceOf(PDFDict);
    const entries = (fonts as PDFDict).keys().map((key) => {
      const value = (fonts as PDFDict).lookup(key);
      return value instanceof PDFRef ? pdf.context.lookup(value, PDFDict) : value;
    });
    const fontDict = entries.find((entry): entry is PDFDict => entry instanceof PDFDict);
    expect(fontDict).toBeInstanceOf(PDFDict);

    const baseName = (fontDict as PDFDict).lookup(PDFName.of("BaseFont"));
    expect(baseName).toBeInstanceOf(PDFName);
    expect((baseName as PDFName).decodeText()).toContain("Inter-Regular");

    // A pdf-lib + fontkit TrueType face is embedded as a Type0 font whose descendant CID font
    // carries the descriptor; a simple font carries it directly. Look in both places.
    const descendantsValue = (fontDict as PDFDict).lookup(PDFName.of("DescendantFonts"));
    let carrier = fontDict as PDFDict;
    if (descendantsValue !== undefined) {
      const resolved =
        descendantsValue instanceof PDFRef
          ? pdf.context.lookup(descendantsValue)
          : descendantsValue;
      const array = resolved as { get?: (index: number) => unknown; asArray?: () => unknown[] };
      const first = typeof array.asArray === "function" ? array.asArray()?.[0] : undefined;
      const firstResolved =
        first instanceof PDFRef ? pdf.context.lookup(first, PDFDict) : (first as unknown);
      if (firstResolved instanceof PDFDict) carrier = firstResolved;
    }

    // The descriptor carries the font program as FontFile2: a real embedded subset, not a
    // reference to a system font such as Helvetica.
    const descriptorValue = carrier.lookup(PDFName.of("FontDescriptor"));
    const descriptor =
      descriptorValue instanceof PDFRef
        ? pdf.context.lookup(descriptorValue, PDFDict)
        : descriptorValue;
    expect(descriptor).toBeInstanceOf(PDFDict);
    expect((descriptor as PDFDict).has(PDFName.of("FontFile2"))).toBe(true);
  });

  it("takes the bleed distance from the document when the option is absent", async () => {
    const bledDoc = parseDocument({
      schemaVersion: 1,
      id: "bled-doc",
      title: "Bled document",
      displayUnit: "pt",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        facingPages: false,
        margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
        bleedPt: 12,
        columns: { count: 1, gutterPt: 12 },
      },
      styles: { paragraph: {}, character: {} },
      stories: {
        s: {
          id: "s",
          paragraphs: [{ id: "p", lineHeight: 1.5, runs: [{ text: "Bleed", fontSizePt: 12 }] }],
        },
      },
      masterPages: {},
      pages: [
        {
          id: "pg0",
          objects: [
            { id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 648, storyId: "s" },
          ],
        },
      ],
      assets: {},
    });
    const bledLayout = layoutDocument(bledDoc, registry);

    // No `bleedPt` option: the document's 12 pt is the default, so the MediaBox grows by 24.
    const fromDocument = await exportToPdf(bledDoc, bledLayout, {
      ...FONT_OPTIONS,
      marks: { bleed: true },
    });
    const pdf = await PDFDocument.load(fromDocument, { updateMetadata: false });
    expect(pdf.getPage(0).getMediaBox()).toEqual({ x: 0, y: 0, width: 636, height: 816 });

    // An explicit option still overrides the document value.
    const overridden = await exportToPdf(bledDoc, bledLayout, {
      ...FONT_OPTIONS,
      bleedPt: 4,
      marks: { bleed: true },
    });
    const overriddenPdf = await PDFDocument.load(overridden, { updateMetadata: false });
    expect(overriddenPdf.getPage(0).getMediaBox()).toEqual({
      x: 0,
      y: 0,
      width: 620,
      height: 800,
    });
  });

  it("never mutates the document or the layout result", async () => {
    const docBefore = JSON.stringify(doc);
    const layoutBefore = JSON.stringify(layout);
    await exportToPdf(doc, layout, FONT_OPTIONS);
    expect(JSON.stringify(doc)).toBe(docBefore);
    expect(JSON.stringify(layout)).toBe(layoutBefore);
  });

  it("fails clearly when no font bytes are supplied", async () => {
    await expect(exportToPdf(doc, layout)).rejects.toThrow(
      /needs font bytes for "Inter-Regular.ttf"/,
    );
  });
});

describe("document metadata in the PDF (#494)", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await (await import("./helpers.js")).loadTestRegistry();
  });

  function docWith(metadata: Record<string, unknown> | undefined) {
    const base = letterDoc({ paragraphs: [{ id: "p1", text: "Hello" }] });
    return parseDocument(metadata === undefined ? { ...base } : { ...base, metadata });
  }

  it("writes authored metadata into the Info dictionary and /Lang on the catalog", async () => {
    const withMetadata = docWith({
      title: "Accessible report",
      author: "Ada Lovelace",
      subject: "Q4 finances",
      keywords: ["budget", "q4"],
      language: "en-GB",
    });
    const bytes = await exportToPdf(
      withMetadata,
      layoutDocument(withMetadata, registry),
      FONT_OPTIONS,
    );
    // updateMetadata:false — loading must not rewrite ModDate with the loader's clock.
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    expect(pdf.getTitle()).toBe("Accessible report");
    expect(pdf.getAuthor()).toBe("Ada Lovelace");
    expect(pdf.getSubject()).toBe("Q4 finances");
    expect(pdf.getKeywords()).toBe("budget q4");
    const lang = pdf.catalog.lookup(PDFName.of("Lang"));
    expect(lang).toBeInstanceOf(PDFString);
    expect((lang as PDFString).decodeText()).toBe("en-GB");

    // Byte-deterministic: metadata carries no wall clock, so two exports match exactly.
    const again = await exportToPdf(
      withMetadata,
      layoutDocument(withMetadata, registry),
      FONT_OPTIONS,
    );
    expect(sha256(again)).toBe(sha256(bytes));
    expect(pdf.getCreationDate()?.toISOString()).toBe("2000-01-01T00:00:00.000Z");
  });

  it("applies schema defaults when the metadata block is empty", async () => {
    const defaults = docWith({});
    const bytes = await exportToPdf(defaults, layoutDocument(defaults, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    // Empty metadata title falls back to the document title; empty author/subject are omitted.
    expect(pdf.getTitle()).toBe(defaults.title);
    expect(pdf.getAuthor()).toBeUndefined();
    expect(pdf.getSubject()).toBeUndefined();
    expect((pdf.catalog.lookup(PDFName.of("Lang")) as PDFString).decodeText()).toBe("en-US");
  });

  it("writes no /Lang when the document has no metadata", async () => {
    const plain = docWith(undefined);
    const bytes = await exportToPdf(plain, layoutDocument(plain, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    expect(pdf.getTitle()).toBe(plain.title);
    expect(pdf.catalog.get(PDFName.of("Lang"))).toBeUndefined();
  });
});
