/**
 * Unit tests for the decorative page-border gallery (#267).
 *
 * Everything asserted here is pure data: the five presets fit the page margin box, the document
 * they produce passes `validateDocument`, the insert command puts the group behind existing objects
 * and undoes in one step, and the PDF exporter paints the same shapes because they are ordinary
 * `ShapeObject` primitives — no exporter branch for borders exists to test differently.
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { describe, expect, it } from "vitest";

import {
  DocumentSchema,
  DocumentStore,
  PAGE_PRESETS,
  validateDocument,
  type Document,
  type PageSetup,
} from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { exportToPdf } from "@opub/pdf";

import { loadTestRegistry } from "../packages/layout/test/helpers.js";
import { pageSides } from "../apps/web/src/state/pageLayout.js";
import {
  DEFAULT_BORDER_COLOR,
  PAGE_BORDER_PRESETS,
  buildPageBorderGroup,
  marginBoxForPage,
  pageBorderCommand,
} from "../apps/web/src/templates/pageBorders.js";

const MARGIN_PT = 54;

function letterSetup(landscape = false): PageSetup {
  const page = PAGE_PRESETS["us-letter"];
  return {
    widthPt: landscape ? page.heightPt : page.widthPt,
    heightPt: landscape ? page.widthPt : page.heightPt,
    facingPages: false,
    margins: { top: MARGIN_PT, bottom: MARGIN_PT, inside: MARGIN_PT, outside: MARGIN_PT },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  };
}

function docWith(setup: PageSetup, objects: Document["pages"][number]["objects"] = []): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "page-borders-doc",
    title: "Page borders",
    displayUnit: "pt",
    pageSetup: setup,
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "page-1", objects }],
    assets: {},
  });
}

function existingRect(id: string): Document["pages"][number]["objects"][number] {
  return {
    id,
    type: "shape",
    shapeKind: "rect",
    x: 40,
    y: 40,
    width: 120,
    height: 80,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 6 },
    shadow: null,
    fillColor: DEFAULT_BORDER_COLOR,
    strokeColor: null,
    strokeWidthPt: 0,
  };
}

/** The first page's objects; the fixtures all have exactly one page. */
function pageObjects(doc: Document): Document["pages"][number]["objects"] {
  const page = doc.pages[0];
  if (page === undefined) throw new Error("test document has no page");
  return page.objects;
}

/** Page-space box of a group child: the group box is the margin box origin. */
function childBox(
  group: ReturnType<typeof buildPageBorderGroup>,
  child: { x: number; y: number; width: number; height: number },
) {
  return {
    left: group.x + child.x,
    top: group.y + child.y,
    right: group.x + child.x + child.width,
    bottom: group.y + child.y + child.height,
  };
}

describe("page border presets", () => {
  const setups: ReadonlyArray<{ name: string; setup: PageSetup }> = [
    { name: "US Letter", setup: letterSetup() },
    { name: "US Letter Landscape", setup: letterSetup(true) },
  ];

  it("offers all five presets, in gallery order", () => {
    expect(PAGE_BORDER_PRESETS.map((preset) => preset.id)).toEqual([
      "simple",
      "double",
      "certificate",
      "accent-bars",
      "coupon",
    ]);
  });

  for (const { name, setup } of setups) {
    it(`keeps every ${name} preset inside the page margin box`, () => {
      const box = marginBoxForPage(setup);
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);

      for (const preset of PAGE_BORDER_PRESETS) {
        const group = buildPageBorderGroup({
          preset: preset.id,
          color: DEFAULT_BORDER_COLOR,
          id: `border_${preset.id}`,
          pageSetup: setup,
        });
        expect(group.x).toBe(box.x);
        expect(group.y).toBe(box.y);
        expect(group.width).toBe(box.width);
        expect(group.height).toBe(box.height);
        expect(group.children.length).toBeGreaterThan(0);

        for (const child of group.children) {
          const local = { x: child.x, y: child.y, width: child.width, height: child.height };
          // Local coordinates are the contract: a child never leaves the group box.
          expect(local.x).toBeGreaterThanOrEqual(0);
          expect(local.y).toBeGreaterThanOrEqual(0);
          expect(local.x + local.width).toBeLessThanOrEqual(box.width + 1e-9);
          expect(local.y + local.height).toBeLessThanOrEqual(box.height + 1e-9);
          // `validateDocument` requires >= 1 pt in both axes for non-line shapes.
          expect(local.width).toBeGreaterThanOrEqual(1);
          expect(local.height).toBeGreaterThanOrEqual(1);

          const pageSpace = childBox(group, local);
          expect(pageSpace.right).toBeLessThanOrEqual(box.x + box.width + 1e-9);
          expect(pageSpace.bottom).toBeLessThanOrEqual(box.y + box.height + 1e-9);
        }
      }
    });

    it(`produces a ${name} document that passes validateDocument`, () => {
      for (const preset of PAGE_BORDER_PRESETS) {
        const group = buildPageBorderGroup({
          preset: preset.id,
          color: DEFAULT_BORDER_COLOR,
          id: `border_${preset.id}`,
          pageSetup: setup,
          locked: true,
        });
        const doc = docWith(setup, [group]);
        expect(validateDocument(doc)).toEqual([]);
        const parsed = DocumentSchema.safeParse(doc);
        expect(parsed.success).toBe(true);
      }
    });
  }

  it("mirrors inside/outside margins on facing pages like pageSides", () => {
    const setup: PageSetup = { ...letterSetup(), facingPages: true };
    const doc = docWith(setup);
    for (const index of [0, 1, 2, 3]) {
      const sides = pageSides(doc, index);
      const box = marginBoxForPage(setup, index);
      expect(box.x).toBe(sides.left);
      expect(box.x + box.width).toBe(setup.widthPt - sides.right);
    }
    // A verso swaps the two margins, so its box starts at `outside`.
    expect(marginBoxForPage(setup, 1).x).toBe(setup.margins.outside);
    expect(marginBoxForPage(setup, 0).x).toBe(setup.margins.inside);
  });
});

describe("inserting a page border", () => {
  it("places the border group behind existing objects", () => {
    const setup = letterSetup();
    const store = new DocumentStore({
      initialDocument: docWith(setup, [existingRect("existing-1"), existingRect("existing-2")]),
      now: () => 0,
    });
    const command = pageBorderCommand({
      pageId: "page-1",
      preset: "certificate",
      color: DEFAULT_BORDER_COLOR,
      id: "pageborder_1",
      pageSetup: setup,
      locked: true,
    });

    store.execute(command);

    const objects = pageObjects(store.getDocument());
    expect(objects.map((object) => object.id)).toEqual([
      "pageborder_1",
      "existing-1",
      "existing-2",
    ]);
    // The z-order rule: `objects` is bottom-to-top, so index 0 paints behind everything else.
    expect(objects[0]?.type).toBe("group");
    expect(validateDocument(store.getDocument())).toEqual([]);
  });

  it("undoes in exactly one step, restoring the document byte-for-byte", () => {
    const setup = letterSetup();
    const before = docWith(setup, [existingRect("existing-1")]);
    const store = new DocumentStore({ initialDocument: before, now: () => 0 });

    store.execute(
      pageBorderCommand({
        pageId: "page-1",
        preset: "double",
        color: DEFAULT_BORDER_COLOR,
        id: "pageborder_undo",
        pageSetup: setup,
      }),
    );
    expect(store.historySize).toBe(1);
    expect(pageObjects(store.getDocument())).toHaveLength(2);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(pageObjects(store.getDocument())).toHaveLength(1);

    // Redo puts the same group back, so the command is a plain JSON replay like any other.
    store.redo();
    expect(pageObjects(store.getDocument())[0]?.id).toBe("pageborder_undo");
  });

  it("inherits `locked` from the group to address the border as one object", () => {
    const group = buildPageBorderGroup({
      preset: "coupon",
      color: DEFAULT_BORDER_COLOR,
      id: "pageborder_locked",
      pageSetup: letterSetup(),
      locked: true,
    });
    expect(group.locked).toBe(true);
    // Children stay unlocked — `locked` is inherited from the group, never duplicated onto them.
    expect(group.children.every((child) => child.locked === false)).toBe(true);
  });
});

describe("PDF export paints the border primitives", () => {
  function contentStream(pdf: PDFDocument, pageIndex = 0): string {
    const page = pdf.getPage(pageIndex);
    const contents = page.node.Contents();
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

  it("exports the same rectangles and the dashed pattern with no exporter-specific branch", async () => {
    const registry = await loadTestRegistry();
    const setup = letterSetup();
    const border = buildPageBorderGroup({
      preset: "coupon",
      color: DEFAULT_BORDER_COLOR,
      id: "pageborder_pdf",
      pageSetup: setup,
    });
    const doc = docWith(setup, [existingRect("existing-1"), border]);

    const pdf = await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry)));
    const content = contentStream(pdf);

    // pdf-lib paints `drawRectangle` as explicit path operators (`m`/`l`/`h` then `f` or `S`), not
    // as the `re` shorthands, so count the paint operators: one filled rect (the existing object)
    // and one stroked rect (the coupon border, painted by the ordinary shape path).
    expect(content.match(/\n[f]\n/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(content.match(/\nS\n/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    // The dash array travels into the content stream; a solid rule would have no `d` operator.
    expect(content).toMatch(/\[ ?7 4 ?\] 0 d/);
    expect(pdf.getPageCount()).toBe(1);
  });
});
