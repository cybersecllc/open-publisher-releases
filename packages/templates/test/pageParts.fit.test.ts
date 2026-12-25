/**
 * Page Parts: fitting a part into the page it is dropped on (#263).
 *
 * The rule the gallery promises is that **dropping a part never silently does nothing**. A part is
 * designed at a comfortable size; on a page whose margin box is smaller than that (a postcard, a
 * business card, a page whose margins eat the sheet) the builder shrinks it uniformly instead of
 * refusing the insert, and it reports that it had to (`fitted`, `scale`) so the UI can say so. Even
 * a margin box of one point still produces a valid group — no object may fall below the schema's
 * 1 pt minimum, and the document must keep passing `validateDocument` at every size.
 */
import { DocumentSchema, validateDocument, type Document, type PageSetup } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  MIN_PART_SCALE,
  PAGE_PARTS,
  buildPagePart,
  marginBoxForPage,
  pagePartSpec,
  type BuiltPagePart,
} from "@opub/templates";

/** US Letter with the Publisher default 0.75 in margins. */
const LETTER: PageSetup = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

/** A small page whose margin box still has room for a shrunk part. */
const POSTCARD: PageSetup = {
  widthPt: 240,
  heightPt: 200,
  facingPages: false,
  margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

/** A pathological page: the margins leave a single point of printable area. */
const DEGENERATE: PageSetup = {
  widthPt: 40,
  heightPt: 40,
  facingPages: false,
  margins: { top: 19.5, bottom: 19.5, inside: 19.5, outside: 19.5 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

function documentWith(part: BuiltPagePart, setup: PageSetup): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "page-parts-fit",
    title: "Page parts — fit",
    displayUnit: "pt",
    pageSetup: setup,
    styles: { paragraph: {}, character: {} },
    stories: part.stories,
    masterPages: {},
    pages: [{ id: "page-1", objects: [part.group] }],
    assets: {},
  });
}

describe("margin box", () => {
  it("is the printable rectangle of the page", () => {
    const box = marginBoxForPage(LETTER);
    expect(box).toEqual({ x: 54, y: 54, width: 504, height: 684 });
  });

  it("mirrors inside and outside margins on a verso", () => {
    const setup: PageSetup = { ...LETTER, facingPages: true };
    expect(marginBoxForPage(setup, 0).x).toBe(setup.margins.inside);
    expect(marginBoxForPage(setup, 1).x).toBe(setup.margins.outside);
  });
});

describe("a part on a page with room to spare", () => {
  it("keeps its designed size and is anchored to the margin box", () => {
    const spec = pagePartSpec("sidebar-callout")!;
    const part = buildPagePart({ partId: "sidebar-callout", id: "fit_1", pageSetup: LETTER });
    const box = marginBoxForPage(LETTER);

    expect(part.scale).toBe(1);
    expect(part.fitted).toBe(false);
    expect(part.group.x).toBe(box.x);
    expect(part.group.y).toBe(box.y);
    expect(part.group.width).toBe(spec.widthPt);
    expect(part.group.height).toBe(spec.heightPt);
  });
});

describe("a part on a page whose margin box is smaller than it", () => {
  it("shrinks uniformly, says it did, and still inserts cleanly", () => {
    const spec = pagePartSpec("pull-quote")!;
    const part = buildPagePart({ partId: "pull-quote", id: "fit_2", pageSetup: POSTCARD });
    const box = marginBoxForPage(POSTCARD);

    expect(part.fitted).toBe(true);
    expect(part.scale).toBeLessThan(1);
    expect(part.scale).toBeCloseTo(box.width / spec.widthPt, 6);
    expect(part.group.width).toBeLessThanOrEqual(box.width + 1e-9);
    expect(part.group.height).toBeLessThanOrEqual(box.height + 1e-9);
    expect(part.group.x).toBe(box.x);
    expect(part.group.y).toBe(box.y);

    // The direct formatting shrinks with the geometry, or the text would overflow the smaller box.
    const runs = Object.values(part.stories).flatMap((story) =>
      story.paragraphs.flatMap((paragraph) => paragraph.runs),
    );
    const largest = Math.max(...runs.map((run) => run.fontSizePt ?? 0));
    expect(largest).toBeLessThan(26);

    const doc = documentWith(part, POSTCARD);
    expect(validateDocument(doc)).toEqual([]);
  });
});

describe("a part on a page that cannot fit it at all", () => {
  it("still inserts, with every object at the schema's 1 pt minimum", () => {
    const part = buildPagePart({ partId: "header-banner", id: "fit_3", pageSetup: DEGENERATE });

    expect(part.fitted).toBe(true);
    expect(part.scale).toBe(MIN_PART_SCALE);
    expect(part.group.children.length).toBeGreaterThan(0);
    expect(part.group.width).toBeGreaterThanOrEqual(1);
    expect(part.group.height).toBeGreaterThanOrEqual(1);
    for (const child of part.group.children) {
      expect(child.width, child.id).toBeGreaterThanOrEqual(1);
      expect(child.height, child.id).toBeGreaterThanOrEqual(1);
    }

    const doc = documentWith(part, DEGENERATE);
    expect(validateDocument(doc)).toEqual([]);
    expect(DocumentSchema.safeParse(doc).success).toBe(true);
  });

  it("reports every part there is, so no part can vanish on a cramped page", () => {
    const report: { id: string; objects: number; scale: number }[] = [];
    for (const spec of PAGE_PARTS) {
      const part = buildPagePart({
        partId: spec.id,
        id: `cramped_${spec.id}`,
        pageSetup: DEGENERATE,
      });
      const doc = documentWith(part, DEGENERATE);
      expect(validateDocument(doc), spec.id).toEqual([]);
      report.push({
        id: spec.id,
        objects: part.group.children.length,
        scale: part.scale,
      });
    }

    // The report is the test's own evidence: 8 parts, every one of them present after insertion.
    expect(report).toHaveLength(PAGE_PARTS.length);
    expect(report).toHaveLength(8);
    expect(report.every((entry) => entry.objects > 0)).toBe(true);
    expect(report.every((entry) => entry.scale === MIN_PART_SCALE)).toBe(true);
  });
});
