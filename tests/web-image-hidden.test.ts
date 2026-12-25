/**
 * Hidden objects and image placement in the SVG page model (issue #50).
 *
 * The canvas is the first of two renderers that must agree on `visible: false`: a hidden object is
 * in the document and in the Layers list, but never in the picture. The second renderer (the PDF
 * exporter) is covered in `packages/pdf/test/objects.test.ts`; both are asserted here against a real
 * document so "hidden" cannot mean "hidden on screen but printed".
 *
 * The image half checks that what the document stores (`fit` / `cropOffset` / `scale`) is what the
 * model carries to the renderer, and that a cover fit reports the overflow the renderer clips.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";

import { layoutToSvgModel, type SvgImageModel } from "../apps/web/src/canvas/model.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";

function documentWithHiddenObjects(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "hidden-doc",
    title: "Hidden",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    },
    styles: { paragraph: {}, character: {} },
    stories: { body: { id: "body", paragraphs: [{ id: "p1", runs: [{ text: "Visible" }] }] } },
    pages: [
      {
        id: "pg1",
        objects: [
          {
            id: "photo",
            type: "image",
            x: 100,
            y: 200,
            width: 100,
            height: 50,
            assetId: "img1",
            fit: "cover",
            cropOffsetX: 0.5,
            cropOffsetY: -0.25,
            scale: 2,
          },
          {
            id: "photo-hidden",
            type: "image",
            x: 10,
            y: 10,
            width: 50,
            height: 50,
            assetId: "img1",
            visible: false,
          },
          {
            id: "text-hidden",
            type: "text",
            x: 20,
            y: 300,
            width: 200,
            height: 100,
            storyId: "body",
            visible: false,
          },
          {
            id: "shape-hidden",
            type: "shape",
            shapeKind: "rect",
            x: 30,
            y: 30,
            width: 80,
            height: 40,
            fillColor: "#ff0000",
            strokeColor: null,
            strokeWidthPt: 0,
            visible: false,
          },
          {
            id: "group",
            type: "group",
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            children: [
              {
                id: "group-hidden-child",
                type: "shape",
                shapeKind: "rect",
                x: 0,
                y: 0,
                width: 10,
                height: 10,
                fillColor: "#00ff00",
                strokeColor: null,
                strokeWidthPt: 0,
                visible: false,
              },
              {
                id: "group-visible-child",
                type: "shape",
                shapeKind: "rect",
                x: 5,
                y: 5,
                width: 10,
                height: 10,
                fillColor: "#0000ff",
                strokeColor: null,
                strokeWidthPt: 0,
              },
            ],
          },
        ],
      },
    ],
    assets: {
      img1: {
        id: "img1",
        filename: "photo.png",
        mimeType: "image/png",
        widthPx: 200,
        heightPx: 100,
        sha256: "a".repeat(64),
      },
    },
  });
}

async function modelFor(doc: Document) {
  const registry = await loadTestRegistry();
  const layout = layoutDocument(doc, registry);
  return layoutToSvgModel(doc, layout);
}

function imageWith(model: Awaited<ReturnType<typeof modelFor>>, id: string): SvgImageModel {
  const object = model.pages[0]?.objects.find(
    (entry): entry is SvgImageModel => entry.kind === "image" && entry.id === id,
  );
  if (object === undefined) throw new Error(`no image model ${id}`);
  return object;
}

describe("canvas model and hidden objects", () => {
  it("leaves every visible:false object out of the page model", async () => {
    const model = await modelFor(documentWithHiddenObjects());
    const ids = (model.pages[0]?.objects ?? []).map((object) => object.id);

    expect(ids).toContain("photo");
    expect(ids).toContain("group-visible-child");
    expect(ids).not.toContain("photo-hidden");
    expect(ids).not.toContain("text-hidden");
    expect(ids).not.toContain("shape-hidden");
    expect(ids).not.toContain("group-hidden-child");
  });

  it("draws the same document with the hidden objects flipped back on", async () => {
    const doc = documentWithHiddenObjects();
    const shown = doc.pages[0]!.objects.map((object) =>
      object.type === "group"
        ? {
            ...object,
            children: object.children.map((child) => ({ ...child, visible: true })),
          }
        : { ...object, visible: true },
    );
    const visibleDoc = parseDocument({ ...doc, pages: [{ ...doc.pages[0]!, objects: shown }] });
    const model = await modelFor(visibleDoc);
    const ids = (model.pages[0]?.objects ?? []).map((object) => object.id);

    expect(ids).toEqual(
      expect.arrayContaining(["photo", "photo-hidden", "text-hidden", "shape-hidden"]),
    );
    expect(ids).toContain("group-hidden-child");
  });

  it("carries the document's fit, crop and scale through to the renderer", async () => {
    const model = await modelFor(documentWithHiddenObjects());
    const image = imageWith(model, "photo");

    expect(image.fit).toBe("cover");
    expect(image.cropOffsetX).toBe(0.5);
    expect(image.cropOffsetY).toBe(-0.25);
    expect(image.scale).toBe(2);
    expect(image.box).toEqual({ x: 100, y: 200, width: 100, height: 50 });
    // 200×100 at cover scale 0.5 × 2 into 100×50 → 200×100, which overflows and must be clipped.
    expect(image.placed.width).toBe(200);
    expect(image.placed.height).toBe(100);
    expect(image.clip).toBe(true);
  });
});
