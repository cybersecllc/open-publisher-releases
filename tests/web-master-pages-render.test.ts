/**
 * Watermark master rendering (#34).
 *
 * The schema carries `masterPages[id].watermark`, but a flag is not a rendering: a watermark master
 * must paint behind the page's own objects at reduced opacity. These tests pin that contract on the
 * pure SVG model — no DOM — so the gate can prove it before the Playwright spec in
 * `tests/e2e/master-pages.spec.ts` runs in CI.
 *
 * Non-watermark masters and the page's own objects stay fully opaque; only the objects that came
 * from a `watermark: true` master are faded, and each object's own `opacity` still multiplies in.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";

import {
  layoutToSvgModel,
  type SvgPageModel,
  type SvgTextModel,
} from "../apps/web/src/canvas/model.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";

const PAGE_W = 612;
const PAGE_H = 792;

interface Options {
  /** `opacity` on the watermark text frame itself, on top of the master-level fade. */
  readonly watermarkObjectOpacity?: number;
}

/** Three pages: one watermark master, one plain master, one with no master. */
function masterDocument(options: Options = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "watermark-render-doc",
    title: "Watermark rendering",
    displayUnit: "pt",
    pageSetup: {
      widthPt: PAGE_W,
      heightPt: PAGE_H,
      facingPages: false,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      watermark: {
        id: "watermark",
        paragraphs: [
          {
            id: "wm-p1",
            align: "center",
            runs: [{ text: "CONFIDENTIAL", fontSizePt: 48, fontWeight: 700 }],
          },
        ],
      },
      body: {
        id: "body",
        paragraphs: [{ id: "b-p1", runs: [{ text: "Body copy", fontSizePt: 12 }] }],
      },
      plain: {
        id: "plain",
        paragraphs: [{ id: "plain-p1", runs: [{ text: "HEADER", fontSizePt: 10 }] }],
      },
    },
    masterPages: {
      "mp-water": {
        id: "mp-water",
        name: "Confidential",
        watermark: true,
        objects: [
          {
            id: "wm-text",
            type: "text",
            x: 36,
            y: 300,
            width: 540,
            height: 120,
            storyId: "watermark",
            ...(options.watermarkObjectOpacity === undefined
              ? {}
              : { opacity: options.watermarkObjectOpacity }),
          },
          {
            id: "wm-rule",
            type: "shape",
            shapeKind: "rect",
            x: 36,
            y: 700,
            width: 540,
            height: 2,
            fillColor: "#94a3b8",
            strokeColor: null,
            strokeWidthPt: 0,
          },
        ],
      },
      "mp-plain": {
        id: "mp-plain",
        name: "Plain",
        objects: [
          {
            id: "plain-text",
            type: "text",
            x: 36,
            y: 36,
            width: 540,
            height: 20,
            storyId: "plain",
          },
        ],
      },
    },
    pages: [
      {
        id: "p1",
        masterPageId: "mp-water",
        guides: [],
        objects: [
          {
            id: "page-body",
            type: "text",
            x: 36,
            y: 100,
            width: 540,
            height: 300,
            storyId: "body",
          },
        ],
      },
      { id: "p2", masterPageId: "mp-plain", guides: [], objects: [] },
      { id: "p3", masterPageId: null, guides: [], objects: [] },
    ],
    assets: {},
  });
}

interface Rendered {
  readonly doc: Document;
  readonly layout: LayoutResult;
  readonly pages: readonly SvgPageModel[];
}

async function render(options: Options = {}): Promise<Rendered> {
  const registry = await loadTestRegistry();
  const doc = masterDocument(options);
  const layout = layoutDocument(doc, registry);
  const model = layoutToSvgModel(doc, layout);
  return { doc, layout, pages: model.pages };
}

function textOf(page: SvgPageModel, id: string): SvgTextModel {
  const object = page.objects.find(
    (entry): entry is SvgTextModel => entry.kind === "text" && entry.id === id,
  );
  if (object === undefined) throw new Error(`no text model ${id}`);
  return object;
}

describe("watermark masters", () => {
  it("paints the watermark behind the page's own objects at reduced opacity", async () => {
    const { pages } = await render();
    const page = pages[0]!;
    const ids = page.objects.map((object) => object.id);

    // Paint order: master objects first, the page's own content on top.
    expect(ids.indexOf("wm-text")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("wm-text")).toBeLessThan(ids.indexOf("page-body"));

    expect(textOf(page, "wm-text").opacity).toBeCloseTo(0.15, 6);
    const rule = page.objects.find((object) => object.kind === "rect" && object.id === "wm-rule");
    if (rule === undefined || rule.kind !== "rect") throw new Error("no wm-rule rect model");
    expect(rule.fill?.opacity).toBeCloseTo(0.15, 6);
    expect(rule.opacity).toBeCloseTo(0.15, 6);
  });

  it("keeps a plain master and the page's own objects fully opaque", async () => {
    const { pages } = await render();
    const waterPage = pages[0]!;
    const plainPage = pages[1]!;

    expect(textOf(waterPage, "page-body").opacity).toBe(1);
    expect(textOf(plainPage, "plain-text").opacity).toBe(1);
    expect(waterPage.objects.every((object) => object.id !== "plain-text")).toBe(true);
    expect(plainPage.objects.every((object) => object.id !== "wm-text")).toBe(true);
  });

  it("multiplies the master fade by the object's own opacity", async () => {
    const { pages } = await render({ watermarkObjectOpacity: 0.5 });
    expect(textOf(pages[0]!, "wm-text").opacity).toBeCloseTo(0.075, 6);
  });

  it("does not paint a watermark master on pages that do not name it", async () => {
    const { pages } = await render();
    expect(pages[2]!.objects).toEqual([]);
  });
});
