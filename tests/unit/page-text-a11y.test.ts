/**
 * The page's readable text (#40, audit item A13, issue #438).
 *
 * `#40` A8 made the page pane a `listbox` of the page's objects, so a screen reader can select a
 * text frame — but the SVG paints glyph runs, so the document's actual words were never reachable.
 * The fix is one `sr-only` region per page, named by the pane's `aria-describedby`, whose text is
 * derived from the *same* `LayoutResult` the canvas paints.
 *
 * This file renders `PageView` through `react-dom/server` (the repo's vitest environment is `node`;
 * SSR needs no jsdom) over a two-frame chain and a table, and pins the properties that carry the
 * rule:
 *   - the words come back in flow order, even though the layout emits frames in paint order and the
 *     continuation frame is painted *below* the head here;
 *   - the linked frame's continuation follows the head's lines;
 *   - a table's cell text is announced too, in the engine's row-major order, and every non-empty
 *     cell is read back — repetition is preferred to silently dropping a cell;
 *   - a second render reuses the same memo, so nothing is duplicated;
 *   - a page with no text frames renders the region present and empty.
 *
 * It fails if the subtree is removed: the assertions address `data-testid="page-text"` and its
 * `aria-describedby` wiring by name, and the table assertions name cell words that no text frame
 * contains, so dropping the table branch fails them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PageView } from "../../apps/web/src/components/PageView.js";
import { loadTestRegistry } from "../../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The story's single paragraph: numbered words, so flow order can be read off the text itself. */
const WORDS = Array.from({ length: 40 }, (_, i) => `w${String(i + 1).padStart(2, "0")}`);
const STORY_TEXT = WORDS.join(" ");

/** A text frame in the shape the parser accepts. */
function textFrame(
  id: string,
  fields: {
    readonly nextFrameId?: string;
    readonly prevFrameId?: string;
    readonly y: number;
    readonly height: number;
  },
): Record<string, unknown> {
  return {
    id,
    type: "text",
    x: 40,
    y: fields.y,
    width: 200,
    height: fields.height,
    storyId: "story-body",
    ...(fields.nextFrameId === undefined ? {} : { nextFrameId: fields.nextFrameId }),
    ...(fields.prevFrameId === undefined ? {} : { prevFrameId: fields.prevFrameId }),
  };
}

function documentWith(objects: readonly Record<string, unknown>[]): Document {
  return documentWithParagraphs(objects, [
    { id: "body-p1", runs: [{ text: STORY_TEXT, fontSizePt: 12 }] },
  ]);
}

/** A one-page document whose story is `paragraphs`, in that order. */
function documentWithParagraphs(
  objects: readonly Record<string, unknown>[],
  paragraphs: readonly Record<string, unknown>[],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "a13-doc",
    title: "Page text",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      "story-body": {
        id: "story-body",
        paragraphs,
      },
    },
    masterPages: {},
    pages: [{ id: "pg-1", objects }],
    assets: {},
  });
}

/**
 * Two frames, one chain: `frame-head` is 30 pt tall and overflows into `frame-tail`. The tail is
 * painted *first* (it is earlier in object order, i.e. below the head), so `layout.frames` lists it
 * before the head — the region must still read head-first.
 */
function chainedDocument(): Document {
  return documentWith([
    textFrame("frame-tail", { prevFrameId: "frame-head", y: 400, height: 300 }),
    textFrame("frame-head", { nextFrameId: "frame-tail", y: 40, height: 30 }),
  ]);
}

/**
 * Two numbered paragraphs (#438): `PARA_A` is long enough to wrap into several lines at this
 * frame width, `PARA_B` short enough to sit in one. Numbered words let a block's words be compared
 * exactly and let a straggler be found by name.
 */
const PARA_A = Array.from({ length: 20 }, (_unused, i) => `a${String(i + 1).padStart(2, "0")}`);
const PARA_B = Array.from({ length: 6 }, (_unused, i) => `b${String(i + 1).padStart(2, "0")}`);

/** The two paragraphs in the shape the parser accepts, the story's paragraph order. */
function twoParagraphs(): Record<string, unknown>[] {
  return [
    { id: "body-p1", runs: [{ text: joinWords(PARA_A), fontSizePt: 12 }] },
    { id: "body-p2", runs: [{ text: joinWords(PARA_B), fontSizePt: 12 }] },
  ];
}

/** One tall frame that holds both paragraphs. */
function twoParagraphDocument(): Document {
  return documentWithParagraphs([textFrame("frame-body", { y: 40, height: 600 })], twoParagraphs());
}

/**
 * Two frames, one chain, two paragraphs: `frame-head` is too short to place all of paragraph 0, so
 * `frame-tail` finishes paragraph 0 and goes on to place paragraph 1. That is the shape the region
 * must read as two blocks — not three (a chain split is not a paragraph split) and not one.
 */
function splitParagraphDocument(): Document {
  return documentWithParagraphs(
    [
      textFrame("frame-tail", { prevFrameId: "frame-head", y: 400, height: 300 }),
      textFrame("frame-head", { nextFrameId: "frame-tail", y: 40, height: 30 }),
    ],
    twoParagraphs(),
  );
}

/**
 * A table in the shape the parser accepts, row 0 the header row. Cell text is the authored string,
 * which is what the engine measures once and what the region must read back.
 */
function tableObject(
  cells: readonly (readonly string[])[],
  id = "table-1",
): Record<string, unknown> {
  const rows = cells.length;
  const cols = cells[0]?.length ?? 0;
  return {
    id,
    type: "table",
    x: 40,
    y: 300,
    width: 240,
    height: 22 * rows,
    rows,
    cols,
    colWidthsPt: Array.from({ length: cols }, () => 240 / cols),
    rowHeightsPt: Array.from({ length: rows }, () => 22),
    cells: cells.map((row) => row.map((text) => ({ text }))),
    borderColor: "#000000",
    borderWidthPt: 1,
  };
}

function renderPage(document: Document, index = 0): string {
  const page = document.pages[index];
  if (page === undefined) throw new Error("fixture has a page");
  return renderToStaticMarkup(
    createElement(PageView, {
      document,
      page,
      index,
      active: true,
      widthPt: 612,
      heightPt: 792,
      topPt: 0,
      leftPt: 0,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      label: "Page 1",
      layout: layoutDocument(document, registry),
      registry,
      showGrid: false,
      gridPt: 12,
    }),
  );
}

/** The `sr-only` page-text region's markup, or `null` when the subtree is absent. */
function pageTextRegion(html: string): string | null {
  const match = /<div[^>]*data-testid="page-text"[^>]*>([\s\S]*?)<\/div>/u.exec(html);
  return match?.[1] ?? null;
}

/** The opening tag of the page-text region. */
function pageTextTag(html: string): string {
  const match = /<div[^>]*data-testid="page-text"[^>]*>/u.exec(html);
  if (match === null) throw new Error("the page-text region is not rendered");
  return match[0];
}

/**
 * The words of one block inside the region, by its identifying attribute — `data-frame-id` for a
 * chain run, `data-table-id` for a table. Throws when the block is absent, so a removed branch is a
 * failure rather than an empty comparison.
 */
function blockText(region: string, attribute: string, id: string): string {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`<p [^>]*${attribute}="${escaped}"[^>]*>([\\s\\S]*?)</p>`, "u").exec(
    region,
  );
  if (match === null) throw new Error(`no block for ${attribute}="${id}"`);
  return (match[1] ?? "")
    .replace(/<[^>]*>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * The words of one paragraph block, addressed by `data-frame-id` and `data-paragraph-index` (#438).
 * Throws when the block is absent, so a lost paragraph boundary fails rather than compares empty.
 */
function paragraphBlockText(region: string, frameId: string, paragraphIndex: number): string {
  const escaped = frameId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(
    `<p [^>]*data-frame-id="${escaped}"[^>]*data-paragraph-index="${String(paragraphIndex)}"[^>]*>([\\s\\S]*?)</p>`,
    "u",
  );
  const match = pattern.exec(region);
  if (match === null) {
    throw new Error(`no block for data-frame-id="${frameId}" paragraph ${String(paragraphIndex)}`);
  }
  return (match[1] ?? "")
    .replace(/<[^>]*>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The words of a paragraph of a fixture story, joined the way a block reads them. */
const joinWords = (words: readonly string[]): string => words.join(" ");

describe("page text for assistive tech (#40 A13)", () => {
  it("reads the two-frame chain in flow order, continuation after the head's lines", () => {
    const document = chainedDocument();
    const layout = layoutDocument(document, registry);

    // Preconditions: the head really stopped with text left, and the tail really got some of it.
    const head = layout.frames.find((frame) => frame.frameId === "frame-head");
    const tail = layout.frames.find((frame) => frame.frameId === "frame-tail");
    expect(head?.endCursor).not.toBeNull();
    expect(tail?.lines.length).toBeGreaterThan(0);
    // ...and the layout lists the tail first, so a paint-order read would be wrong here.
    expect(layout.frames.map((frame) => frame.frameId)).toEqual(["frame-tail", "frame-head"]);

    const html = renderPage(document);

    // The region the pane names in `aria-describedby`, and nothing focusable inside it.
    expect(html).toContain('aria-describedby="canvas-objects-hint-pg-1 canvas-page-text-pg-1"');
    expect(pageTextTag(html)).toContain('id="canvas-page-text-pg-1"');
    expect(pageTextTag(html)).toContain('class="sr-only"');
    expect(pageTextTag(html)).not.toContain("tabindex");

    const region = pageTextRegion(html);
    expect(region).not.toBeNull();

    // The words come back in the order the story reads — head first, then the continuation — which
    // is also the whole story, because the two frames place every word.
    const regionText = (region ?? "")
      .replace(/<[^>]*>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    expect(regionText).toBe(STORY_TEXT);

    // Located explicitly, not just by equality: the head's last line precedes the tail's first.
    const headLastWord = head?.lines.at(-1)?.runs.at(-1)?.text ?? "";
    const tailFirstWord = tail?.lines[0]?.runs[0]?.text ?? "";
    expect(headLastWord).not.toBe("");
    expect(tailFirstWord).not.toBe("");
    expect(regionText.indexOf(headLastWord)).toBeGreaterThan(-1);
    expect(regionText.indexOf(headLastWord)).toBeLessThan(regionText.indexOf(tailFirstWord));
  });

  it("keeps one block across the continuation, so a split paragraph is not announced twice", () => {
    const html = renderPage(chainedDocument());
    const region = pageTextRegion(html) ?? "";

    // One paragraph block, keyed to the chain head: the tail continues it rather than restarting.
    expect(region.match(/<p /gu)).toHaveLength(1);
    expect(region).toContain('data-frame-id="frame-head"');
    expect(region).not.toContain('data-frame-id="frame-tail"');
    // ...and no word appears twice.
    expect(region.match(/\bw07\b/gu)).toHaveLength(1);
  });

  it("reads each paragraph as its own block, in paragraph order (#438)", () => {
    const document = twoParagraphDocument();
    const layout = layoutDocument(document, registry);

    // Precondition: both paragraphs are on one frame, and paragraph 0 really wrapped — otherwise a
    // "two blocks" assertion could be satisfied by a paragraph boundary that is really a line break.
    const frame = layout.frames.find((candidate) => candidate.frameId === "frame-body");
    expect(frame?.endCursor).toBeNull();
    const linesOfFirstParagraph = frame?.lines.filter((line) => line.paragraphIndex === 0) ?? [];
    expect(linesOfFirstParagraph.length).toBeGreaterThan(1);

    const region = pageTextRegion(renderPage(document)) ?? "";

    // One block per paragraph, not one per frame: a frame's lines are grouped by paragraphIndex.
    expect(region.match(/<p /gu)).toHaveLength(2);
    expect(paragraphBlockText(region, "frame-body", 0)).toBe(joinWords(PARA_A));
    expect(paragraphBlockText(region, "frame-body", 1)).toBe(joinWords(PARA_B));

    // And they are announced in that order: paragraph 0's last word precedes paragraph 1's first.
    const regionText = region
      .replace(/<[^>]*>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    expect(regionText.indexOf(PARA_A.at(-1) ?? "")).toBeLessThan(
      regionText.indexOf(PARA_B[0] ?? ""),
    );
    // No word is announced twice: the boundary separates, it does not duplicate.
    for (const word of [...PARA_A, ...PARA_B]) {
      expect(region.match(new RegExp(`\\b${word}\\b`, "gu"))).toHaveLength(1);
    }
  });

  it("keeps a paragraph split across a chain as one block, and still separates the next (#438)", () => {
    const document = splitParagraphDocument();
    const layout = layoutDocument(document, registry);
    const head = layout.frames.find((frame) => frame.frameId === "frame-head");
    const tail = layout.frames.find((frame) => frame.frameId === "frame-tail");
    if (head === undefined || tail === undefined) throw new Error("both frames were laid out");

    // Preconditions: the head stopped mid paragraph 0, and the tail both finished it and went on.
    expect(head.endCursor?.paragraphIndex).toBe(0);
    expect(tail.lines[0]?.paragraphIndex).toBe(0);
    expect(tail.lines.at(-1)?.paragraphIndex).toBe(1);

    const region = pageTextRegion(renderPage(document)) ?? "";

    // Two blocks, not three: the chain split is not a paragraph split, so paragraph 0 is one block
    // keyed to the frame it started in, and paragraph 1 is its own block keyed to the tail.
    expect(region.match(/<p /gu)).toHaveLength(2);
    expect(paragraphBlockText(region, "frame-head", 0)).toBe(joinWords(PARA_A));
    expect(paragraphBlockText(region, "frame-tail", 1)).toBe(joinWords(PARA_B));
    // The tail does not open a competing block for the half of paragraph 0 it finished.
    expect(region).not.toContain('data-frame-id="frame-tail" data-paragraph-index="0"');

    // Every word once: the continuation joins, it does not repeat the boundary line.
    for (const word of [...PARA_A, ...PARA_B]) {
      expect(region.match(new RegExp(`\\b${word}\\b`, "gu"))).toHaveLength(1);
    }
  });

  it("announces table cell text in row-major order, from LayoutResult.tables alone", () => {
    const document = documentWith([
      tableObject([
        ["Region", "Q1"],
        ["North", "42"],
      ]),
    ]);
    const layout = layoutDocument(document, registry);

    // Precondition: the engine owns the order, so the region only has to read it back. No text
    // frame competes for these words, so nothing could be deduplicated away.
    expect(layout.frames).toHaveLength(0);
    expect(layout.tables.map((table) => table.tableId)).toEqual(["table-1"]);
    expect(layout.tables[0]?.cells.map((cell) => [cell.row, cell.column])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);

    const html = renderPage(document);

    // The same region the frames' text uses: one place to hear the page, nothing focusable added.
    expect(pageTextTag(html)).toContain('id="canvas-page-text-pg-1"');
    expect(html).toContain('aria-describedby="canvas-objects-hint-pg-1 canvas-page-text-pg-1"');
    expect(pageTextTag(html)).not.toContain("tabindex");

    const region = pageTextRegion(html) ?? "";
    // Header row first, then the data row; left cell before right in each.
    expect(blockText(region, "data-table-id", "table-1")).toBe("Region Q1 North 42");

    // Located explicitly, not just by equality of the joined string.
    const positions = ["Region", "Q1", "North", "42"].map((word) => region.indexOf(word));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it("skips an empty cell and announces every non-empty cell, even one a frame also carries", () => {
    const document = documentWith([
      textFrame("frame-head", { y: 40, height: 600 }),
      // `w01` is the story's first word, which the frame above already places and announces.
      tableObject([
        ["w01", "Total"],
        ["", "42"],
      ]),
    ]);

    const html = renderPage(document);
    const region = pageTextRegion(html) ?? "";

    expect(blockText(region, "data-frame-id", "frame-head")).toBe(STORY_TEXT);
    // Every non-empty cell is read back, in the engine's order. A cell the frame also spells is
    // announced twice on purpose: an omission would withhold table data from the reader who cannot
    // see the grid, and repetition is the cheaper error. The empty cell contributes nothing
    // because the engine never emitted it.
    expect(blockText(region, "data-table-id", "table-1")).toBe("w01 Total 42");
    expect(region.match(/\bw01\b/gu)).toHaveLength(2);
  });

  it("adds no duplicates on a second render (the same memo as the layout)", () => {
    const document = chainedDocument();
    const first = renderPage(document);
    const second = renderPage(document);

    expect(second).toBe(first);
    const region = pageTextRegion(second) ?? "";
    expect(region.match(/<p /gu)).toHaveLength(1);
    // Every numbered word is in the readable region exactly once — the SVG's glyph runs are a
    // separate presentation of the same text and are not in the accessibility tree.
    const regionWords = region
      .replace(/<[^>]*>/gu, " ")
      .trim()
      .split(/\s+/u);
    expect(regionWords).toEqual(WORDS);
  });

  it("renders a present but empty region for a page with no text frames", () => {
    const document = documentWith([
      { id: "only-shape", type: "shape", shapeKind: "rect", x: 40, y: 40, width: 80, height: 40 },
    ]);
    const html = renderPage(document);

    // Present and named by the pane, but carrying none of the document's words.
    expect(pageTextTag(html)).toContain('id="canvas-page-text-pg-1"');
    expect(html).toContain("canvas-page-text-pg-1");
    expect(
      pageTextRegion(html)
        ?.replace(/<[^>]*>/gu, "")
        .trim(),
    ).toBe("");
    expect(pageTextRegion(html)).not.toContain("<p ");
  });

  it("derives the text from LayoutResult only, never a second measurement", () => {
    // The rule the slice rests on: no text measurement and no re-derivation from a run's width.
    for (const relative of [
      "apps/web/src/a11y/pageText.ts",
      "apps/web/src/components/PageView.tsx",
    ]) {
      const source = readFileSync(path.join(root, relative), "utf8");
      expect(source).not.toContain(".measureText(");
      expect(source).not.toContain("widthPt * ");
    }
  });
});
