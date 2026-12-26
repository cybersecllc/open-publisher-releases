/**
 * Structural PDF links (#486): the exported bytes must carry a standard `/Annot` with
 * `/Subtype /Link` for every hyperlink — a `/URI` action for external links, a page-reference
 * `/Dest` for internal ones — with a `/Rect` taken from the layout engine's own bounds.
 *
 * The assertions read the PDF back through pdf-lib, so they check the file a viewer sees, not the
 * exporter's intentions.
 */
import { PDFDict, PDFName, PDFNumber, PDFString, PDFArray, PDFDocument, PDFRef } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";
import { LINK_ASCENT_RATIO, LINK_DESCENT_RATIO } from "../src/links.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** US Letter, two pages: page 0 has a linked shape and linked runs, page 1 is the target. */
function linkDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-links",
    title: "Links",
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
            runs: [
              { text: "Plain " },
              {
                text: "visit",
                fontSizePt: 12,
                link: { kind: "url", href: "https://example.com/x" },
              },
              { text: " or " },
              { text: "page two", fontSizePt: 12, link: { kind: "page", pageId: "pg1" } },
            ],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "tf0",
            type: "text",
            x: 72,
            y: 72,
            width: 468,
            height: 300,
            storyId: "s",
          },
          {
            id: "sh0",
            type: "shape",
            shapeKind: "rect",
            x: 100,
            y: 500,
            width: 120,
            height: 40,
            fillColor: "#3366cc",
            strokeWidthPt: 0,
            link: { kind: "url", href: "mailto:team@example.com" },
          },
        ],
      },
      { id: "pg1", objects: [] },
    ],
  });
}

/** The `/Annots` entries of one exported page, as plain dictionaries. */
function annotations(pdf: PDFDocument, pageIndex: number): PDFDict[] {
  const annots = pdf.getPage(pageIndex).node.Annots();
  if (annots === undefined) return [];
  return annots.asArray().map((ref) => {
    const value = ref instanceof PDFRef ? pdf.context.lookup(ref) : ref;
    if (!(value instanceof PDFDict)) throw new Error("annotation is not a dictionary");
    return value;
  });
}

function rectOf(annot: PDFDict): number[] {
  const rect = annot.lookup(PDFName.of("Rect"));
  if (!(rect instanceof PDFArray)) throw new Error("annotation has no /Rect");
  return rect.asArray().map((value) => {
    if (!(value instanceof PDFNumber)) throw new Error("/Rect entry is not a number");
    return value.asNumber();
  });
}

function uriOf(annot: PDFDict): string | undefined {
  const action = annot.lookup(PDFName.of("A"));
  if (!(action instanceof PDFDict)) return undefined;
  const uri = action.lookup(PDFName.of("URI"));
  return uri instanceof PDFString ? uri.decodeText() : undefined;
}

function subtypeOf(annot: PDFDict): string {
  const subtype = annot.lookup(PDFName.of("Subtype"));
  return subtype instanceof PDFName ? subtype.decodeText() : "";
}

describe("PDF /Link annotations", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;
  let pdf: PDFDocument;
  let pageAnnots: PDFDict[];

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = linkDoc();
    layout = layoutDocument(doc, registry);
    pdf = await PDFDocument.load(await exportToPdf(doc, layout, FONT_OPTIONS));
    pageAnnots = annotations(pdf, 0);
  });

  it("emits one /Link annotation per linked object and per linked run", () => {
    // The breaker splits a linked phrase into one run per word ("page two" is two runs), so the
    // count is derived from the layout: every run carrying a link on this page, plus the linked
    // shape. A hard-coded number would pass for the wrong reason the moment the breaker changes.
    const linkedRuns = layout.frames
      .flatMap((frame) => frame.lines)
      .flatMap((line) => line.runs)
      .filter((run) => run.link !== undefined).length;
    expect(linkedRuns).toBe(3); // "visit", "page", "two"
    expect(pageAnnots).toHaveLength(linkedRuns + 1); // + the linked shape
    expect(pageAnnots.map(subtypeOf)).toEqual(pageAnnots.map(() => "Link"));
  });

  it("carries the object's frame as an exact /Rect, flipped to PDF user space", () => {
    const objectAnnot = pageAnnots.find((annot) => uriOf(annot) === "mailto:team@example.com");
    expect(objectAnnot).toBeDefined();
    if (objectAnnot === undefined) return;
    // Shape at x=100, y=500, 120 x 40 on a 792 pt page: bottom = 792 - 540, top = 792 - 500.
    expect(rectOf(objectAnnot)).toEqual([100, 252, 220, 292]);
  });

  it("uses a /URI action for an external link", () => {
    // The linked shape also carries a URI (mailto:), so pick the annotation by its target rather
    // than by "the first one that has an /A" — the order of /Annots is the paint order, not a
    // promise about which link comes first.
    const action = pageAnnots
      .map((annot) => annot.lookup(PDFName.of("A")))
      .filter((value): value is PDFDict => value instanceof PDFDict && value.has(PDFName.of("URI")))
      .find(
        (value) =>
          (value.lookup(PDFName.of("URI")) as PDFString).decodeText() === "https://example.com/x",
      );
    expect(action).toBeDefined();
    if (action === undefined) return;
    expect((action.lookup(PDFName.of("S")) as PDFName).decodeText()).toBe("URI");
    expect((action.lookup(PDFName.of("URI")) as PDFString).decodeText()).toBe(
      "https://example.com/x",
    );
  });

  it("puts the /Rect on the run's own measured advance", () => {
    // `baselineY` lives on the line, not the run: find the line that carries the linked run.
    const located = layout.frames
      .flatMap((frame) => frame.lines)
      .map((line) => ({ line, run: line.runs.find((candidate) => candidate.text === "visit") }))
      .find((entry) => entry.run !== undefined);
    expect(located?.run).toBeDefined();
    if (located?.run === undefined) return;
    const { run, line } = located;

    const annot = pageAnnots.find((candidate) => uriOf(candidate) === "https://example.com/x");
    expect(annot).toBeDefined();
    if (annot === undefined) return;

    const rect = rectOf(annot);
    expect(rect).toHaveLength(4);
    // `noUncheckedIndexedAccess` makes each element `number | undefined`; the length assertion
    // above is what licenses the read.
    const [x1, y1, x2, y2] = rect as [number, number, number, number];
    // Horizontal extent is exactly the layout engine's advance, never re-measured here.
    expect(x1).toBeCloseTo(run.x, 6);
    expect(x2).toBeCloseTo(run.x + run.widthPt, 6);
    // Vertical extent is the run's em band around its baseline, flipped into PDF space. The band
    // is asserted against the exported constants rather than a magic number, and the descent half
    // must cover a real descender (~0.2 em) or the clickable box would cut off "g"/"p"/"y".
    expect(y1).toBeLessThan(y2);
    expect(LINK_DESCENT_RATIO).toBeGreaterThanOrEqual(0.2);
    const baselinePdfY = 792 - line.baselineY;
    expect(y2).toBeCloseTo(baselinePdfY + run.fontSizePt * LINK_ASCENT_RATIO, 6);
    expect(y1).toBeCloseTo(baselinePdfY - run.fontSizePt * LINK_DESCENT_RATIO, 6);
  });

  it("uses a GoTo destination pointing at the target page for an internal link", () => {
    const goto = pageAnnots.find(
      (annot) => annot.has(PDFName.of("Dest")) && !annot.has(PDFName.of("A")),
    );
    expect(goto).toBeDefined();
    if (goto === undefined) return;

    const dest = goto.lookup(PDFName.of("Dest"));
    expect(dest).toBeInstanceOf(PDFArray);
    if (!(dest instanceof PDFArray)) return;
    const [target, fit, zoomX, top, zoom] = dest.asArray();
    // The destination is a *page reference*: the second document page.
    expect(target).toBe(pdf.getPage(1).ref);
    expect((fit as PDFName).decodeText()).toBe("XYZ");
    expect((zoomX as PDFNumber).asNumber()).toBe(0);
    expect((top as PDFNumber).asNumber()).toBeCloseTo(792, 6);
    expect((zoom as PDFNumber).asNumber()).toBe(0);
  });

  it("leaves a page with no links without an /Annots array", () => {
    expect(pdf.getPage(1).node.Annots()).toBeUndefined();
  });

  it("keeps the export byte-identical when nothing changed", async () => {
    const first = await exportToPdf(doc, layout, FONT_OPTIONS);
    const second = await exportToPdf(doc, layout, FONT_OPTIONS);
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
  });

  /**
   * Regression for the security review on #486: an href containing `(`, `)` or `\\` must not be able
   * to close the `/URI` literal and splice tokens into the annotation dictionary. Hrefs like
   * `.../Foo_(bar)` are legal URLs and the schema accepts them, so the emitter has to be safe.
   */
  it("cannot be broken out of by a paren in the href", async () => {
    const hostile = "https://example.com/wiki/Foo_(bar)\\x";
    const docWithParen = parseDocument({
      ...(linkDoc() as unknown as Record<string, unknown>),
      id: "pdf-links-paren",
      stories: {
        s: {
          id: "s",
          paragraphs: [
            {
              id: "p1",
              lineHeight: 1.5,
              runs: [{ text: "paren", fontSizePt: 12, link: { kind: "url", href: hostile } }],
            },
          ],
        },
      },
    });
    const parenLayout = layoutDocument(docWithParen, registry);
    const bytes = await exportToPdf(docWithParen, parenLayout, FONT_OPTIONS);
    const raw = Buffer.from(bytes).toString("latin1");

    // No literal-string form of the href anywhere in the file: it would have needed the raw bytes.
    expect(raw.includes(`(${hostile})`)).toBe(false);
    // …and the viewer-facing value still round-trips byte for byte.
    const reread = await PDFDocument.load(bytes, { updateMetadata: false });
    const annot = annotations(reread, 0).find((candidate) => uriOf(candidate) === hostile);
    expect(annot).toBeDefined();
  });
});
