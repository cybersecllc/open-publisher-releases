/**
 * Unit tests for the bundled icon library (#210).
 *
 * The contract this file pins is the one the issue names: **every** icon the picker can insert must
 * survive `@opub/pdf`'s SVG sanitizer with *no skipped constructs*. A warning is not harmless here —
 * `svg-unsupported` means the exporter dropped that element, so an icon that warns would look right
 * on the canvas and disappear (or paint half a glyph) in the PDF. Asserting `warnings` is empty for
 * all entries makes a future rounded/`style`d icon fail CI instead of shipping.
 *
 * The insert path is exercised for real: one `CreateObject` command through `DocumentStore` carries
 * the frame + asset entry (one undo), and `exportToPdf` paints the same bytes as vectors with no
 * `svg-*` warning.
 */
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import {
  DocumentSchema,
  DocumentStore,
  validateDocument,
  type AssetEntry,
  type Document,
} from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { exportToPdf, sanitizeSvg } from "@opub/pdf";

import {
  DEFAULT_ICON_COLOUR,
  ICONS,
  ICON_BODY_PATTERN,
  ICON_CATEGORIES,
  ICON_VIEW_BOX,
  sanitizeIconBody,
  filterIcons,
  findIcon,
  iconSvg,
  iconSvgBytes,
  matchesIcon,
  normalizeIconColour,
} from "../apps/web/src/lib/icons.js";
import { createObjectCommand } from "../apps/web/src/selection/objectActions.js";

describe("bundled icon library", () => {
  it("ships 40–60 icons with unique ids, a category and search keywords", () => {
    expect(ICONS.length).toBeGreaterThanOrEqual(40);
    expect(ICONS.length).toBeLessThanOrEqual(60);
    expect(new Set(ICONS.map((icon) => icon.id)).size).toBe(ICONS.length);

    const categories = new Set(ICON_CATEGORIES.map((entry) => entry.id));
    for (const icon of ICONS) {
      expect(icon.name.length).toBeGreaterThan(0);
      expect(categories.has(icon.category)).toBe(true);
      expect(icon.keywords.length).toBeGreaterThan(0);
      expect(icon.body.length).toBeGreaterThan(0);
    }
  });

  it("passes the @opub/pdf sanitizer with no skipped construct, for every icon", () => {
    for (const icon of ICONS) {
      const source = iconSvg(icon, DEFAULT_ICON_COLOUR);
      expect(source).toContain(`viewBox="0 0 ${ICON_VIEW_BOX} ${ICON_VIEW_BOX}"`);

      const result = sanitizeSvg(source);
      expect(result.warnings, `${icon.id} produced sanitizer warnings`).toEqual([]);
      expect(result.scene, `${icon.id} produced no scene`).not.toBeNull();
      expect(result.scene?.shapes.length, `${icon.id} drew no geometry`).toBeGreaterThan(0);
      expect(result.scene?.viewBox).toEqual({
        minX: 0,
        minY: 0,
        width: ICON_VIEW_BOX,
        height: ICON_VIEW_BOX,
      });
    }
  });

  it("paints the requested colour as stroke, and falls back for anything the exporter refuses", () => {
    const calendar = findIcon("calendar");
    expect(calendar).toBeDefined();

    const blue = sanitizeSvg(iconSvg(calendar!, "#1d4ed8"));
    expect(blue.warnings).toEqual([]);
    const strokes = blue.scene?.shapes.map((shape) => shape.stroke) ?? [];
    expect(strokes.length).toBeGreaterThan(0);
    for (const stroke of strokes) {
      expect(stroke).not.toBeNull();
      expect(stroke?.colour).toEqual({ r: 0x1d / 255, g: 0x4e / 255, b: 0xd8 / 255 });
      expect(stroke?.opacity).toBe(1);
    }

    // `#RRGGBBAA`, named colours and CSS variables are outside the exporter's allowlist.
    expect(normalizeIconColour("#1d4ed8ff")).toBe(DEFAULT_ICON_COLOUR);
    expect(normalizeIconColour("rebeccapurple")).toBe(DEFAULT_ICON_COLOUR);
    expect(normalizeIconColour("  #ABC  ")).toBe("#abc");
    expect(normalizeIconColour(DEFAULT_ICON_COLOUR)).toBe(DEFAULT_ICON_COLOUR);
  });

  it("holds every body to the geometry allowlist that guards the svg serialiser", () => {
    // `iconSvg` interpolates `body` into markup, so the allowlist is the injection guard: a body
    // that trips it would mean an icon could carry a tag, handler or attribute the exporter never
    // sanctioned. Asserting it here fails a future hand-authored icon instead of shipping it.
    for (const icon of ICONS) {
      expect(ICON_BODY_PATTERN.test(icon.body), `${icon.id} body outside the allowlist`).toBe(true);
      expect(sanitizeIconBody(icon.body)).toBe(icon.body);
    }

    for (const rejected of [
      "<script>alert(1)</script>",
      '<rect x="4" y="4" width="16" height="16" onload="alert(1)" />',
      '<rect x="4" y="4" width="16" height="16" transform="rotate(45)" />',
      "<style>rect { fill: red }</style>",
      '<foreignObject width="24" height="24" />',
      "<rect x=4 y=4 width=16 height=16 />",
      '<rect x="4" y="4" width="16" height="16" />" onload="alert(1)',
      "",
    ]) {
      expect(ICON_BODY_PATTERN.test(rejected), `allowlist admitted ${rejected}`).toBe(false);
      expect(() => sanitizeIconBody(rejected)).toThrow(/not whitelisted geometry/);
    }

    // The serialiser refuses a definition it would otherwise write as markup.
    expect(() => iconSvg({ ...ICONS[0]!, body: "<script>alert(1)</script>" })).toThrow(
      /not whitelisted geometry/,
    );
  });

  it("serialises deterministically, so an icon's asset sha256 is stable", () => {
    const calendar = findIcon("calendar");
    expect(calendar).toBeDefined();
    expect(iconSvg(calendar!)).toBe(iconSvg(calendar!, DEFAULT_ICON_COLOUR));
    expect(iconSvgBytes(calendar!)).toEqual(new TextEncoder().encode(iconSvg(calendar!)));
  });
});

describe("icon search", () => {
  it("finds the calendar by name, keyword and category", () => {
    expect(filterIcons(ICONS, "calendar", null).map((icon) => icon.id)).toEqual(["calendar"]);
    expect(filterIcons(ICONS, "date", null).map((icon) => icon.id)).toEqual(["calendar"]);
    expect(filterIcons(ICONS, "schedule", null).map((icon) => icon.id)).toEqual([
      "calendar",
      "clock",
    ]);
    expect(matchesIcon(findIcon("calendar")!, "CALENDAR")).toBe(true);
    expect(matchesIcon(findIcon("calendar")!, "")).toBe(true);
  });

  it("combines the category filter with the query and orders by name", () => {
    const shapes = filterIcons(ICONS, "", "shapes");
    expect(shapes.length).toBeGreaterThan(0);
    expect(shapes.every((icon) => icon.category === "shapes")).toBe(true);
    expect(shapes.map((icon) => icon.name)).toEqual(
      shapes.map((icon) => icon.name).sort((a, b) => a.localeCompare(b)),
    );

    expect(filterIcons(ICONS, "date", "business").map((icon) => icon.id)).toEqual(["calendar"]);
    expect(filterIcons(ICONS, "date", "media")).toEqual([]);
  });
});

/** A one-page US Letter document, as the editor's blank document would be. */
function blankDocument(): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "icons-doc",
    title: "Icon library",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "page-1", objects: [] }],
    assets: {},
  });
}

describe("inserting an icon", () => {
  it("creates the frame and its asset declaration in one command, undone in one step", () => {
    const before = blankDocument();
    const store = new DocumentStore({ initialDocument: before, now: () => 0 });
    const calendar = findIcon("calendar");
    expect(calendar).toBeDefined();
    const bytes = iconSvgBytes(calendar!, "#1d4ed8");
    const asset: AssetEntry = {
      id: "asset_icon_calendar",
      filename: "calendar.svg",
      mimeType: "image/svg+xml",
      sha256: "0".repeat(64),
    };

    store.execute(
      createObjectCommand({
        pageId: "page-1",
        id: "image_icon_1",
        kind: "image",
        pageSetup: store.getDocument().pageSetup,
        width: 96,
        height: 96,
        assetId: asset.id,
        asset,
      }),
    );

    const document = store.getDocument();
    expect(store.historySize).toBe(1);
    const objects = document.pages[0]?.objects ?? [];
    expect(objects).toHaveLength(1);
    expect(objects[0]?.type).toBe("image");
    expect((objects[0] as { assetId?: string }).assetId).toBe(asset.id);
    expect(document.assets[asset.id]).toBeDefined();
    expect(validateDocument(document)).toEqual([]);

    store.undo();
    expect(store.getDocument()).toEqual(before);

    store.redo();
    expect(store.getDocument().pages[0]?.objects[0]?.id).toBe("image_icon_1");
    // `bytes` is what the asset side-car stores; the export test below feeds the same bytes in.
    expect(bytes.length).toBeGreaterThan(0);
  });

  it("exports the inserted icon as vectors with no sanitizer warning", async () => {
    const document = blankDocument();
    const calendar = findIcon("calendar");
    expect(calendar).toBeDefined();
    const bytes = iconSvgBytes(calendar!, DEFAULT_ICON_COLOUR);
    const assetId = "asset_icon_calendar";
    const store = new DocumentStore({ initialDocument: document, now: () => 0 });
    store.execute(
      createObjectCommand({
        pageId: "page-1",
        id: "image_icon_export",
        kind: "image",
        pageSetup: document.pageSetup,
        width: 96,
        height: 96,
        assetId,
        asset: {
          id: assetId,
          filename: "calendar.svg",
          mimeType: "image/svg+xml",
          sha256: "0".repeat(64),
        },
      }),
    );

    const warnings: string[] = [];
    const pdf = await exportToPdf(
      store.getDocument(),
      layoutDocument(store.getDocument(), await loadRegistry()),
      {
        images: { [assetId]: bytes },
        onWarning: (warning) => warnings.push(`${warning.code}: ${warning.message}`),
      },
    );

    expect(warnings).toEqual([]);
    // A parsed PDF with one page: the icon painted as operators, not an empty document.
    const parsed = await PDFDocument.load(pdf, { updateMetadata: false });
    expect(parsed.getPageCount()).toBe(1);
    expect(pdf.length).toBeGreaterThan(500);
  });
});

/** The layout engine needs real font metrics only for text; an icon-only page needs none. */
async function loadRegistry() {
  const { loadTestRegistry } = await import("../packages/layout/test/helpers.js");
  return loadTestRegistry();
}
