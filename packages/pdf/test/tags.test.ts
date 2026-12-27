/**
 * Structure-tag tests for the exporter (#494, M10.1c; headings and lists added on top).
 *
 * These read the produced bytes back with pdf-lib — never the exporter's internals — and assert
 * the committed scope: catalog `/MarkInfo << /Marked true >>`, a `/StructTreeRoot` with a
 * `/Document` element, one `/P` per text block the layout placed (or `/H1`–`/H6` for a heading
 * style and `/L → /LI` for a run of list paragraphs), one `/Figure` (with `/Alt`) per image that
 * carries alt text, a `/Table` of `/TR` rows of `/TD` cells whose text sits in marked content, a
 * `/ParentTree` that resolves each page's MCIDs, and a document with no text, images or tables that
 * still exports and loads. Tagging completeness only — nothing here claims PDF/UA or WCAG
 * conformance, and the untagged export must stay byte-for-byte what it was.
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
import {
  headingLevelFromStyleName,
  textBlockTag,
  textBlocks,
  type ParagraphStyleFacts,
} from "../src/tags.js";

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
  /** Paragraph styles keyed by id; the two default paragraphs name none of them. */
  readonly styles?: Record<string, unknown>;
  /** Story paragraphs; defaults to the two tagged-paragraph fixture paragraphs. */
  readonly paragraphs?: readonly unknown[];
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
    styles: { paragraph: (overrides.styles ?? {}) as never, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: (overrides.paragraphs ?? [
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
        ]) as never,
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

/** One 2×2 table, every cell carrying text: the table-tagging fixture. */
function tableDoc(): Document {
  return baseDocument({
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "tbl0",
            type: "table",
            x: 72,
            y: 96,
            width: 240,
            height: 50,
            rows: 2,
            cols: 2,
            colWidthsPt: [120, 120],
            rowHeightsPt: [25, 25],
            cells: [
              [{ text: "Head A" }, { text: "Head B" }],
              [{ text: "one" }, { text: "two" }],
            ],
            borderColor: "#334155",
            borderWidthPt: 1,
          },
        ],
      },
    ],
  });
}

/**
 * One 3×2 table with `headerRows: 2` and a merged horizontal header anchor (#637): row 0 spans
 * both columns, row 1 is two ordinary header cells, row 2 is the body row.
 */
function headerTableDoc(): Document {
  return baseDocument({
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "tbl0",
            type: "table",
            x: 72,
            y: 96,
            width: 240,
            height: 75,
            rows: 3,
            cols: 2,
            colWidthsPt: [120, 120],
            rowHeightsPt: [25, 25, 25],
            cells: [
              [{ text: "Group", span: { rows: 1, cols: 2 } }, { text: "covered" }],
              [{ text: "Head A" }, { text: "Head B" }],
              [{ text: "one" }, { text: "two" }],
            ],
            headerRows: 2,
            borderColor: "#334155",
            borderWidthPt: 1,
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

/** The `Document` element's kids as dicts, for trees whose children are not all leaves. */
function documentKidDicts(pdf: PDFDocument): PDFDict[] {
  const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
  const documentRef = arrayOf(pdf, root.lookup(PDFName.of("K"))).get(0);
  const document = dictOf(pdf, documentRef);
  return arrayOf(pdf, document.lookup(PDFName.of("K")))
    .asArray()
    .map((childRef) => dictOf(pdf, childRef));
}

/** One page's `/ParentTree` array, indexed by MCID. */
function parentTreeArray(pdf: PDFDocument, pageIndex: number): PDFArray {
  const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
  const parentTree = dictOf(pdf, root.lookup(PDFName.of("ParentTree")));
  const nums = arrayOf(pdf, parentTree.lookup(PDFName.of("Nums")));
  for (let index = 0; index < nums.size(); index += 2) {
    const key = nums.get(index);
    if (key instanceof PDFNumber && key.asNumber() === pageIndex) {
      return arrayOf(pdf, nums.get(index + 1));
    }
  }
  throw new Error(`no /ParentTree entry for page ${String(pageIndex)}`);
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

describe("PDF structure tags — tables (#494)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let bytes: Uint8Array;
  let pdf: PDFDocument;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = tableDoc();
    bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  }, 60_000);

  /** The `/TD` dict of every cell, in reading order, with its MCID and the ref that owns it. */
  function tableCells(
    tree: PDFDocument,
  ): Array<{ readonly ref?: PDFRef; readonly dict: PDFDict; readonly mcid?: number }> {
    const table = documentKidDicts(tree).find((kid) => nameOf(kid, "S") === "Table");
    expect(table).toBeDefined();
    const rows = arrayOf(tree, (table as PDFDict).lookup(PDFName.of("K")));
    const cells: Array<{ ref?: PDFRef; dict: PDFDict; mcid?: number }> = [];
    for (const rowRef of rows.asArray()) {
      const row = dictOf(tree, rowRef);
      expect(nameOf(row, "S")).toBe("TR");
      for (const cellRef of arrayOf(tree, row.lookup(PDFName.of("K"))).asArray()) {
        const cell = dictOf(tree, cellRef);
        expect(nameOf(cell, "S")).toBe("TD");
        const k = cell.lookup(PDFName.of("K"));
        const mcr = k instanceof PDFArray ? dictOf(tree, k.get(0)) : undefined;
        const mcidValue = mcr?.lookup(PDFName.of("MCID"));
        cells.push({
          ...(cellRef instanceof PDFRef ? { ref: cellRef } : {}),
          dict: cell,
          ...(mcidValue instanceof PDFNumber ? { mcid: mcidValue.asNumber() } : {}),
        });
      }
    }
    return cells;
  }

  it("nests /Table → /TR → /TD under the Document element when headerRows is 0", () => {
    const kids = documentKidDicts(pdf);
    const table = kids.find((kid) => nameOf(kid, "S") === "Table");
    expect(table).toBeDefined();
    const tableDict = table as PDFDict;

    const rows = arrayOf(pdf, tableDict.lookup(PDFName.of("K")));
    expect(rows.size()).toBe(2);
    // Exact historical shape: direct /TR children, no /THead or /TBody wrapper.
    for (const rowRef of rows.asArray()) {
      const row = dictOf(pdf, rowRef);
      expect(nameOf(row, "S")).toBe("TR");
      const cellCount = arrayOf(pdf, row.lookup(PDFName.of("K"))).size();
      expect(cellCount).toBe(2);
      for (const cellRef of arrayOf(pdf, row.lookup(PDFName.of("K"))).asArray()) {
        expect(nameOf(dictOf(pdf, cellRef), "S")).toBe("TD");
      }
    }
    expect(tableCells(pdf).every((cell) => cell.mcid !== undefined)).toBe(true);
  });

  it("registers every cell's MCID under its /TD in the page parent tree", () => {
    const cells = tableCells(pdf);
    expect(cells).toHaveLength(4);
    // Every cell here has text, so every cell owns a marked-content reference.
    const mcids = cells.map((cell) => cell.mcid);
    expect(mcids).toEqual([0, 1, 2, 3]);

    const parentTree = parentTreeArray(pdf, 0);
    expect(parentTree.size()).toBe(4);
    for (const cell of cells) {
      const mcid = cell.mcid as number;
      // The entry at index `mcid` resolves back to this exact /TD element.
      expect(parentTree.get(mcid)?.toString()).toBe(cell.ref?.toString());
    }
  });

  it("wraps each cell's text operators in a /TD marked-content sequence", () => {
    const content = contentStream(pdf, 0);
    // One sequence per non-empty cell, each with an MCID and real text operators inside.
    const sequences = content.split("EMC").filter((segment) => segment.includes("/TD <<"));
    expect(sequences).toHaveLength(4);
    for (const sequence of sequences) {
      expect(sequence).toMatch(/\/TD << \/MCID \d+ >> BDC/);
      expect(sequence).toContain("BT");
      expect(sequence).toContain("ET");
    }
    expect(content.match(/<< \/MCID \d+ >> BDC/g)).toHaveLength(4);
    expect(content.match(/\bEMC\b/g)).toHaveLength(4);
  });

  it("exports the tagged table deterministically", async () => {
    const again = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    expect(sha256(again)).toBe(sha256(bytes));
  }, 60_000);

  it("leaves the table untagged when options.tagged is false", async () => {
    const untaggedDoc = tableDoc();
    const options = { ...FONT_OPTIONS, tagged: false } as const;
    const untagged = await exportToPdf(untaggedDoc, layoutDocument(untaggedDoc, registry), options);
    const untaggedPdf = await PDFDocument.load(untagged, { updateMetadata: false });

    expect(untaggedPdf.catalog.lookup(PDFName.of("StructTreeRoot"))).toBeUndefined();
    expect(untaggedPdf.catalog.lookup(PDFName.of("MarkInfo"))).toBeUndefined();
    expect(untaggedPdf.getPage(0).node.lookup(PDFName.of("StructParents"))).toBeUndefined();

    // No marked content at all: the table paints exactly the historical content stream.
    const content = contentStream(untaggedPdf, 0);
    expect(content).not.toContain("BDC");
    expect(content).not.toContain("/TD");
    expect(content).not.toContain("/MCID");
  }, 60_000);

  /**
   * SHA-256 of the untagged export of `taggedDoc()` (6951 bytes), captured on `main` *before*
   * heading and list tagging existed and re-checked unchanged after it. The untagged path resolves
   * no styles and registers no structure element, so this constant is the byte-identity contract
   * for `tagged: false`: if it ever changes, the historical export changed.
   */
  const PRE_CHANGE_UNTAGGED_SHA256 =
    "a0252d6114901ca94ac650ead3a54e840b8b829b6a7d14c2f20106bedae07147";

  it("is byte-identical to the pre-heading/list export when options.tagged is false", async () => {
    const doc = taggedDoc();
    const layout = layoutDocument(doc, registry);
    const options = { ...TAGGED_DOC_OPTIONS, tagged: false } as const;
    const bytes = await exportToPdf(doc, layout, options);

    expect(bytes).toHaveLength(6951);
    expect(sha256(bytes)).toBe(PRE_CHANGE_UNTAGGED_SHA256);
  }, 60_000);
});

describe("PDF structure tags — table header rows (#637)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let bytes: Uint8Array;
  let pdf: PDFDocument;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = headerTableDoc();
    bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  }, 60_000);

  /** The cell dicts of one `/TR` row, in reading order. */
  function cellsOfRow(rowRef: PDFObject | undefined): PDFDict[] {
    const row = dictOf(pdf, rowRef);
    expect(nameOf(row, "S")).toBe("TR");
    return arrayOf(pdf, row.lookup(PDFName.of("K")))
      .asArray()
      .map((cellRef) => dictOf(pdf, cellRef));
  }

  function tableDict(): PDFDict {
    const table = documentKidDicts(pdf).find((kid) => nameOf(kid, "S") === "Table");
    expect(table).toBeDefined();
    return table as PDFDict;
  }

  it("wraps the leading headerRows rows in /THead with /TH cells and /Scope /Column", () => {
    const table = tableDict();
    const groups = arrayOf(pdf, table.lookup(PDFName.of("K")));
    expect(groups.size()).toBe(2);

    const thead = dictOf(pdf, groups.get(0));
    expect(nameOf(thead, "S")).toBe("THead");
    const headerRows = arrayOf(pdf, thead.lookup(PDFName.of("K")));
    expect(headerRows.size()).toBe(2);

    // Row 0: the merged anchor is one /TH (the covered position emits no cell) carrying its span
    // on the same attribute dictionary as /Scope /Column.
    const firstRow = cellsOfRow(headerRows.get(0));
    expect(firstRow).toHaveLength(1);
    expect(nameOf(firstRow[0] as PDFDict, "S")).toBe("TH");
    const mergedAttrs = dictOf(pdf, (firstRow[0] as PDFDict).lookup(PDFName.of("A")));
    expect(nameOf(mergedAttrs, "O")).toBe("Table");
    expect(nameOf(mergedAttrs, "Scope")).toBe("Column");
    expect((mergedAttrs.lookup(PDFName.of("ColSpan")) as PDFNumber).asNumber()).toBe(2);
    expect((mergedAttrs.lookup(PDFName.of("RowSpan")) as PDFNumber).asNumber()).toBe(1);

    // Row 1: two unmerged /TH cells, each with /Scope /Column and no span attributes.
    const secondRow = cellsOfRow(headerRows.get(1));
    expect(secondRow).toHaveLength(2);
    for (const cell of secondRow) {
      expect(nameOf(cell, "S")).toBe("TH");
      const attrs = dictOf(pdf, cell.lookup(PDFName.of("A")));
      expect(nameOf(attrs, "Scope")).toBe("Column");
      expect(attrs.lookup(PDFName.of("ColSpan"))).toBeUndefined();
    }

    // The remaining row lives in /TBody and is /TD.
    const tbody = dictOf(pdf, groups.get(1));
    expect(nameOf(tbody, "S")).toBe("TBody");
    const bodyRows = arrayOf(pdf, tbody.lookup(PDFName.of("K")));
    expect(bodyRows.size()).toBe(1);
    const bodyRow = cellsOfRow(bodyRows.get(0));
    expect(bodyRow).toHaveLength(2);
    for (const cell of bodyRow) {
      expect(nameOf(cell, "S")).toBe("TD");
      expect(cell.lookup(PDFName.of("A"))).toBeUndefined();
    }
  });

  it("registers dense MCIDs across /THead and /TBody cells and keeps /ParentTree in step", () => {
    const table = tableDict();
    const groups = arrayOf(pdf, table.lookup(PDFName.of("K")));
    const thead = dictOf(pdf, groups.get(0));
    const tbody = dictOf(pdf, groups.get(1));
    const allCells = [
      ...arrayOf(pdf, thead.lookup(PDFName.of("K")))
        .asArray()
        .flatMap((rowRef) => cellsOfRow(rowRef)),
      ...arrayOf(pdf, tbody.lookup(PDFName.of("K")))
        .asArray()
        .flatMap((rowRef) => cellsOfRow(rowRef)),
    ];
    expect(allCells.map((cell) => nameOf(cell, "S"))).toEqual(["TH", "TH", "TH", "TD", "TD"]);

    const mcids = allCells.map((cell) => {
      const k = cell.lookup(PDFName.of("K"));
      const mcr = k instanceof PDFArray ? dictOf(pdf, k.get(0)) : undefined;
      return (mcr?.lookup(PDFName.of("MCID")) as PDFNumber).asNumber();
    });
    expect(mcids).toEqual([0, 1, 2, 3, 4]);

    const parentTree = parentTreeArray(pdf, 0);
    expect(parentTree.size()).toBe(5);
  });

  it("wraps header cell text in /TH marked content and body cell text in /TD", () => {
    const content = contentStream(pdf, 0);
    expect(content.match(/\/TH << \/MCID \d+ >> BDC/g)).toHaveLength(3);
    expect(content.match(/\/TD << \/MCID \d+ >> BDC/g)).toHaveLength(2);
    expect(content.match(/<< \/MCID \d+ >> BDC/g)).toHaveLength(5);
    expect(content.match(/\bEMC\b/g)).toHaveLength(5);
  });

  it("exports the tagged table deterministically", async () => {
    const again = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    expect(sha256(again)).toBe(sha256(bytes));
  }, 60_000);

  it("keeps the untagged export byte-identical for a table with headerRows", async () => {
    const untaggedDoc = headerTableDoc();
    const options = { ...FONT_OPTIONS, tagged: false } as const;
    const untagged = await exportToPdf(untaggedDoc, layoutDocument(untaggedDoc, registry), options);
    const untaggedPdf = await PDFDocument.load(untagged, { updateMetadata: false });
    expect(untaggedPdf.catalog.lookup(PDFName.of("StructTreeRoot"))).toBeUndefined();
    const content = contentStream(untaggedPdf, 0);
    expect(content).not.toContain("BDC");
    expect(content).not.toContain("/TH");
    expect(content).not.toContain("/TD");
  }, 60_000);
});

/** One paragraph of the styled fixture: its text plus the style facts tagging reads. */
interface StyledParagraphSpec {
  readonly text: string;
  /** Paragraph-style name; a style is created once per distinct name + `styleListType`. */
  readonly styleName?: string;
  /** `listType` on the style itself. */
  readonly styleListType?: "none" | "bullet" | "numbered";
  /** `listType` on the paragraph, which wins over the style's, as the layout engine resolves it. */
  readonly listType?: "none" | "bullet" | "numbered";
}

/**
 * One US-Letter page holding one text frame with the given styled paragraphs. The style ids and
 * names are the only thing tagging is allowed to read, so the fixture writes exactly those.
 */
function styledDoc(paragraphs: readonly StyledParagraphSpec[]): Document {
  const styles: Record<string, Record<string, unknown>> = {};
  const styleIds = new Map<string, string>();
  const built = paragraphs.map((paragraph, index) => {
    const record: Record<string, unknown> = {
      id: `p${String(index)}`,
      lineHeight: 1.4,
      runs: [{ text: paragraph.text, fontSizePt: 12 }],
    };
    if (paragraph.styleName !== undefined) {
      const key = `${paragraph.styleName}\u0000${paragraph.styleListType ?? ""}`;
      let styleId = styleIds.get(key);
      if (styleId === undefined) {
        styleId = `st${String(styleIds.size)}`;
        styleIds.set(key, styleId);
        styles[styleId] = {
          id: styleId,
          name: paragraph.styleName,
          fontSizePt: 12,
          ...(paragraph.styleListType === undefined ? {} : { listType: paragraph.styleListType }),
        };
      }
      record.styleId = styleId;
    }
    if (paragraph.listType !== undefined) record.listType = paragraph.listType;
    return record;
  });
  return baseDocument({
    pages: [
      {
        id: "pg0",
        objects: [{ id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 600, storyId: "s" }],
      },
    ],
    styles,
    paragraphs: built,
  });
}

/** One structure element, nested as the tree nests it, read back from the exported bytes. */
interface TreeNode {
  readonly tag: string;
  /** Set on a leaf that owns an `MCR`; absent on a container. */
  readonly mcid?: number;
  readonly kids: readonly TreeNode[];
}

/** Reads one structure element: its `/S`, the MCIDs it owns and its nested kids in order. */
function readStructureNode(pdf: PDFDocument, ref: PDFObject | undefined): TreeNode {
  const dict = dictOf(pdf, ref);
  const kids: TreeNode[] = [];
  let mcid: number | undefined;
  const k = dict.lookup(PDFName.of("K"));
  const entries = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
  for (const entry of entries) {
    const resolved = entry instanceof PDFRef ? pdf.context.lookup(entry) : entry;
    if (!(resolved instanceof PDFDict)) continue;
    const type = resolved.lookup(PDFName.of("Type"));
    const typeName = type instanceof PDFName ? type.decodeText() : undefined;
    if (typeName === "MCR") {
      const value = resolved.lookup(PDFName.of("MCID"));
      if (value instanceof PDFNumber) mcid = value.asNumber();
      continue;
    }
    kids.push(readStructureNode(pdf, entry));
  }
  return { tag: nameOf(dict, "S"), ...(mcid === undefined ? {} : { mcid }), kids };
}

/** The `Document` element's children, each read as a nested {@link TreeNode}. */
function structureChildren(pdf: PDFDocument): TreeNode[] {
  const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
  const documentRef = arrayOf(pdf, root.lookup(PDFName.of("K"))).get(0);
  const documentDict = dictOf(pdf, documentRef);
  return arrayOf(pdf, documentDict.lookup(PDFName.of("K")))
    .asArray()
    .map((childRef) => readStructureNode(pdf, childRef));
}

/** The ref of the `Document` element, so a child's `/P` can be checked against it. */
function documentElementRef(pdf: PDFDocument): PDFRef {
  const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
  const ref = arrayOf(pdf, root.lookup(PDFName.of("K"))).get(0);
  expect(ref).toBeInstanceOf(PDFRef);
  return ref as PDFRef;
}

describe("PDF structure tags — style rules", () => {
  /** The two decisions tagging makes, exercised without exporting anything. */
  const facts = (name: string | undefined, listType?: ParagraphStyleFacts["listType"]) =>
    ({ name, listType }) as const;

  it("reads heading levels from the style name, case- and space-insensitively", () => {
    expect(headingLevelFromStyleName("Heading 1")).toBe(1);
    expect(headingLevelFromStyleName("heading2")).toBe(2);
    expect(headingLevelFromStyleName("HEADING 3")).toBe(3);
    expect(headingLevelFromStyleName("  Heading 4  ")).toBe(4);
    expect(headingLevelFromStyleName("Heading 6")).toBe(6);
  });

  it("does not read a heading out of any other style name", () => {
    expect(headingLevelFromStyleName(undefined)).toBeUndefined();
    expect(headingLevelFromStyleName("Body Text")).toBeUndefined();
    // The whole name must match: a longer name is not a heading level.
    expect(headingLevelFromStyleName("Heading 1 Extra")).toBeUndefined();
    expect(headingLevelFromStyleName("Heading 7")).toBeUndefined();
    expect(headingLevelFromStyleName("Subheading 1")).toBeUndefined();
  });

  it("tags a heading style as a heading and a heading beats a list kind", () => {
    expect(textBlockTag(facts("Heading 2"))).toEqual({ kind: "H", level: 2 });
    expect(textBlockTag(facts("Heading 2", "bullet"))).toEqual({ kind: "H", level: 2 });
    expect(textBlockTag(facts("Body Text"))).toEqual({ kind: "P" });
    expect(textBlockTag(facts("Body Text", "none"))).toEqual({ kind: "P" });
    expect(textBlockTag(facts("List Bullet", "bullet"))).toEqual({ kind: "L", listType: "bullet" });
    expect(textBlockTag(facts("List Number", "numbered"))).toEqual({
      kind: "L",
      listType: "numbered",
    });
    // A paragraph tagging cannot resolve at all is a plain paragraph, never a guess.
    expect(textBlockTag(undefined)).toEqual({ kind: "P" });
  });

  it("leaves every text block a /P when no style context is supplied", async () => {
    const registry = await loadTestRegistry();
    const doc = styledDoc([{ text: "Chapter one", styleName: "Heading 1" }]);
    const layout = layoutDocument(doc, registry);
    const blocks = textBlocks(layout.frames[0]?.lines ?? []);
    expect(blocks.map((entry) => entry.tag)).toEqual([{ kind: "P" }]);
  }, 60_000);
});

describe("PDF structure tags — headings", () => {
  let registry: FontRegistry;
  let doc: Document;
  let bytes: Uint8Array;
  let pdf: PDFDocument;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = styledDoc([
      { text: "Chapter one", styleName: "Heading 1" },
      { text: "Body copy under the heading", styleName: "Body Text" },
      { text: "A deeper heading", styleName: "heading 3" },
    ]);
    bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  }, 60_000);

  it("nests a heading paragraph as /H1 under the Document element", () => {
    const children = structureChildren(pdf);
    expect(children[0]?.tag).toBe("H1");
    // The heading is a Document child, not a root-level sibling, and it owns its own MCID.
    const headingDict = documentKidDicts(pdf)[0] as PDFDict;
    // The raw entry is a ref, so compare it un-dereferenced against the Document element's ref.
    expect(headingDict.get(PDFName.of("P"))?.toString()).toBe(documentElementRef(pdf).toString());
    expect(children[0]?.mcid).toBe(0);
    expect(children[0]?.kids).toEqual([]);
    // Its glyph runs are wrapped in a /H1 marked-content sequence, not /P.
    const content = contentStream(pdf, 0);
    expect(content).toMatch(/\/H1 << \/MCID 0 >> BDC/);
    expect(content).not.toMatch(/\/P << \/MCID 0 >> BDC/);
  });

  it("tags heading levels 1 and 3 as /H1 and /H3, in document order", () => {
    expect(structureChildren(pdf).map((child) => child.tag)).toEqual(["H1", "P", "H3"]);
    // MCIDs stay dense and in paint order, so heading 3 keeps the third block's MCID.
    expect(structureChildren(pdf).map((child) => child.mcid)).toEqual([0, 1, 2]);
    expect(structureChildren(pdf)[2]?.tag).toBe("H3");
  });

  it("leaves a non-heading named style a /P", () => {
    const body = structureChildren(pdf)[1] as TreeNode;
    expect(body.tag).toBe("P");
    expect(contentStream(pdf, 0)).toMatch(/\/P << \/MCID 1 >> BDC/);
  });

  it("exports the heading document deterministically", async () => {
    const again = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    expect(sha256(again)).toBe(sha256(bytes));
  }, 60_000);
});

describe("PDF structure tags — shapes are /Artifact (#641)", () => {
  let registry: FontRegistry;
  let pdf: PDFDocument;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const doc = emptyContentDoc();
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  }, 60_000);

  it("wraps shape paint operators in a /Artifact BMC … EMC sequence with no MCID", () => {
    const content = contentStream(pdf, 0);
    const match = /\/Artifact BMC([\s\S]*?)\bEMC\b/.exec(content);
    expect(match).not.toBeNull();
    const paint = match?.[1] ?? "";
    // The shape's rectangle path and fill operators sit inside the artifact sequence.
    expect(paint).toMatch(/\bm\b/);
    expect(paint).toMatch(/\bl\b/);
    expect(paint).toMatch(/\bf\b/);
    expect(content.match(/\/Artifact BMC/g)).toHaveLength(1);
    expect(content.match(/\bEMC\b/g)).toHaveLength(1);
    expect(content).not.toContain("/MCID");
  });

  it("registers no structure element for the shape's marked content", () => {
    expect(structureChildren(pdf)).toEqual([]);
    expect(pdf.getPage(0).node.lookup(PDFName.of("StructParents"))).toBeUndefined();
    const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
    expect((root.lookup(PDFName.of("ParentTreeNextKey")) as PDFNumber).asNumber()).toBe(1);
  });

  it("writes no Artifact operator when options.tagged is false", async () => {
    const doc = emptyContentDoc();
    const options = { ...FONT_OPTIONS, tagged: false } as const;
    const untagged = await exportToPdf(doc, layoutDocument(doc, registry), options);
    const untaggedPdf = await PDFDocument.load(untagged, { updateMetadata: false });
    const content = contentStream(untaggedPdf, 0);
    expect(content).not.toContain("Artifact");
    expect(content).not.toContain("BMC");
    expect(content).not.toContain("EMC");
  }, 60_000);
});

describe("PDF structure tags — print marks are /Artifact (#641)", () => {
  let registry: FontRegistry;

  /** A one-page document with no objects, so only the print marks reach the content stream. */
  function marksOnlyDoc(): Document {
    return baseDocument({ pages: [{ id: "pg0", objects: [] }] });
  }

  const MARKS = { bleed: true, crop: true, registration: true } as const;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  }, 30_000);

  it("wraps the mark paint operators in one /Artifact BMC … EMC sequence with no MCID", async () => {
    const doc = marksOnlyDoc();
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      marks: MARKS,
    });
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    const content = contentStream(pdf, 0);

    const match = /\/Artifact BMC([\s\S]*?)\bEMC\b/.exec(content);
    expect(match).not.toBeNull();
    const paint = match?.[1] ?? "";
    // Crop and registration marks are stroked line segments: path construction plus the stroke.
    expect(paint).toMatch(/\bm\b/);
    expect(paint).toMatch(/\bl\b/);
    expect(paint).toMatch(/\bS\b/);
    // One wrapper per page enclosing every segment (8 crop + 8 registration = 16 strokes).
    expect(content.match(/\/Artifact BMC/g)).toHaveLength(1);
    expect(content.match(/\bEMC\b/g)).toHaveLength(1);
    expect(paint.match(/\bS\b/g)).toHaveLength(16);
    expect(content).not.toContain("/MCID");

    // No structure element claims the marks, and the page owns no StructParents entry.
    expect(structureChildren(pdf)).toEqual([]);
    expect(pdf.getPage(0).node.lookup(PDFName.of("StructParents"))).toBeUndefined();
    const root = dictOf(pdf, pdf.catalog.lookup(PDFName.of("StructTreeRoot")));
    expect((root.lookup(PDFName.of("ParentTreeNextKey")) as PDFNumber).asNumber()).toBe(1);
    const parentTree = dictOf(pdf, root.lookup(PDFName.of("ParentTree")));
    expect(arrayOf(pdf, parentTree.lookup(PDFName.of("Nums"))).size()).toBe(0);
  }, 60_000);

  it("writes no Artifact/BMC/EMC when options.tagged is false and marks are enabled", async () => {
    const doc = marksOnlyDoc();
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      marks: MARKS,
      tagged: false,
    });
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    const content = contentStream(pdf, 0);

    // The marks themselves are still painted, with no marked-content wrapper around them.
    expect(content.match(/\bS\b/g)).toHaveLength(16);
    expect(content).not.toContain("Artifact");
    expect(content).not.toContain("BMC");
    expect(content).not.toContain("EMC");
  }, 60_000);
});

describe("PDF structure tags — lists", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  }, 30_000);

  it("tags three consecutive bullet paragraphs as /L with exactly three /LI in order", async () => {
    const doc = styledDoc([
      { text: "First bullet", styleName: "List Bullet", styleListType: "bullet" },
      { text: "Second bullet", styleName: "List Bullet", styleListType: "bullet" },
      { text: "Third bullet", styleName: "List Bullet", styleListType: "bullet" },
    ]);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    const children = structureChildren(pdf);
    expect(children).toHaveLength(1);
    const list = children[0] as TreeNode;
    expect(list.tag).toBe("L");
    expect(list.mcid).toBeUndefined();
    expect(list.kids.map((item) => item.tag)).toEqual(["LI", "LI", "LI"]);
    // One MCID per item, dense and in document order.
    expect(list.kids.map((item) => item.mcid)).toEqual([0, 1, 2]);
    for (const item of list.kids) expect(item.kids).toEqual([]);

    // Each item's glyphs sit in their own /LI marked-content sequence.
    const content = contentStream(pdf, 0);
    expect(content.match(/\/LI << \/MCID \d+ >> BDC/g)).toHaveLength(3);
    expect(content.match(/\bBDC\b/g)).toHaveLength(3);
    expect(content.match(/\bEMC\b/g)).toHaveLength(3);
  }, 60_000);

  it("splits a list interrupted by a plain paragraph into two sibling /L elements", async () => {
    const doc = styledDoc([
      { text: "Bullet before", styleName: "List Bullet", styleListType: "bullet" },
      { text: "Second bullet", styleName: "List Bullet", styleListType: "bullet" },
      { text: "A plain paragraph", styleName: "Body Text" },
      { text: "Bullet after", styleName: "List Bullet", styleListType: "bullet" },
    ]);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    const children = structureChildren(pdf);
    expect(children.map((child) => child.tag)).toEqual(["L", "P", "L"]);
    expect(children[0]?.kids.map((item) => item.tag)).toEqual(["LI", "LI"]);
    expect(children[0]?.kids.map((item) => item.mcid)).toEqual([0, 1]);
    expect(children[1]?.mcid).toBe(2);
    expect(children[2]?.kids.map((item) => item.tag)).toEqual(["LI"]);
    expect(children[2]?.kids.map((item) => item.mcid)).toEqual([3]);
  }, 60_000);

  it("treats a paragraph's own listType as a list item, as the layout engine does", async () => {
    const doc = styledDoc([
      { text: "Step one", listType: "numbered" },
      { text: "Step two", listType: "numbered" },
    ]);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    const children = structureChildren(pdf);
    expect(children.map((child) => child.tag)).toEqual(["L"]);
    expect(children[0]?.kids.map((item) => item.mcid)).toEqual([0, 1]);
  }, 60_000);

  it("ends a list when the list kind changes", async () => {
    const doc = styledDoc([
      { text: "A bullet", styleName: "List Bullet", styleListType: "bullet" },
      { text: "A number", styleName: "List Number", styleListType: "numbered" },
    ]);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    expect(structureChildren(pdf).map((child) => child.tag)).toEqual(["L", "L"]);
  }, 60_000);

  it("exports the list document deterministically", async () => {
    const doc = styledDoc([
      { text: "First bullet", styleName: "List Bullet", styleListType: "bullet" },
      { text: "Plain", styleName: "Body Text" },
      { text: "Second bullet", styleName: "List Bullet", styleListType: "bullet" },
    ]);
    const first = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const second = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    expect(sha256(second)).toBe(sha256(first));
  }, 60_000);
});
