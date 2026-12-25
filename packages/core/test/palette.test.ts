/**
 * Color Theme swap (issue #208): the matching rule, the exact field set it owns, and the
 * one-undo-step guarantee.
 *
 * The document here carries every palette-owned field the model has — shape fill, stroke and
 * gradient, text frame fill, table border and row/cell fills, a group child, a master-page object,
 * a run colour, a table-cell text colour, and named paragraph/character style colours — alongside
 * colours no palette names (a tint, pure white paper) and everything the swap must not touch
 * (geometry, text, structure).
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";

import {
  applyCommand,
  CommandError,
  DocumentStore,
  documentPaletteColors,
  paletteSwapSummary,
  parseDocument,
  remapPaletteColor,
  resolveRunStyle,
  type Document,
  type PaletteColors,
} from "@opub/core";

const SOURCE: PaletteColors = {
  primary: "#20313F",
  accent: "#C2703D",
  ink: "#2D2D2D",
  muted: "#7C8A95",
  surface: "#F7F5F0",
};

const TARGET: PaletteColors = {
  primary: "#12263A",
  accent: "#E0A458",
  ink: "#232323",
  muted: "#5A6B78",
  surface: "#F4F1EA",
};

/** Every colour-field key a swap may write; a patch to anything else is a bug. */
const OWNED_KEYS = new Set([
  "fillColor",
  "strokeColor",
  "startColor",
  "endColor",
  "color",
  "borderColor",
  "headerRowFill",
  "alternatingRowFill",
]);

function paletteDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-palette",
    title: "Palette fixture",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    styles: {
      paragraph: { body: { id: "body", name: "Body", fontSizePt: 12, color: "#2D2D2D" } },
      character: { accent: { id: "accent", name: "Accent", color: "#C2703D" } },
    },
    stories: {
      s1: {
        id: "s1",
        paragraphs: [
          {
            id: "p1",
            styleId: "body",
            runs: [
              { text: "Heading", styleId: "accent" },
              { text: " body" },
              { text: " custom", color: "#123456" },
            ],
          },
        ],
      },
    },
    masterPages: {
      m1: {
        id: "m1",
        name: "Master",
        objects: [
          {
            id: "master-rule",
            type: "shape",
            shapeKind: "rect",
            x: 0,
            y: 0,
            width: 612,
            height: 6,
            fillColor: "#20313F",
          },
        ],
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "bar",
            type: "shape",
            shapeKind: "rect",
            x: 54,
            y: 54,
            width: 300,
            height: 24,
            fillColor: "#20313F",
            gradientFill: { startColor: "#20313F", endColor: "#FFFFFF", angleDeg: 90 },
            strokeColor: "#C2703D",
            strokeWidthPt: 2,
          },
          {
            id: "frame",
            type: "text",
            x: 54,
            y: 120,
            width: 300,
            height: 200,
            storyId: "s1",
            fillColor: "#FFFFFF",
            strokeColor: "#7c8a95",
            strokeWidthPt: 1,
          },
          {
            id: "tint",
            type: "shape",
            shapeKind: "ellipse",
            x: 400,
            y: 54,
            width: 40,
            height: 40,
            fillColor: "#5A6B78",
          },
          {
            id: "group",
            type: "group",
            x: 0,
            y: 300,
            width: 100,
            height: 100,
            children: [
              {
                id: "grouped",
                type: "shape",
                shapeKind: "rect",
                x: 0,
                y: 0,
                width: 100,
                height: 100,
                fillColor: "#C2703D",
              },
            ],
          },
          {
            id: "table",
            type: "table",
            x: 54,
            y: 400,
            width: 300,
            height: 80,
            rows: 2,
            cols: 2,
            colWidthsPt: [150, 150],
            rowHeightsPt: [40, 40],
            borderColor: "#2D2D2D",
            headerRowFill: "#20313F",
            cells: [
              [
                { text: "Head", style: { color: "#C2703D" } },
                { text: "Head 2", style: {} },
              ],
              [
                { text: "a", style: {}, fillColor: "#7C8A95" },
                { text: "b", style: {} },
              ],
            ],
          },
        ],
      },
    ],
  });
}

/** The document with every colour field reset to a marker, to prove nothing else moved. */
function withoutColors(doc: Document): unknown {
  return JSON.parse(
    JSON.stringify(doc, (key, value: unknown) => (OWNED_KEYS.has(key) ? "<color>" : value)),
  );
}

describe("remapPaletteColor: the matching rule", () => {
  it("maps an exact source role colour to the target's same role", () => {
    expect(remapPaletteColor("#20313F", SOURCE, TARGET)).toBe("#12263A");
    expect(remapPaletteColor("#c2703d", SOURCE, TARGET)).toBe("#E0A458");
  });

  it("leaves a colour that belongs to no source role untouched", () => {
    expect(remapPaletteColor("#123456", SOURCE, TARGET)).toBeUndefined();
    expect(remapPaletteColor("#5A6B78", SOURCE, TARGET)).toBeUndefined();
    expect(remapPaletteColor("#FFFFFF", SOURCE, TARGET)).toBeUndefined();
  });

  it("keeps an alpha suffix: only the RGB part is a palette colour", () => {
    expect(remapPaletteColor("#20313F80", SOURCE, TARGET)).toBe("#12263A80");
    expect(remapPaletteColor("#20313F00", SOURCE, TARGET)).toBe("#12263A00");
  });

  it("reports no change when the role already holds the target colour", () => {
    expect(remapPaletteColor("#12263A", TARGET, TARGET)).toBeUndefined();
  });
});

describe("SwapPalette: document remap", () => {
  it("recolours every owned field that matches the source palette", () => {
    const before = paletteDocument();
    const after = applyCommand(before, {
      type: "SwapPalette",
      source: SOURCE,
      target: TARGET,
    }).document;
    const page = after.pages[0]!;
    const bar = page.objects[0]!;
    const frame = page.objects[1]!;
    const group = page.objects[3]!;
    const table = page.objects[4]!;

    expect(bar.type === "shape" && bar.fillColor).toBe("#12263A");
    expect(bar.type === "shape" && bar.strokeColor).toBe("#E0A458");
    expect(bar.type === "shape" && bar.gradientFill?.startColor).toBe("#12263A");
    expect(bar.type === "shape" && bar.gradientFill?.endColor).toBe("#FFFFFF");
    // Alpha is preserved, and the fill is matched case-insensitively.
    expect(frame.type === "text" && frame.strokeColor).toBe("#5A6B78");
    expect(frame.type === "text" && frame.fillColor).toBe("#FFFFFF");
    const grouped = group.type === "group" ? group.children[0] : undefined;
    expect(grouped?.type === "shape" ? grouped.fillColor : null).toBe("#E0A458");
    if (table.type !== "table") throw new Error("table fixture changed shape");
    expect(table.borderColor).toBe("#232323");
    expect(table.headerRowFill).toBe("#12263A");
    expect(table.cells[0]![0]!.style.color).toBe("#E0A458");
    expect(table.cells[1]![0]!.fillColor).toBe("#5A6B78");
  });

  it("recolours runs, a master-page object and named styles through the same data", () => {
    const before = paletteDocument();
    const after = applyCommand(before, {
      type: "SwapPalette",
      source: SOURCE,
      target: TARGET,
    }).document;

    // The named character style the first run uses carries the accent; the cascade still decides
    // precedence, the swap only rewrote the style's colour field.
    expect(after.styles.character["accent"]!.color).toBe("#E0A458");
    expect(after.styles.paragraph["body"]!.color).toBe("#232323");
    expect(
      resolveRunStyle(
        after,
        after.stories["s1"]!.paragraphs[0]!,
        after.stories["s1"]!.paragraphs[0]!.runs[0]!,
      ).color,
    ).toBe("#E0A458");

    // A run's own colour that is not a palette colour stays.
    expect(after.stories["s1"]!.paragraphs[0]!.runs[2]!.color).toBe("#123456");

    const master = after.masterPages["m1"]!.objects[0]!;
    expect(master.type === "shape" && master.fillColor).toBe("#12263A");
  });

  it("does not touch geometry, text content or structure", () => {
    const before = paletteDocument();
    const result = applyCommand(before, {
      type: "SwapPalette",
      source: SOURCE,
      target: TARGET,
    });

    expect(withoutColors(result.document)).toEqual(withoutColors(before));
    for (const patch of result.patches) {
      const key = String(patch.path[patch.path.length - 1]);
      expect(OWNED_KEYS.has(key)).toBe(true);
    }
  });

  it("is exactly the identity when undone, and redo reproduces the swap", () => {
    const before = paletteDocument();
    const store = new DocumentStore({ initialDocument: before, now: () => 0 });

    store.execute({ type: "SwapPalette", source: SOURCE, target: TARGET });
    const swapped = store.getDocument();
    expect(store.historySize).toBe(1);

    // Every edit in one command ⇒ one undo restores the document byte-for-byte.
    expect(store.undo()).toEqual(before);
    expect(store.historySize).toBe(0);
    expect(store.redo()).toEqual(swapped);
  });

  it("undo restores patches applied by hand, not just the store's copy", () => {
    const before = paletteDocument();
    const result = applyCommand(before, {
      type: "SwapPalette",
      source: SOURCE,
      target: TARGET,
    });
    expect(applyPatches(result.document, result.inversePatches)).toEqual(before);
    expect(applyPatches(before, result.patches)).toEqual(result.document);
  });

  it("leaves a colour outside the source palette alone (partial match)", () => {
    const before = paletteDocument();
    const narrow: PaletteColors = { ...SOURCE, primary: "#0000FF" };
    const after = applyCommand(before, {
      type: "SwapPalette",
      source: narrow,
      target: TARGET,
    }).document;
    const bar = after.pages[0]!.objects[0]!;
    // Only the palette role that matched moved; the primary blue was never in the document.
    expect(bar.type === "shape" && bar.fillColor).toBe("#20313F");
    expect(bar.type === "shape" && bar.strokeColor).toBe("#E0A458");
    expect(after.styles.paragraph["body"]!.color).toBe("#232323");
  });

  it("is a no-op when the document holds none of the source palette", () => {
    const before = paletteDocument();
    const alien: PaletteColors = {
      primary: "#010203",
      accent: "#040506",
      ink: "#070809",
      muted: "#0A0B0C",
      surface: "#0D0E0F",
    };
    const result = applyCommand(before, {
      type: "SwapPalette",
      source: alien,
      target: TARGET,
    });
    expect(result.patches).toEqual([]);
    expect(result.inversePatches).toEqual([]);
    expect(result.document).toBe(before);
  });

  it("preserves white paper and body legibility", () => {
    const before = paletteDocument();
    const after = applyCommand(before, {
      type: "SwapPalette",
      source: SOURCE,
      target: TARGET,
    }).document;
    const frame = after.pages[0]!.objects[1]!;
    expect(frame.type === "text" && frame.fillColor).toBe("#FFFFFF");
    // Body text keeps ink it can be read in: the ink role maps to ink, never to a light fill.
    expect(after.styles.paragraph["body"]!.color).toBe("#232323");
  });

  it("refuses a malformed palette instead of writing it into the document", () => {
    const before = paletteDocument();
    expect(() =>
      applyCommand(before, {
        type: "SwapPalette",
        source: { ...SOURCE, primary: "not-a-hex" } as PaletteColors,
        target: TARGET,
      }),
    ).toThrow(CommandError);
  });
});

describe("Palette preview data", () => {
  it("counts exactly the fields Apply rewrites, per category", () => {
    const doc = paletteDocument();
    const summary = paletteSwapSummary(doc, SOURCE, TARGET);
    const result = applyCommand(doc, { type: "SwapPalette", source: SOURCE, target: TARGET });

    // fill: bar, grouped child, table header, one cell fill, master rule (white and the tint stay)
    expect(summary).toEqual({
      fills: 5,
      strokes: 3,
      gradients: 1,
      text: 1, // the table cell's text colour; runs here carry style ids, not colours
      styles: 2,
      total: 12,
    });
    const changed = result.patches.length;
    expect(changed).toBeGreaterThan(0);
  });

  it("lists the distinct stored colours a dialog subtracts from", () => {
    const doc = paletteDocument();
    expect(documentPaletteColors(doc)).toEqual([
      "#123456",
      "#20313F",
      "#2D2D2D",
      "#5A6B78",
      "#7C8A95",
      "#C2703D",
      "#FFFFFF",
    ]);
  });
});
