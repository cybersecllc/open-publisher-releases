/**
 * Placed PDF artwork (#492) at the exporter: a PDF asset page is embedded as a vector Form XObject
 * and painted with `Do`, never rasterised.
 *
 * Assertions read the produced PDF back with an independent reader (`pdf-lib`): the page's
 * `/Resources /XObject` dictionary must hold a `/Subtype /Form` entry and no `/Subtype /Image`
 * entry, which is what separates vector placement from a flattening renderer.
 */
import { createHash } from "node:crypto";

import type { PDFNumber } from "pdf-lib";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
  rgb,
} from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type PageObjectInput } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

let registry: FontRegistry;
beforeAll(async () => {
  registry = await loadTestRegistry();
});

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** A two-page source PDF: page 1 is 300×200 pt, page 2 is 400×400 pt. */
async function sourcePdf(): Promise<Uint8Array> {
  const source = await PDFDocument.create();
  const first = source.addPage([300, 200]);
  first.drawRectangle({ x: 10, y: 10, width: 200, height: 100, color: rgb(1, 0, 0) });
  const second = source.addPage([400, 400]);
  second.drawRectangle({ x: 20, y: 20, width: 300, height: 300, color: rgb(0, 0, 1) });
  return source.save();
}

function pdfAsset(overrides: Partial<AssetEntry> = {}): AssetEntry {
  return {
    id: "art",
    filename: "artwork.pdf",
    mimeType: "application/pdf",
    widthPx: 300,
    heightPx: 200,
    pdfPageCount: 2,
    sha256: "a".repeat(64),
    ...overrides,
  };
}

interface DocSpec {
  readonly objects: readonly PageObjectInput[];
  readonly assets?: Record<string, AssetEntry>;
}

function makeDoc(spec: DocSpec): ReturnType<typeof parseDocument> {
  return parseDocument({
    schemaVersion: 1,
    id: "placed-pdf-doc",
    title: "Placed PDF",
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
    assets: spec.assets ?? {},
  });
}

function imageObject(overrides: Record<string, unknown> = {}): PageObjectInput {
  return {
    id: "art-frame",
    type: "image",
    x: 100,
    y: 200,
    width: 150,
    height: 100,
    assetId: "art",
    fit: "stretch",
    ...overrides,
  } as PageObjectInput;
}

/** The page's `/Resources /XObject` entries, resolved to their dictionaries. */
function xObjectDicts(pdf: PDFDocument, pageIndex = 0): PDFDict[] {
  const resources = pdf.getPage(pageIndex).node.Resources();
  const xobjects = resources?.lookup(PDFName.of("XObject"), PDFDict);
  if (!(xobjects instanceof PDFDict)) return [];
  return xobjects
    .keys()
    .map((name) => {
      const value = xobjects.get(name as PDFName);
      const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
      if (resolved instanceof PDFRawStream) return resolved.dict;
      return resolved instanceof PDFDict ? resolved : undefined;
    })
    .filter((dict): dict is PDFDict => dict !== undefined);
}

function subtypes(dicts: readonly PDFDict[]): string[] {
  return dicts.map((dict) => {
    const value = dict.lookup(PDFName.of("Subtype"));
    return value instanceof PDFName ? value.decodeText() : "";
  });
}

/** The page's `/Resources /XObject` key names, without the leading slash. */
function xObjectNames(pdf: PDFDocument, pageIndex = 0): string[] {
  const resources = pdf.getPage(pageIndex).node.Resources();
  const xobjects = resources?.lookup(PDFName.of("XObject"), PDFDict);
  if (!(xobjects instanceof PDFDict)) return [];
  return xobjects.keys().map((name) => name.decodeText());
}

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

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("placed PDF assets — vector embedding", () => {
  it("embeds the page as a Form XObject and draws no Image XObject", async () => {
    const doc = makeDoc({ objects: [imageObject()], assets: { art: pdfAsset() } });
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      images: { art: await sourcePdf() },
    });
    const pdf = await PDFDocument.load(bytes);

    const dicts = xObjectDicts(pdf);
    expect(dicts.length).toBeGreaterThan(0);
    const kinds = subtypes(dicts);
    expect(kinds).toContain("Form");
    expect(kinds).not.toContain("Image");
    expect(kinds.every((kind) => kind === "Form")).toBe(true);

    // The placement is a `Do` on the Form under a scale/translate matrix, not a raster `Do` on an
    // image after a decode.
    const content = contentStream(pdf);
    // Exactly one XObject invocation, and it targets a declared Form: the placement is a `Do` on
    // the embedded page, not a raster image decode. pdf-lib names the wrapper itself (and puts a
    // hyphen in it), so the check resolves the invoked name against the page's own XObject
    // dictionary rather than hardcoding pdf-lib's spelling.
    const invoked = [...content.matchAll(/\/([A-Za-z0-9_-]+)\s+Do\b/g)].map((match) => match[1]!);
    expect(invoked).toHaveLength(1);
    expect(xObjectNames(pdf)).toContain(invoked[0]);
    // `imageObject()` sits at (100, 200); on a 792 pt page the single y-flip in `coords.ts` puts
    // the placement's origin at 492. The scale itself comes from the frame's `placed` rect, so this
    // asserts the flip and the frame origin, not a number the fit could legitimately change.
    expect(content).toContain("1 0 0 1 100 492 cm");
  });

  it("places the requested page, not always page 1", async () => {
    const doc = makeDoc({
      objects: [imageObject({ pdfPageIndex: 1 })],
      assets: { art: pdfAsset() },
    });
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      images: { art: await sourcePdf() },
    });
    const pdf = await PDFDocument.load(bytes);
    const [form] = xObjectDicts(pdf);
    // Page 2 of the source is 400×400 pt: the Form XObject keeps that MediaBox as its BBox.
    const bbox = form!.lookup(PDFName.of("BBox"));
    expect(bbox).toBeInstanceOf(PDFArray);
    const values = (bbox as PDFArray).asArray().map((value) => (value as PDFNumber).asNumber());
    expect(values).toEqual([0, 0, 400, 400]);
  });

  it("embeds each requested page once — two frames on one page share the Form", async () => {
    const doc = makeDoc({
      objects: [imageObject({ id: "a", x: 10, y: 10 }), imageObject({ id: "b", x: 200, y: 10 })],
      assets: { art: pdfAsset() },
    });
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      images: { art: await sourcePdf() },
    });
    const pdf = await PDFDocument.load(bytes);
    // pdf-lib allocates a fresh XObject key per `drawPage` call, so two paints give two keys — but
    // both wrappers must describe the SAME source page: one parse of the asset, painted twice.
    const dicts = xObjectDicts(pdf);
    expect(dicts).toHaveLength(2);
    const bboxes = dicts.map((dict) =>
      JSON.stringify(
        (dict.lookup(PDFName.of("BBox"), PDFArray) as PDFArray)
          .asArray()
          .map((value) => (value as PDFNumber).asNumber()),
      ),
    );
    expect(new Set(bboxes).size).toBe(1);
    const content = contentStream(pdf);
    expect(content.match(/ Do$/gm)?.length ?? 0).toBe(2);
  });

  it("is deterministic: the same source page exports byte-identically", async () => {
    const doc = makeDoc({ objects: [imageObject()], assets: { art: pdfAsset() } });
    const layout = layoutDocument(doc, registry);
    const source = await sourcePdf();
    const first = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images: { art: source } });
    const second = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images: { art: source } });
    expect(sha256(second)).toBe(sha256(first));
  });

  it("refuses a frame that names a page the asset never embedded", async () => {
    // Page index 2 exists on the frame but the source PDF has two pages, and the exporter embeds
    // only the pages some frame names: pdf-lib refuses the out-of-range index before painting.
    const doc = makeDoc({
      objects: [imageObject({ pdfPageIndex: 2 })],
      assets: { art: pdfAsset() },
    });
    await expect(
      exportToPdf(doc, layoutDocument(doc, registry), {
        ...FONT_OPTIONS,
        images: { art: await sourcePdf() },
      }),
    ).rejects.toThrow();
  });

  it("needs the asset's bytes like any other image", async () => {
    const doc = makeDoc({ objects: [imageObject()], assets: { art: pdfAsset() } });
    await expect(exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS)).rejects.toThrow(
      /needs image bytes for asset "art"/,
    );
  });
});
