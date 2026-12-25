/**
 * Page Parts, group 1 — the text parts: Pull Quote, Sidebar Callout and Fact Box (#263).
 *
 * A Page Part is *data*: a declarative spec (blocks in local coordinates plus a design size) that
 * the one builder instantiates. Nothing here reaches into the editor, so the whole contract can be
 * asserted on the pure functions — the geometry stays inside the declared design box, every id is
 * derived from the caller's prefix, every text frame names a story the same build returns, and the
 * document that results passes `validateDocument`.
 */
import { DocumentSchema, validateDocument, type Document } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  PAGE_PARTS,
  buildPagePart,
  pagePartSpec,
  type BuiltPagePart,
  type PagePartId,
  type PartTextBlock,
} from "@opub/templates";

const MARGIN_PT = 54;

/** US Letter with equal margins: the reference page every part is sized against. */
const LETTER = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: MARGIN_PT, bottom: MARGIN_PT, inside: MARGIN_PT, outside: MARGIN_PT },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
} as const;

/** A document holding only the built part, so `validateDocument` sees exactly what was inserted. */
function documentWith(part: BuiltPagePart): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "page-parts-quotes",
    title: "Page parts — quotes",
    displayUnit: "pt",
    pageSetup: LETTER,
    styles: { paragraph: {}, character: {} },
    stories: part.stories,
    masterPages: {},
    pages: [{ id: "page-1", objects: [part.group] }],
    assets: {},
  });
}

function built(id: PagePartId, prefix = `part_${id}`): BuiltPagePart {
  return buildPagePart({ partId: id, id: prefix, pageSetup: LETTER });
}

/** Every text block a part declares, in declaration order. */
function textBlocks(id: PagePartId): PartTextBlock[] {
  const spec = pagePartSpec(id);
  if (spec === undefined) throw new Error(`no spec for ${id}`);
  return spec.blocks.filter((block): block is PartTextBlock => block.kind === "text");
}

const QUOTE_PART_IDS: readonly PagePartId[] = ["pull-quote", "sidebar-callout", "fact-box"];

describe("page part registry (text parts)", () => {
  it("declares each text part with a title, a description and real geometry", () => {
    for (const id of QUOTE_PART_IDS) {
      const spec = pagePartSpec(id);
      expect(spec, id).toBeDefined();
      expect(spec?.title.length ?? 0).toBeGreaterThan(3);
      expect(spec?.description.length ?? 0).toBeGreaterThan(10);
      expect(spec?.widthPt).toBeGreaterThanOrEqual(100);
      expect(spec?.heightPt).toBeGreaterThanOrEqual(40);
      expect(spec?.blocks.length ?? 0).toBeGreaterThanOrEqual(3);
    }
    expect(PAGE_PARTS.map((part) => part.id)).toContain("pull-quote");
  });

  it("ships every id exactly once", () => {
    const ids = PAGE_PARTS.map((part) => part.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]+$/);
  });
});

describe.each(QUOTE_PART_IDS)("%s", (id) => {
  it("stays inside its declared design box with 1 pt minimum dimensions", () => {
    const spec = pagePartSpec(id)!;
    const part = built(id);
    expect(part.scale).toBe(1);
    expect(part.fitted).toBe(false);
    expect(part.group.width).toBe(spec.widthPt);
    expect(part.group.height).toBe(spec.heightPt);

    expect(part.group.children.length).toBeGreaterThan(0);
    for (const child of part.group.children) {
      expect(child.x, child.id).toBeGreaterThanOrEqual(0);
      expect(child.y, child.id).toBeGreaterThanOrEqual(0);
      expect(child.width, child.id).toBeGreaterThanOrEqual(1);
      expect(child.height, child.id).toBeGreaterThanOrEqual(1);
      expect(child.x + child.width, child.id).toBeLessThanOrEqual(spec.widthPt + 1e-9);
      expect(child.y + child.height, child.id).toBeLessThanOrEqual(spec.heightPt + 1e-9);
    }
  });

  it("derives every id from the caller's prefix, so two inserts never collide", () => {
    const first = built(id, "part-a");
    const second = built(id, "part-b");
    const idsOf = (part: BuiltPagePart) => [
      part.group.id,
      ...part.group.children.map((child) => child.id),
      ...Object.keys(part.stories),
    ];
    expect(idsOf(first).every((value) => value.startsWith("part-a"))).toBe(true);
    expect(idsOf(second).every((value) => value.startsWith("part-b"))).toBe(true);
    expect(idsOf(first).filter((value) => idsOf(second).includes(value))).toEqual([]);
    // The group is one object: its own id plus the children of the same build.
    expect(new Set(idsOf(first)).size).toBe(idsOf(first).length);
  });

  it("names a story for every text frame, and every story holds real paragraphs", () => {
    const part = built(id);
    const frames = part.group.children.filter((child) => child.type === "text");
    expect(frames.length).toBe(textBlocks(id).length);
    expect(frames.length).toBeGreaterThan(0);

    for (const frame of frames) {
      if (frame.type !== "text") throw new Error("unreachable");
      const story = part.stories[frame.storyId];
      expect(story, frame.id).toBeDefined();
      expect(story?.id).toBe(frame.storyId);
      expect(story?.paragraphs.length ?? 0).toBeGreaterThan(0);
      for (const paragraph of story?.paragraphs ?? []) {
        expect(paragraph.runs.length).toBeGreaterThan(0);
        expect(paragraph.runs.some((run) => run.text.trim().length > 0)).toBe(true);
      }
    }
  });

  it("carries its own character formatting instead of referencing document styles", () => {
    const part = built(id);
    for (const story of Object.values(part.stories)) {
      for (const paragraph of story.paragraphs) {
        expect(paragraph.styleId, paragraph.id).toBeUndefined();
        for (const run of paragraph.runs) {
          expect(run.styleId, paragraph.id).toBeUndefined();
          // Without a style the layout engine would fall back to 12 pt Inter, so a part that
          // forgot its font would render in the wrong face on every page.
          expect(run.fontFamily, paragraph.id).toBeTruthy();
          expect(run.fontSizePt, paragraph.id).toBeGreaterThan(0);
        }
      }
    }
  });

  it("builds a document that passes validateDocument and the structural schema", () => {
    const part = built(id);
    const doc = documentWith(part);
    expect(validateDocument(doc)).toEqual([]);
    expect(DocumentSchema.safeParse(doc).success).toBe(true);
  });
});

describe("pull quote", () => {
  it("pairs an accent bar with italic quote text and an attribution", () => {
    const part = built("pull-quote");
    const shapes = part.group.children.filter((child) => child.type === "shape");
    const bars = shapes.filter(
      (shape) =>
        shape.type === "shape" && shape.fillColor !== null && shape.fillColor !== undefined,
    );
    expect(bars.length).toBeGreaterThan(0);
    // The accent bar is the tall thin block down the left edge of the design.
    const bar = bars.find((shape) => shape.width <= 8);
    expect(bar).toBeDefined();
    expect(bar?.height).toBeGreaterThan(60);

    const runs = Object.values(part.stories).flatMap((story) =>
      story.paragraphs.flatMap((paragraph) => paragraph.runs),
    );
    const quoted = runs.find((run) => run.italic === true);
    expect(quoted, "the quote itself must be italic").toBeDefined();
    expect(quoted?.fontSizePt).toBeGreaterThan(12);
    expect(runs.some((run) => run.text.includes("—"))).toBe(true);
  });
});

describe("sidebar callout", () => {
  it("uses a tinted card with a heading frame above a body frame", () => {
    const part = built("sidebar-callout");
    const card = part.group.children.find(
      (child) => child.type === "shape" && child.width > 150 && child.height > 100,
    );
    expect(card, "the callout needs a card behind its text").toBeDefined();

    const frames = part.group.children.filter((child) => child.type === "text");
    const [heading, body] = frames;
    expect(heading && body).toBeTruthy();
    expect(heading!.y).toBeLessThan(body!.y);
    const headingRuns = Object.values(part.stories)
      .flatMap((story) => story.paragraphs.flatMap((paragraph) => paragraph.runs))
      .filter((run) => run.fontWeight === 700);
    expect(headingRuns.length).toBeGreaterThan(0);
  });
});

describe("fact box", () => {
  it("lists its facts as bullets", () => {
    const part = built("fact-box");
    const bullets = Object.values(part.stories)
      .flatMap((story) => story.paragraphs)
      .filter((paragraph) => paragraph.listType === "bullet");
    expect(bullets.length).toBeGreaterThanOrEqual(3);
  });
});
