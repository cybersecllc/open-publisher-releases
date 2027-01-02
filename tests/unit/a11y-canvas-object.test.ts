/**
 * A selected image's alt text and a selected table's headers reach assistive technology
 * (#727, audit item A13).
 *
 * `docs/ACCESSIBILITY.md` §4 recorded that non-text objects described only their kind: an image
 * announced "image" even when the author had written `altText`, and a table announced "table"
 * even when its leading `headerRows` already carried column labels in the document model. The fix
 * is a second bounded `sr-only` region (`data-testid="canvas-object"`, id `canvas-object-<page>`)
 * named by the pane's `aria-describedby`, derived from the document model only — the alt text and
 * `cell.text` values the author wrote, never `LayoutResult` and never a re-measure.
 *
 * The repo's vitest environment is `node` with no jsdom, but `react-dom/server` is available, so
 * `PageView` is rendered to static markup for each selection state and the aria wiring is checked
 * on the real output. The pure rule and the "document model only" constraint are asserted on the
 * module as well.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { CANVAS_TEXT_CAP, CANVAS_TEXT_ELLIPSIS } from "../../apps/web/src/a11y/canvasText.js";
import { selectedCanvasObjectAnnouncement } from "../../apps/web/src/a11y/canvasObject.js";
import { PageView } from "../../apps/web/src/components/PageView.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { loadTestRegistry } from "../../packages/layout/test/helpers.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function sourceOf(...segments: string[]): string {
  return readFileSync(path.join(root, ...segments), "utf8");
}

const PAGE_SETUP = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
} as const;

const ALT = "a red bicycle leaning on a wall";

/**
 * One page whose objects cover every branch: an image with alt text, an image without, a table
 * with one header row, a table without headers, a shape (nothing to announce), and a text frame
 * (the `canvasText` mirror's subject, which must not gain an object region).
 */
function fixture(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "a13-nontext-doc",
    title: "Canvas object",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    styles: { paragraph: {}, character: {} },
    stories: {
      "story-a": { id: "story-a", paragraphs: [{ id: "a-p1", runs: [{ text: "Words" }] }] },
    },
    masterPages: {},
    pages: [
      {
        id: "pg-1",
        objects: [
          {
            id: "img-alt",
            type: "image",
            x: 40,
            y: 40,
            width: 120,
            height: 90,
            assetId: "asset-a",
            altText: ALT,
          },
          {
            id: "img-bare",
            type: "image",
            x: 200,
            y: 40,
            width: 120,
            height: 90,
            assetId: "asset-b",
          },
          {
            id: "img-empty-alt",
            type: "image",
            x: 360,
            y: 40,
            width: 120,
            height: 90,
            assetId: "asset-c",
            altText: "",
          },
          tableObject("tbl-header", 1),
          tableObject("tbl-bare", 0),
          { id: "shape-1", type: "shape", shapeKind: "rect", x: 40, y: 600, width: 60, height: 40 },
          {
            id: "grp-1",
            type: "group",
            x: 40,
            y: 500,
            width: 100,
            height: 60,
            children: [
              {
                id: "img-in-group",
                type: "image",
                x: 0,
                y: 0,
                width: 100,
                height: 60,
                assetId: "asset-d",
                altText: "grouped photo",
              },
            ],
          },
          {
            id: "tf-a",
            type: "text",
            x: 40,
            y: 680,
            width: 200,
            height: 80,
            storyId: "story-a",
          },
        ],
      },
    ],
    assets: {},
  });
}

/** A 3x3 table whose first row reads Name / Price / Date. */
function tableObject(id: string, headerRows: number): Record<string, unknown> {
  const cells = [
    ["Name", "Price", "Date"],
    ["Widget", "12.00", "2026-01-01"],
    ["Gadget", "34.50", "2026-02-02"],
  ];
  return {
    id,
    type: "table",
    x: 40,
    y: 300,
    width: 240,
    height: 66,
    rows: 3,
    cols: 3,
    colWidthsPt: [80, 80, 80],
    rowHeightsPt: [22, 22, 22],
    cells: cells.map((row) => row.map((text) => ({ text }))),
    borderColor: "#000000",
    borderWidthPt: 1,
    headerRows,
  };
}

/** The fixture with `img-alt`'s alt text long enough to hit the announcement cap. */
function longAltFixture(alt: string): Document {
  const doc = fixture();
  const page = doc.pages[0];
  if (page === undefined) throw new Error("fixture has a page");
  const objects = page.objects.map((object) =>
    object.id === "img-alt" && object.type === "image" ? { ...object, altText: alt } : object,
  );
  return { ...doc, pages: [{ ...page, objects }] };
}

describe("selected-object canvas announcement (#727 A13)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = fixture();
    layout = layoutDocument(doc, registry);
  });

  /** Renders page 1 with `selected` as the pane's selection, through the component the app mounts. */
  function renderPage(selected: readonly string[]): string {
    useDocumentStore.getInitialState().selectedObjectIds = [...selected];
    const page = doc.pages[0];
    if (page === undefined) throw new Error("fixture has a page");
    return renderToStaticMarkup(
      createElement(PageView, {
        document: doc,
        page,
        index: 0,
        active: true,
        widthPt: PAGE_SETUP.widthPt,
        heightPt: PAGE_SETUP.heightPt,
        topPt: 0,
        leftPt: 0,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        label: "Page 1",
        layout,
        registry,
        showGrid: false,
        gridPt: 12,
      }),
    );
  }

  /** The rendered object region's content, or `null` when it is not rendered. */
  function objectRegion(markup: string): string | null {
    const match = /<div id="canvas-object-pg-1"[^>]*>([\s\S]*?)<\/div>/u.exec(markup);
    return match?.[1] ?? null;
  }

  /** The `aria-describedby` token list on the page pane. */
  function describedBy(markup: string): string[] {
    const match = /data-testid="page"[^>]*aria-describedby="([^"]*)"/u.exec(markup);
    return match?.[1]?.split(/\s+/u).filter((id) => id !== "") ?? [];
  }

  it("announces the selected image's alt text verbatim and wires aria-describedby to it", () => {
    const markup = renderPage(["img-alt"]);

    expect(objectRegion(markup)).toBe(`Image: ${ALT}`);
    expect(markup).toContain('data-testid="canvas-object"');
    expect(markup).toContain('data-object-id="img-alt"');
    expect(markup).toContain('data-truncated="false"');
    // The text mirror is for text frames; an image must not mount one.
    expect(markup).not.toContain('data-testid="canvas-text"');

    const ids = describedBy(markup);
    expect(ids).toContain("canvas-object-pg-1");
    for (const id of ids) expect(markup).toContain(`id="${id}"`);
  });

  it("finds a selected image inside a group, the descent selection itself uses", () => {
    const markup = renderPage(["img-in-group"]);
    expect(objectRegion(markup)).toBe("Image: grouped photo");
    expect(markup).toContain('data-object-id="img-in-group"');
  });

  it("announces nothing for a selected group — it holds no content of its own", () => {
    expect(objectRegion(renderPage(["grp-1"]))).toBeNull();
  });

  it("announces nothing for an image without alt text — the kind label is all there is", () => {
    // `altText` absent and `altText: ""` both mean "no alt": neither invents a description.
    for (const id of ["img-bare", "img-empty-alt"]) {
      const markup = renderPage([id]);
      expect(objectRegion(markup), id).toBeNull();
      expect(describedBy(markup), id).not.toContain("canvas-object-pg-1");
      expect(
        describedBy(markup).every((token) => markup.includes(`id="${token}"`)),
        id,
      ).toBe(true);
    }
  });

  it("announces a table's headers in column order plus its dimensions", () => {
    const markup = renderPage(["tbl-header"]);
    expect(objectRegion(markup)).toBe("Table, 3 columns by 3 rows. Headers: Name, Price, Date.");
    expect(describedBy(markup)).toContain("canvas-object-pg-1");
  });

  it("announces a table's dimensions only when it has no header rows", () => {
    const markup = renderPage(["tbl-bare"]);
    const region = objectRegion(markup);
    expect(region).toBe("Table, 3 columns by 3 rows.");
    expect(region).not.toContain("Headers:");
  });

  it("is absent for an empty selection, a multi selection and a shape", () => {
    expect(objectRegion(renderPage([]))).toBeNull();

    const multi = renderPage(["img-alt", "tbl-header"]);
    expect(objectRegion(multi)).toBeNull();
    expect(describedBy(multi)).not.toContain("canvas-object-pg-1");

    // A shape has no content of its own: its option keeps announcing only its kind.
    expect(objectRegion(renderPage(["shape-1"]))).toBeNull();
    // A text frame is the text mirror's subject, not this one's.
    expect(objectRegion(renderPage(["tf-a"]))).toBeNull();
  });

  it("caps a long alt text without splitting a surrogate pair", () => {
    const alt = "😀".repeat(CANVAS_TEXT_CAP + 1);
    const long = longAltFixture(alt);
    const announcement = selectedCanvasObjectAnnouncement(long.pages[0]?.objects ?? [], [
      "img-alt",
    ]);
    expect(announcement).not.toBeNull();
    expect(announcement?.truncated).toBe(true);
    expect(announcement?.fullLength).toBe(Array.from(`Image: ${alt}`).length);
    expect(Array.from(announcement?.text ?? "")).toHaveLength(CANVAS_TEXT_CAP + 1);
    const characters = Array.from(announcement?.text ?? "");
    expect(characters.at(-1)).toBe(CANVAS_TEXT_ELLIPSIS);
    // The last kept character is the whole emoji, not a lone high surrogate.
    expect(characters.at(-2)).toBe("😀");
    expect(announcement?.text).not.toContain("\uFFFD");
  });

  it("derives the announcement from the document model, never from layout or a re-measure", () => {
    const module = sourceOf("apps", "web", "src", "a11y", "canvasObject.ts");
    // The cap is shared with the text mirror, not copied.
    expect(module).toContain('from "./canvasText.js"');
    expect(module).toContain("capCanvasText(");
    expect(module).not.toContain("CANVAS_TEXT_CAP =");
    // No layout import, no measurement, no SVG: the ways a second source could sneak in.
    expect(module).not.toMatch(/from "@opub\/layout"/u);
    expect(module).not.toContain("measureText(");
    expect(module).not.toContain("LayoutResult");
    expect(module).not.toContain("LayoutRun");
    // The pane mounts the region and names it from `aria-describedby`.
    const view = sourceOf("apps", "web", "src", "components", "PageView.tsx");
    expect(view).toContain("selectedCanvasObjectAnnouncement");
    expect(view).toContain('data-testid="canvas-object"');
    expect(view).toContain("canvasObjectId");
  });
});
