/**
 * Page Parts, group 3 — the layout parts: Header Banner and Monthly Calendar Grid (#263).
 *
 * The banner spans the printable width; the calendar is a real table (7 columns, a header row and
 * six week rows) rather than a pile of frames, so its cells can be edited like any other table.
 * Both are asserted against the table shape rules `validateDocument` enforces — a grid whose
 * `colWidthsPt` disagrees with its `cols` would be a broken document, not a calendar.
 */
import { DocumentSchema, validateDocument, type Document, type ShapeObject } from "@opub/core";
import { describe, expect, it } from "vitest";

import { buildPagePart, pagePartSpec, type BuiltPagePart, type PagePartId } from "@opub/templates";

const LETTER = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
} as const;

/** US Letter's printable width, which the banner is designed to fill. */
const CONTENT_WIDTH_PT = LETTER.widthPt - LETTER.margins.inside - LETTER.margins.outside;

const LAYOUT_PART_IDS: readonly PagePartId[] = ["header-banner", "monthly-calendar"];

function built(id: PagePartId): BuiltPagePart {
  return buildPagePart({ partId: id, id: `part_${id}`, pageSetup: LETTER });
}

function documentWith(part: BuiltPagePart): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "page-parts-layout",
    title: "Page parts — layout",
    displayUnit: "pt",
    pageSetup: LETTER,
    styles: { paragraph: {}, character: {} },
    stories: part.stories,
    masterPages: {},
    pages: [{ id: "page-1", objects: [part.group] }],
    assets: {},
  });
}

describe.each(LAYOUT_PART_IDS)("%s", (id) => {
  it("builds a schema-valid, invariant-clean document", () => {
    const part = built(id);
    const doc = documentWith(part);
    expect(validateDocument(doc)).toEqual([]);
    expect(DocumentSchema.safeParse(doc).success).toBe(true);
  });

  it("declares geometry that fits the letter content width", () => {
    const spec = pagePartSpec(id)!;
    expect(spec.widthPt).toBeLessThanOrEqual(CONTENT_WIDTH_PT);
    expect(spec.widthPt).toBeGreaterThan(CONTENT_WIDTH_PT * 0.6);
    expect(built(id).scale).toBe(1);
  });
});

describe("header banner", () => {
  it("fills its width with a colour bar behind a title and a subtitle", () => {
    const part = built("header-banner");
    const spec = pagePartSpec("header-banner")!;
    const bar = part.group.children.find(
      (child): child is ShapeObject => child.type === "shape" && child.width === spec.widthPt,
    );
    expect(bar, "the banner needs a full-width bar").toBeDefined();
    expect(bar?.fillColor).toBeTruthy();

    const frames = part.group.children.filter((child) => child.type === "text");
    expect(frames).toHaveLength(2);
    const [title, subtitle] = frames;
    expect(title!.y).toBeLessThan(subtitle!.y);
    // Title and subtitle are painted on the bar, so they carry light text on the accent fill.
    const runs = Object.values(part.stories).flatMap((story) =>
      story.paragraphs.flatMap((paragraph) => paragraph.runs),
    );
    const bold = runs.filter((run) => run.fontWeight === 700);
    expect(bold).toHaveLength(1);
  });
});

describe("monthly calendar grid", () => {
  it("is one table with seven columns and a Sun–Sat header row", () => {
    const part = built("monthly-calendar");
    const tables = part.group.children.filter((child) => child.type === "table");
    expect(tables).toHaveLength(1);
    const table = tables[0];
    if (table?.type !== "table") throw new Error("expected a table");

    expect(table.cols).toBe(7);
    expect(table.rows).toBe(7);
    expect(table.colWidthsPt).toHaveLength(7);
    expect(table.rowHeightsPt).toHaveLength(7);
    expect(table.colWidthsPt.reduce((sum, width) => sum + width, 0)).toBeCloseTo(table.width, 6);
    expect(table.rowHeightsPt.reduce((sum, height) => sum + height, 0)).toBeCloseTo(
      table.height,
      6,
    );

    const header = table.cells[0]!.map((cell) => cell.text);
    expect(header).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
    // Header cells are the bold, filled row — the part's only header styling.
    expect(table.cells[0]!.every((cell) => cell.style.fontWeight === 700)).toBe(true);
  });

  it("numbers every day of the month exactly once, in week rows", () => {
    const part = built("monthly-calendar");
    const table = part.group.children.find((child) => child.type === "table");
    if (table?.type !== "table") throw new Error("expected a table");

    const days = table.cells
      .slice(1)
      .flat()
      .map((cell) => cell.text.trim())
      .filter((text) => text.length > 0)
      .map(Number);
    expect(days).toHaveLength(31);
    expect([...days].sort((a, b) => a - b)).toEqual(Array.from({ length: 31 }, (_, i) => i + 1));
  });
});
