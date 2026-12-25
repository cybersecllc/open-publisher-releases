/**
 * Issue #209: the marketing font pack (Montserrat, Oswald, Playfair Display, Caveat) must not only
 * be vendored and registered — each face has to survive the whole pipeline. These tests lay out a
 * story that names the family, export it twice through `@opub/pdf`, and read the result back with an
 * independent parser: the text is extractable, the embedded program is a subset of the *expected*
 * file (not a system fallback), the FontFile2 descriptor is present, and two exports are byte-equal.
 *
 * `packages/layout/test/measure.test.ts` already measures every `BUNDLED_FONTS` face against
 * `FontRegistry.measure`; this file is the exporter's half of the acceptance criterion, and it names
 * the four #209 families explicitly so deleting one from `fonts.ts` cannot silently drop a family.
 */
import { createHash } from "node:crypto";

import {
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRef,
  decodePDFRawStream,
  PDFRawStream,
  PDFArray,
} from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { BUNDLED_FONTS, type FontFaceRef, type FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

interface MarketingFace {
  readonly family: string;
  /** The postscript stem: also the vendored file name without `.ttf`. */
  readonly stem: string;
  readonly weight: 400 | 700;
  readonly italic: boolean;
}

/** Exactly the #209 pack, face by face. */
const MARKETING_FACES: readonly MarketingFace[] = [
  ...(["Regular", "Italic", "Bold", "BoldItalic"] as const).map((suffix) => ({
    family: "Montserrat",
    stem: `Montserrat-${suffix}`,
    weight: suffix === "Bold" || suffix === "BoldItalic" ? (700 as const) : (400 as const),
    italic: suffix === "Italic" || suffix === "BoldItalic",
  })),
  ...(["Regular", "Bold"] as const).map((suffix) => ({
    family: "Oswald",
    stem: `Oswald-${suffix}`,
    weight: suffix === "Bold" ? (700 as const) : (400 as const),
    italic: false,
  })),
  ...(["Regular", "Italic", "Bold", "BoldItalic"] as const).map((suffix) => ({
    family: "Playfair Display",
    stem: `PlayfairDisplay-${suffix}`,
    weight: suffix === "Bold" || suffix === "BoldItalic" ? (700 as const) : (400 as const),
    italic: suffix === "Italic" || suffix === "BoldItalic",
  })),
  ...(["Regular", "Bold"] as const).map((suffix) => ({
    family: "Caveat",
    stem: `Caveat-${suffix}`,
    weight: suffix === "Bold" ? (700 as const) : (400 as const),
    italic: false,
  })),
];

/** One page, one frame, one paragraph with one run in `face`. */
function faceDoc(face: FontFaceRef, text: string): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "marketing-face",
    title: "Marketing face",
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
            id: "p",
            runs: [
              {
                text,
                fontSizePt: 24,
                fontFamily: face.family,
                fontWeight: face.weight,
                ...(face.style === "italic" ? { italic: true } : {}),
              },
            ],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg",
        objects: [{ id: "tf", type: "text", x: 72, y: 72, width: 468, height: 648, storyId: "s" }],
      },
    ],
    assets: {},
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Every font dictionary in the page's `/Resources /Font` dictionary. */
function fontDictionaries(pdf: PDFDocument, pageIndex = 0): PDFDict[] {
  const resources = pdf.getPage(pageIndex).node.Resources();
  const fonts = resources?.lookup(PDFName.of("Font"), PDFDict);
  if (!(fonts instanceof PDFDict)) return [];
  const out: PDFDict[] = [];
  for (const key of fonts.keys()) {
    const value = fonts.lookup(key);
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value, PDFDict) : value;
    if (resolved instanceof PDFDict) out.push(resolved);
  }
  return out;
}

/** The base font name, with pdf-lib's six-letter subset prefix and numeric id suffix removed. */
function baseFontName(dict: PDFDict): string | undefined {
  const value = dict.lookup(PDFName.of("BaseFont"));
  if (!(value instanceof PDFName)) return undefined;
  return value
    .decodeText()
    .replace(/^[A-Z]{6}\+/, "")
    .replace(/-\d+$/, "");
}

/** The dictionary that carries the font descriptor (the Type0 descendant when there is one). */
function descriptorCarrier(pdf: PDFDocument, dict: PDFDict): PDFDict {
  const descendants = dict.lookup(PDFName.of("DescendantFonts"));
  if (descendants === undefined) return dict;
  const resolved = descendants instanceof PDFRef ? pdf.context.lookup(descendants) : descendants;
  if (!(resolved instanceof PDFArray)) return dict;
  const first = resolved.get(0);
  const firstResolved = first instanceof PDFRef ? pdf.context.lookup(first, PDFDict) : first;
  return firstResolved instanceof PDFDict ? firstResolved : dict;
}

async function extractedText(bytes: Uint8Array): Promise<string[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    return content.items.flatMap((item) =>
      "str" in item && item.str.length > 0 ? [item.str] : [],
    );
  } finally {
    await task.destroy();
  }
}

/** Decoded content stream of one page: the operators pdf-lib wrote, including `Tf` and `Tj`. */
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

const TEXT = "Bundled face 0123 — ABC xyz";

describe("marketing font pack (#209)", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("registers the four families with the face counts #209 specifies", () => {
    const byFamily = new Map<string, number>();
    for (const face of BUNDLED_FONTS) {
      byFamily.set(face.family, (byFamily.get(face.family) ?? 0) + 1);
    }
    expect(byFamily.get("Montserrat")).toBe(4);
    expect(byFamily.get("Oswald")).toBe(2);
    expect(byFamily.get("Playfair Display")).toBe(4);
    expect(byFamily.get("Caveat")).toBe(2);
    expect(BUNDLED_FONTS).toHaveLength(28);
  });

  // 28 face x ~10 ms of measurement, 12 exports x 2, and 12 pdfjs parses. The work is a
  // correctness assertion, not a budget: the explicit ceiling is headroom on a loaded runner.
  for (const face of MARKETING_FACES) {
    it(`lays out and embeds ${face.stem} deterministically`, { timeout: 120_000 }, async () => {
      const requested: FontFaceRef = {
        family: face.family,
        weight: face.weight,
        style: face.italic ? "italic" : "normal",
      };
      const doc = faceDoc(requested, TEXT);
      const layout = layoutDocument(doc, registry);

      // The layout used the face we asked for — no substitution, no silent fallback.
      expect(layout.warnings).toEqual([]);
      const runs = layout.frames.flatMap((frame) => frame.lines.flatMap((line) => line.runs));
      expect(runs.length).toBeGreaterThan(0);
      for (const run of runs) {
        expect(run.resolvedFace.file).toBe(`${face.stem}.ttf`);
        expect(run.text.length).toBeGreaterThan(0);
      }
      const measured = runs.reduce((total, run) => total + run.widthPt, 0);
      expect(measured).toBeGreaterThan(0);

      // Laying out the same document again produces identical geometry and widths.
      const again = layoutDocument(faceDoc(requested, TEXT), registry);
      expect(again.frames).toEqual(layout.frames);

      // Two exports of the same layout are byte-identical (fixed dates, fixed /ID, sorted fonts).
      const first = await exportToPdf(doc, layout, FONT_OPTIONS);
      const second = await exportToPdf(doc, layout, FONT_OPTIONS);
      expect(sha256(second)).toBe(sha256(first));

      const pdf = await PDFDocument.load(first, { updateMetadata: false });
      const embedded = fontDictionaries(pdf).find((dict) => baseFontName(dict) === face.stem);
      expect(embedded, `${face.stem} is embedded`).toBeDefined();

      // A real embedded program: FontFile2 on the descriptor, not a reference to a system face.
      const carrier = descriptorCarrier(pdf, embedded as PDFDict);
      const descriptorValue = carrier.lookup(PDFName.of("FontDescriptor"));
      const descriptor =
        descriptorValue instanceof PDFRef
          ? pdf.context.lookup(descriptorValue, PDFDict)
          : descriptorValue;
      expect(descriptor).toBeInstanceOf(PDFDict);
      expect((descriptor as PDFDict).has(PDFName.of("FontFile2"))).toBe(true);

      // The content stream names the embedded subset, and draws the text with it.
      const content = contentStream(pdf);
      expect(content).toContain("Tf");
      expect(content).toMatch(/\/[^\s/]+ [\d.]+ Tf/);

      // An independent reader recovers the authored string from that subset.
      expect(await extractedText(first)).toEqual([TEXT]);
    });
  }
});
