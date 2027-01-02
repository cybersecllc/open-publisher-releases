/**
 * Unit tests for the SVG page renderer's pure helpers (#24). No DOM: every assertion is on the
 * model `layoutToSvgModel` builds from a real document and a real `LayoutResult`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";

import {
  fitImagePlacement,
  layoutToSvgModel,
  pageObjectsFor,
  recoverFontSizePt,
  registryAdvanceAtUnitSize,
  type SvgImageModel,
  type SvgPageModel,
  type SvgShapeModel,
  type SvgTextModel,
} from "../apps/web/src/canvas/model.js";
import { INTER_REGULAR, loadTestRegistry } from "../packages/layout/test/helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(here, "..", "apps", "web", "src");

function testDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "svg-model-doc",
    title: "SVG model",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
      bleedPt: 9,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      footer: {
        id: "footer",
        paragraphs: [{ id: "f1", runs: [{ text: "Page {{pageNumber}}", fontSizePt: 9 }] }],
      },
      body: {
        id: "body",
        paragraphs: [
          { id: "p1", runs: [{ text: "Hello world", fontSizePt: 10 }] },
          { id: "p2", runs: [{ text: "Second line here", fontSizePt: 10 }] },
        ],
      },
    },
    masterPages: {
      master: {
        id: "master",
        name: "Master",
        objects: [
          {
            id: "m-shape",
            type: "shape",
            shapeKind: "rect",
            x: 0,
            y: 700,
            width: 612,
            height: 2,
            fillColor: "#e2e8f0",
            strokeColor: null,
            strokeWidthPt: 0,
          },
          {
            id: "m-text",
            type: "text",
            x: 36,
            y: 740,
            width: 540,
            height: 20,
            storyId: "footer",
          },
        ],
      },
    },
    pages: [
      {
        id: "pg1",
        masterPageId: "master",
        guides: [{ id: "gx", axis: "x", positionPt: 306 }],
        objects: [
          {
            id: "s1",
            type: "shape",
            shapeKind: "rect",
            x: 10,
            y: 20,
            width: 100,
            height: 50,
            fillColor: "#ff0000",
            strokeColor: null,
            strokeWidthPt: 0,
          },
          {
            id: "img1",
            type: "image",
            x: 100,
            y: 200,
            width: 120,
            height: 80,
            assetId: "a1",
          },
          {
            id: "t1",
            type: "text",
            x: 50,
            y: 60,
            width: 400,
            height: 300,
            storyId: "body",
          },
        ],
      },
    ],
    assets: {
      a1: {
        id: "a1",
        filename: "photo.png",
        mimeType: "image/png",
        widthPx: 200,
        heightPx: 100,
        sha256: "a".repeat(64),
      },
    },
  });
}

interface Fixture {
  readonly doc: Document;
  readonly layout: LayoutResult;
  readonly page: SvgPageModel;
}

async function fixture(): Promise<Fixture> {
  const registry = await loadTestRegistry();
  // The registry is parsed once per call; reuse it below through the model helper.
  const doc = testDocument();
  const layout = layoutDocument(doc, registry);
  const model = layoutToSvgModel(doc, layout, {
    advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
  });
  const page = model.pages[0];
  if (page === undefined) throw new Error("model has no page");
  return { doc, layout, page };
}

function textOf(page: SvgPageModel, id: string): SvgTextModel {
  const object = page.objects.find(
    (entry): entry is SvgTextModel => entry.kind === "text" && entry.id === id,
  );
  if (object === undefined) throw new Error(`no text model ${id}`);
  return object;
}

function shapeOf(page: SvgPageModel, id: string): SvgShapeModel {
  const object = page.objects.find((entry): entry is SvgShapeModel => entry.id === id);
  if (object === undefined) throw new Error(`no shape model ${id}`);
  return object;
}

function imageOf(page: SvgPageModel): SvgImageModel {
  const object = page.objects.find((entry): entry is SvgImageModel => entry.kind === "image");
  if (object === undefined) throw new Error("no image model");
  return object;
}

describe("layoutToSvgModel", () => {
  it("places every run at the layout engine's x and baseline (within 1e-6 pt)", async () => {
    const { layout, page } = await fixture();
    const frame = layout.frames.find((entry) => entry.frameId === "t1");
    expect(frame).toBeDefined();
    const body = textOf(page, "t1");
    expect(body.lines).toHaveLength(frame!.lines.length);

    frame!.lines.forEach((line, lineIndex) => {
      const model = body.lines[lineIndex]!;
      expect(Math.abs(model.baselineY - line.baselineY)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(model.x - line.x)).toBeLessThanOrEqual(1e-6);
      line.runs.forEach((run, runIndex) => {
        const runModel = model.runs[runIndex]!;
        expect(runModel.text).toBe(run.text);
        expect(Math.abs(runModel.x - run.x)).toBeLessThanOrEqual(1e-6);
        expect(Math.abs(runModel.widthPt - run.widthPt)).toBeLessThanOrEqual(1e-6);
        expect(runModel.faceFile).toBe(run.resolvedFace.file);
      });
    });
  });

  it("recovers each run's point size from its measured advance", async () => {
    const registry = await loadTestRegistry();
    const advance = registryAdvanceAtUnitSize(registry);
    const face = registry.resolveFace(INTER_REGULAR).info;
    const measured = registry.measure(INTER_REGULAR, "Hello", 10);
    const size = recoverFontSizePt(
      { text: "Hello", widthPt: measured.advanceWidthPt },
      advance,
      face,
    );
    expect(Math.abs(size - 10)).toBeLessThanOrEqual(1e-3);
  });

  it("carries the shape's page position and paint", async () => {
    const { page } = await fixture();
    const shape = shapeOf(page, "s1");
    expect(shape.kind).toBe("rect");
    if (shape.kind !== "rect") return;
    expect(shape.box).toEqual({ x: 10, y: 20, width: 100, height: 50 });
    expect(shape.fill?.color).toBe("#ff0000");
    expect(shape.fill?.opacity).toBe(1);
  });

  it("fits an image into its frame the way the PDF exporter does", async () => {
    const { page } = await fixture();
    const image = imageOf(page);
    expect(image.assetId).toBe("a1");
    expect(image.box).toEqual({ x: 100, y: 200, width: 120, height: 80 });
    // contain, 200×100 intrinsic into 120×80: scale 0.6 → 120×60, centred vertically.
    expect(image.placed).toEqual({ x: 100, y: 210, width: 120, height: 60 });
    expect(image.clip).toBe(false);

    const cover = fitImagePlacement(
      { width: 200, height: 100 },
      { x: 0, y: 0, width: 100, height: 100 },
      { fit: "cover", cropOffsetX: 0, cropOffsetY: 0 },
    );
    expect(cover).toEqual({ x: -50, y: 0, width: 200, height: 100 });

    const cropped = fitImagePlacement(
      { width: 200, height: 100 },
      { x: 0, y: 0, width: 100, height: 100 },
      { fit: "cover", cropOffsetX: 1, cropOffsetY: 0 },
    );
    expect(cropped.x).toBe(0);
    expect(cropped.width).toBe(200);
  });

  it("paints master-page content first, then the page's own objects", async () => {
    const { doc, page } = await fixture();
    const ids = page.objects.map((object) => object.id);
    expect(page.objects.some((object) => object.kind === "text" && object.id === "m-text")).toBe(
      true,
    );
    expect(ids.indexOf("m-shape")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("m-shape")).toBeLessThan(ids.indexOf("s1"));

    const masterText = textOf(page, "m-text");
    expect(masterText.lines.length).toBeGreaterThan(0);
    // Runs carry no inter-word spaces; the gap is implied by `x`, so re-join with a space.
    expect(masterText.lines[0]!.runs.map((run) => run.text).join(" ")).toBe("Page 1");

    const others = pageObjectsFor(doc, doc.pages[0]!);
    expect(others.map((object) => object.id).slice(0, 2)).toEqual(["m-shape", "m-text"]);
  });

  it("exposes guides, the trim box and the bleed box", async () => {
    const { page, doc } = await fixture();
    expect(page.trimBox).toEqual({ x: 0, y: 0, width: 612, height: 792 });
    expect(page.bleedBox).toEqual({ x: -9, y: -9, width: 630, height: 810 });
    expect(page.viewBox).toEqual(page.bleedBox);

    const explicit = page.guides.find((guide) => !guide.margin && guide.axis === "x");
    expect(explicit?.positionPt).toBe(306);
    const margins = page.guides.filter((guide) => guide.margin);
    expect(margins).toHaveLength(4);
    expect(margins.map((guide) => guide.positionPt).sort((a, b) => a - b)).toEqual([
      36,
      36,
      doc.pageSetup.widthPt - 36,
      doc.pageSetup.heightPt - 36,
    ]);
  });

  it("renders text frames with no layout entry as empty boxes rather than throwing", async () => {
    const doc = testDocument();
    const model = layoutToSvgModel(doc, { frames: [], tables: [], warnings: [] });
    const page = model.pages[0]!;
    expect(textOf(page, "t1").lines).toEqual([]);
    expect(model.fonts).toEqual([]);
  });
});

/** The guard: body text is never measured in the browser. Font loading may still measure. */
describe("canvas text-measurement guard", () => {
  const ALLOWED = /createFetchFontLoader|loadFontRegistry/;

  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry);
      return statSync(full).isDirectory() ? files(full) : [full];
    });
  }

  it("does not use measureText or getBoundingClientRect on body text", () => {
    const offenders: string[] = [];
    for (const file of files(WEB_SRC)) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      const source = readFileSync(file, "utf8");
      // measureText anywhere (except the font-loading probe) is text measurement. getBoundingClientRect
      // is only forbidden in the canvas: Pasteboard uses it to turn pointer events into document
      // coordinates, which measures a DOM element, not text.
      const inCanvas = path.relative(WEB_SRC, file).startsWith(`canvas${path.sep}`);
      const usesMeasureText = /measureText\s*\(/.test(source);
      const usesRect = inCanvas && /getBoundingClientRect\s*\(/.test(source);
      if (!usesMeasureText && !usesRect) continue;
      if (ALLOWED.test(source)) continue;
      offenders.push(path.relative(WEB_SRC, file));
    }
    expect(offenders).toEqual([]);
  });

  it("allows measureText only inside a font-loading probe, not merely in a font-loading file", () => {
    // The test above exempts a whole file that mentions the font loader, so a body-text
    // `measureText` added next to the loader passed it. The claim is positional: every
    // `measureText` call must sit inside a function that loads fonts (named for them, or calling
    // the loader), because anything else is the canvas measuring text layout owns.
    const offenders: string[] = [];
    for (const file of files(WEB_SRC)) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      const source = readFileSync(file, "utf8");
      if (!/measureText\s*\(/.test(source)) continue;
      const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );

      const insideProbe = (node: ts.Node): boolean => {
        let parent: ts.Node | undefined = node.parent;
        while (parent !== undefined) {
          if (ts.isFunctionLike(parent)) {
            const name =
              (parent as ts.FunctionLikeDeclaration & { readonly name?: ts.Node }).name?.getText(
                sourceFile,
              ) ?? "";
            if (
              /font/i.test(name) ||
              /createFetchFontLoader|loadFontRegistry/.test(parent.getText(sourceFile))
            ) {
              return true;
            }
          }
          parent = parent.parent;
        }
        return false;
      };

      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          /(^|\.)measureText$/.test(node.expression.getText(sourceFile)) &&
          !insideProbe(node)
        ) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          offenders.push(`${path.relative(WEB_SRC, file)}:${line}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(
      offenders,
      "these measureText calls are body-text measurement outside a font-loading probe — " +
        "layout is the single source of text geometry: " +
        offenders.join(", "),
    ).toEqual([]);
    // Headroom, not a relaxed comparison: this case parses every file under apps/web/src with the
    // TypeScript compiler, which crosses vitest's 5 s default in the 4-worker CI lane (GUARDS 86).
  }, 60_000);

  it("never renders body text through a foreignObject", () => {
    const offenders: string[] = [];
    for (const file of files(WEB_SRC)) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      // Strip comments so prose that names the element is not mistaken for a rendered one.
      const source = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      if (/<foreignObject[\s>]/.test(source)) {
        offenders.push(path.relative(WEB_SRC, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("star shape", () => {
  /** A document whose page holds one star, so the shape → polygon mapping is under test alone. */
  function starDocument(star: Record<string, unknown>): Document {
    const base = testDocument();
    const page = base.pages[0]!;
    return parseDocument({
      ...base,
      pages: [
        {
          ...page,
          objects: [
            {
              id: "star-1",
              type: "shape",
              shapeKind: "star",
              x: 100,
              y: 100,
              width: 80,
              height: 80,
              fillColor: "#ffcc00",
              strokeColor: null,
              strokeWidthPt: 0,
              ...star,
            },
          ],
        },
      ],
    });
  }

  it("draws a five-point star as a ten-vertex polygon", () => {
    const doc = starDocument({});
    const model = layoutToSvgModel(doc, { frames: [], tables: [], warnings: [] });
    const shape = model.pages[0]!.objects.find((entry) => entry.id === "star-1");
    expect(shape?.kind).toBe("polygon");
    if (shape?.kind !== "polygon") return;
    expect(shape.points).toHaveLength(10);
    // Outer points sit on the frame edge; inner ones are pulled in by the ratio.
    const centre = { x: 140, y: 140 };
    const radii = shape.points.map((point) => Math.hypot(point.x - centre.x, point.y - centre.y));
    expect(Math.max(...radii)).toBeCloseTo(40, 6);
    expect(Math.min(...radii)).toBeCloseTo(20, 6);
  });

  it("honours starPoints and the inner-radius ratio", () => {
    const doc = starDocument({ starPoints: 7, starInnerRadiusRatio: 0.75 });
    const model = layoutToSvgModel(doc, { frames: [], tables: [], warnings: [] });
    const shape = model.pages[0]!.objects.find((entry) => entry.id === "star-1");
    if (shape?.kind !== "polygon") throw new Error("star did not map to a polygon");
    expect(shape.points).toHaveLength(14);
    const radii = shape.points.map((point) => Math.hypot(point.x - 140, point.y - 140));
    expect(Math.min(...radii) / Math.max(...radii)).toBeCloseTo(0.75, 6);
  });
});
