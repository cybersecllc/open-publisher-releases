/**
 * Structure-tag tests for the exporter (#494, M10.1c).
 *
 * These read the produced bytes back with pdf-lib — never the exporter's internals — and assert
 * the committed scope: catalog `/MarkInfo << /Marked true >>`, a `/StructTreeRoot` with a
 * `/Document` element, one `/P` per text block the layout placed, one `/Figure` (with `/Alt`) per
 * image that carries alt text, a `/ParentTree` that resolves each page's MCIDs, and a document with
 * no text or images that still exports and loads. Tagging is deliberately narrow: tables, lists and
 * headings are NOT represented, so nothing here claims PDF/UA conformance.
 */
import { createHash } from "node:crypto";

import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream,
  type PDFObject,
} from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";
import { textBlocks } from "../src/tags.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

const SWATCH_ASSET: AssetEntry = {
  id: "swatch",
  filename: "swatch.svg",
  mimeType: "image/svg+xml",
  widthPx: 10,
  heightPx: 10,
  sha256: "c".repeat(64),
};

const SWATCH_SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#1e88e5"/></svg>',
);

/** Options for the fixture with the SVG swatch; its bytes are needed to embed the image. */
const TAGGED_DOC_OPTIONS = { loadFont: readFontBinary, images: { swatch: SWATCH_SVG } } as const;

function baseDocument(overrides: {
  readonly pages: readonly { readonly id: string; readonly objects: readonly unknown[] }[];
  readonly assets?: Record<string, AssetEntry>;
}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-tags-doc",
    title: "Tagged PDF test",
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
    stories: {
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            lineHeight: 1.5,
            runs: [{ text: "First tagged paragraph", fontSizePt: 12 }],
          },
          {
            id: "p2",
            lineHeight: 1.5,
            runs: [{ text: "Second tagged paragraph", fontSizePt: 12 }],
          },
        ],
      },
    },
    masterPages: {},
    // The fixture's object lists are structurally valid `PageObjectInput`s; the schema validates
    // them, so the loose `unknown` above only keeps the helper small.
    pages: overrides.pages as never,
    assets: overrides.assets ?? {},
  });
}

/** Two paragraphs on page 1, one alt-text image on page 2. */
function taggedDoc(): Document {
  return baseDocument({
    pages: [
      {
        id: "pg0",
        objects: [{ id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 300, storyId: "s" }],
      },
      {
        id: "pg1",
        objects: [
          {
            id: "img0",
            type: "image",
            x: 72,
            y: 72,
            width: 120,
            height: 80,
            assetId: "swatch",
            fit: "stretch",
            altText: "A blue square",
          },
        ],
      },
    ],
    assets: { swatch: SWATCH_ASSET },
  });
}

/** One shape, no text and no images. */
function emptyContentDoc(): Document {
  return baseDocument({
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "rect0",
            type: "shape",
            shapeKind: "rect",
            x: 100,
            y: 100,
            width: 100,
            height: 50,
            fillColor: "#cccccc",
          },
        ],
      },
    ],
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function dictOf(pdf: PDFDocument, value: PDFObject | undefined): PDFDict {
  const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
  expect(resolved).toBeInstanceOf(PDFDict);
  return resolved as PDFDict;
}

function arrayOf(pdf: PDFDocument, value: PDFObject | undefined): PDFArray {
  const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
  expect(resolved).toBeInstanceOf(PDFArray);
  return resolved as PDFArray;
}

function nameOf(dict: PDFDict, key: string): string {
  const value = dict.lookup(PDFName.of(key));
  expect(value).toBeInstanceOf(PDFName);
  return (value as PDFName).decodeText();
}

interface StructureElement {
  readonly s: string;
  readonly mcid: number;
  readonly alt?: string;
}

/** The `Document` element's children, in the order they were registered. */
function documentChildren(pdf: PDFDocument): StructureElement[] {
  const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
  expect(nameOf(root, "Type")).toBe("StructTreeRoot");
  const documentRef = arrayOf(pdf, root.lookup(PDFName.of("K"))).get(0);
  const document = dictOf(pdf, documentRef);
  expect(nameOf(document, "S")).toBe("Document");
  const children = arrayOf(pdf, document.lookup(PDFName.of("K")));
  return children.asArray().map((childRef) => {
    const element = dictOf(pdf, childRef instanceof PDFRef ? childRef : undefined);
    const mcr = dictOf(pdf, arrayOf(pdf, element.lookup(PDFName.of("K"))).get(0));
    const mcid = (mcr.lookup(PDFName.of("MCID")) as PDFNumber).asNumber();
    const alt = element.lookup(PDFName.of("Alt"));
    return {
      s: nameOf(element, "S"),
      mcid,
      ...(alt instanceof PDFString ? { alt: alt.decodeText() } : {}),
    };
  });
}

/** Expected `P` blocks per page, straight from the layout result. */
function expectedParagraphBlocks(layout: LayoutResult): Map<number, number> {
  const counts = new Map<number, number>();
  for (const frame of layout.frames) {
    const blocks = textBlocks(frame.lines).filter((block) => block.lines.length > 0);
    if (blocks.length === 0) continue;
    counts.set(frame.pageIndex, (counts.get(frame.pageIndex) ?? 0) + blocks.length);
  }
  return counts;
}

/** Decoded content stream of one page, as the operator text the exporter wrote. */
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

describe("PDF structure tags (#494)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;
  let bytes: Uint8Array;
  let pdf: PDFDocument;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = taggedDoc();
    layout = layoutDocument(doc, registry);
    bytes = await exportToPdf(doc, layout, TAGGED_DOC_OPTIONS);
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  }, 60_000);

  it("marks the catalog and writes a StructTreeRoot", () => {
    const markInfo = dictOf(pdf, pdf.catalog.lookup(PDFName.of("MarkInfo")));
    const marked = markInfo.lookup(PDFName.of("Marked"));
    expect(marked).toBeInstanceOf(PDFBool);
    expect((marked as PDFBool).asBoolean()).toBe(true);

    const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
    expect(nameOf(root, "Type")).toBe("StructTreeRoot");
    // `lookup()` dereferences, so the ref check has to read the raw entry: the number tree must be
    // its own indirect object, not inlined into the StructTreeRoot.
    expect(root.get(PDFName.of("ParentTree"))).toBeInstanceOf(PDFRef);
    expect((root.lookup(PDFName.of("ParentTreeNextKey")) as PDFNumber).asNumber()).toBe(
      doc.pages.length,
    );
  });

  it("writes one P element per text block the layout placed", () => {
    const elements = documentChildren(pdf);
    const expected = expectedParagraphBlocks(layout);
    expect(expected.get(0)).toBe(2);

    const paragraphs = elements.filter((element) => element.s === "P");
    expect(paragraphs).toHaveLength(2);
    // MCIDs are page-local and dense, in paint order: the two blocks on page 1 are 0 and 1.
    expect(paragraphs.map((element) => element.mcid)).toEqual([0, 1]);
  });

  it("wraps each text block in a BDC/EMC marked-content sequence with its MCID", () => {
    const content = contentStream(pdf, 0);
    expect(content).toMatch(/\/P << \/MCID 0 >> BDC/);
    expect(content).toMatch(/\/P << \/MCID 1 >> BDC/);
    // BDC and EMC balance, so no sequence is left open.
    expect(content.match(/\bBDC\b/g)).toHaveLength(2);
    expect(content.match(/\bEMC\b/g)).toHaveLength(2);
  });

  it("writes a Figure element carrying the image's alt text", () => {
    const elements = documentChildren(pdf);
    const figures = elements.filter((element) => element.s === "Figure");
    expect(figures).toHaveLength(1);
    expect(figures[0]).toEqual({ s: "Figure", mcid: 0, alt: "A blue square" });

    const content = contentStream(pdf, 1);
    expect(content).toMatch(/\/Figure << \/MCID 0 \/Alt \(A blue square\) >> BDC/);
    expect(content).toContain("EMC");
  });

  it("maps each page's MCIDs through /ParentTree and /StructParents", () => {
    const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
    const parentTree = dictOf(pdf, root.lookup(PDFName.of("ParentTree")));
    const nums = arrayOf(pdf, parentTree.lookup(PDFName.of("Nums")));

    const byPage = new Map<number, PDFArray>();
    for (let index = 0; index < nums.size(); index += 2) {
      const key = nums.get(index);
      expect(key).toBeInstanceOf(PDFNumber);
      byPage.set((key as PDFNumber).asNumber(), arrayOf(pdf, nums.get(index + 1)));
    }

    // Only pages that own marked content appear, and each page's array is indexed by MCID.
    expect([...byPage.keys()]).toEqual([0, 1]);
    expect(byPage.get(0)?.size()).toBe(2);
    expect(byPage.get(1)?.size()).toBe(1);

    for (const pageIndex of [0, 1]) {
      const structParents = pdf.getPage(pageIndex).node.lookup(PDFName.of("StructParents"));
      expect(structParents).toBeInstanceOf(PDFNumber);
      expect((structParents as PDFNumber).asNumber()).toBe(pageIndex);
    }
  });

  it("exports deterministically with the same fixed clock", async () => {
    const again = await exportToPdf(doc, layoutDocument(doc, registry), TAGGED_DOC_OPTIONS);
    expect(sha256(again)).toBe(sha256(bytes));
  }, 60_000);
});

describe("PDF structure tags — documents without content", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  }, 30_000);

  it("still exports and loads a document with no text or images", async () => {
    const doc = emptyContentDoc();
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    expect(pdf.getPageCount()).toBe(1);
    const markInfo = dictOf(pdf, pdf.catalog.lookup(PDFName.of("MarkInfo")));
    expect((markInfo.lookup(PDFName.of("Marked")) as PDFBool).asBoolean()).toBe(true);

    // A Document element with no children is still a valid, complete tree.
    expect(documentChildren(pdf)).toEqual([]);
    const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
    expect((root.lookup(PDFName.of("ParentTreeNextKey")) as PDFNumber).asNumber()).toBe(1);
  });
});

describe("PDF structure tags — tagging off", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  }, 30_000);

  it("leaves the historical untagged document when options.tagged is false", async () => {
    const doc = taggedDoc();
    const layout = layoutDocument(doc, registry);
    const options = { ...TAGGED_DOC_OPTIONS, tagged: false } as const;
    const bytes = await exportToPdf(doc, layout, options);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    expect(pdf.catalog.lookup(PDFName.of("MarkInfo"))).toBeUndefined();
    expect(pdf.catalog.lookup(PDFName.of("StructTreeRoot"))).toBeUndefined();
    expect(pdf.getPage(0).node.lookup(PDFName.of("StructParents"))).toBeUndefined();

    // No text marked content at all; the image keeps only its `/Alt`-only sequence (#494).
    const textContent = contentStream(pdf, 0);
    expect(textContent).not.toContain("BDC");
    expect(textContent).not.toContain("/P ");
    const imageContent = contentStream(pdf, 1);
    expect(imageContent).toMatch(/\/Figure << \/Alt \(A blue square\) >> BDC/);
    expect(imageContent).not.toContain("/MCID");

    // Still deterministic, and distinct from the tagged export.
    const again = await exportToPdf(doc, layout, options);
    expect(sha256(again)).toBe(sha256(bytes));
    const tagged = await exportToPdf(doc, layout, TAGGED_DOC_OPTIONS);
    expect(sha256(tagged)).not.toBe(sha256(bytes));
  }, 60_000);
});
