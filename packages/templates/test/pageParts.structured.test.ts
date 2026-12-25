/**
 * Page Parts, group 2 — the structured parts: Event Info Box, Tear-Off Coupon and Stat Strip
 * (#263).
 *
 * These are the parts with a fixed internal skeleton: labelled rows, a perforation and an expiry,
 * three aligned figures. The assertions are about that skeleton — a coupon without a dashed cut
 * line is a rectangle, an event box without its three rows is a text frame — plus the same schema
 * and invariant contract the text parts carry.
 */
import { DocumentSchema, validateDocument, type Document } from "@opub/core";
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

const STRUCTURED_PART_IDS: readonly PagePartId[] = [
  "event-info-box",
  "tear-off-coupon",
  "stat-strip",
];

function built(id: PagePartId): BuiltPagePart {
  return buildPagePart({ partId: id, id: `part_${id}`, pageSetup: LETTER });
}

function documentWith(part: BuiltPagePart): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "page-parts-structured",
    title: "Page parts — structured",
    displayUnit: "pt",
    pageSetup: LETTER,
    styles: { paragraph: {}, character: {} },
    stories: part.stories,
    masterPages: {},
    pages: [{ id: "page-1", objects: [part.group] }],
    assets: {},
  });
}

/** Flattened paragraph text of one part, in build order. */
function allText(part: BuiltPagePart): string[] {
  return Object.values(part.stories)
    .flatMap((story) => story.paragraphs)
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""));
}

describe.each(STRUCTURED_PART_IDS)("%s", (id) => {
  it("is declared with a title and fits its own design box", () => {
    const spec = pagePartSpec(id);
    expect(spec).toBeDefined();
    expect(spec?.title.length ?? 0).toBeGreaterThan(3);

    const part = built(id);
    expect(part.scale).toBe(1);
    expect(part.group.width).toBe(spec!.widthPt);
    expect(part.group.height).toBe(spec!.heightPt);
    for (const child of part.group.children) {
      expect(child.x + child.width, child.id).toBeLessThanOrEqual(spec!.widthPt + 1e-9);
      expect(child.y + child.height, child.id).toBeLessThanOrEqual(spec!.heightPt + 1e-9);
      if (child.type === "shape" && (child.shapeKind === "line" || child.shapeKind === "arrow")) {
        // A line is a stroked segment with no interior, so the schema allows one axis to be exactly
        // 0 as long as the other still has length — this is the coupon's 0 pt-wide perforation, and
        // `checkDimensions` in @opub/core is the rule being mirrored here.
        expect(child.width === 0 || child.width >= 1, child.id).toBe(true);
        expect(child.height === 0 || child.height >= 1, child.id).toBe(true);
        expect(child.width >= 1 || child.height >= 1, child.id).toBe(true);
      } else {
        expect(child.width, child.id).toBeGreaterThanOrEqual(1);
        expect(child.height, child.id).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("builds a validateDocument-clean document", () => {
    const part = built(id);
    const doc = documentWith(part);
    expect(validateDocument(doc)).toEqual([]);
    expect(DocumentSchema.safeParse(doc).success).toBe(true);
  });
});

describe("event info box", () => {
  it("separates the date, the time and the venue into their own paragraphs", () => {
    const part = built("event-info-box");
    const paragraphs = allText(part);
    expect(paragraphs.length).toBeGreaterThanOrEqual(3);
    // A date, a time and a place — each line is edited on its own, which is the point of the part.
    expect(paragraphs.some((line) => /\b(mon|tue|wed|thu|fri|sat|sun)/i.test(line))).toBe(true);
    expect(paragraphs.some((line) => /\d{1,2}[:.]\d{2}/.test(line))).toBe(true);
    expect(paragraphs.some((line) => /road|lane|street|venue|hall/i.test(line))).toBe(true);
  });

  it("gives the details a tinted card and an accent rule", () => {
    const part = built("event-info-box");
    const shapes = part.group.children.filter((child) => child.type === "shape");
    expect(shapes.length).toBeGreaterThanOrEqual(2);
    const card = shapes.find((shape) => shape.width > 100 && shape.height > 80);
    expect(card?.fillColor).toBeTruthy();
  });
});

describe("tear-off coupon", () => {
  it("draws a dashed cut line around the offer", () => {
    const part = built("tear-off-coupon");
    const dashed = part.group.children.filter(
      (child) =>
        child.type === "shape" && child.strokeDash !== undefined && child.strokeDash.length >= 2,
    );
    expect(dashed.length).toBeGreaterThanOrEqual(1);
    // A perimeter and a perforation: the tear-off half of "tear-off coupon".
    expect(dashed.length).toBeGreaterThanOrEqual(2);
  });

  it("states the offer and its expiry", () => {
    const part = built("tear-off-coupon");
    const text = allText(part).join(" | ");
    expect(text).toMatch(/\d+%|off/i);
    expect(text).toMatch(/expir/i);
  });
});

describe("stat strip", () => {
  it("aligns one figure and one caption per statistic", () => {
    const part = built("stat-strip");
    const frames = part.group.children.filter((child) => child.type === "text");
    expect(frames.length).toBe(6);

    const specs = pagePartSpec("stat-strip")!;
    expect(specs).toBeDefined();
    // Three columns of equal width, laid out left to right.
    const xs = [...new Set(frames.map((frame) => Math.round(frame.x)))].sort((a, b) => a - b);
    expect(xs.length).toBe(3);

    const text = allText(part);
    expect(text.filter((line) => /%|\+|×|k\b|\d/.test(line)).length).toBeGreaterThanOrEqual(3);
  });
});
