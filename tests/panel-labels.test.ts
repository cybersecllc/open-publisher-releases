/**
 * Fold/panel labels for folded templates (#224) — the derivation, not the pixels.
 *
 * The feature is one pure function (`apps/web/src/components/panelLabels.ts`) that turns a page's
 * vertical fold guides plus its schema-authored panel names into label rectangles over the page's
 * top edge, and one template declaration per folded side. Everything the issue asks to be *not* true
 * is checked here too:
 *
 *   - no label is a page object — a template's label text never appears in `Page.objects` or in a
 *     story, so `@opub/layout` and `@opub/pdf` cannot see it (the exported-PDF half of that is
 *     `packages/pdf/test/panel-label-exclusion.test.ts`);
 *   - an `.opub` written before #224 still parses: `panelLabels` defaults to `[]`;
 *   - the print stylesheet hides the chrome, because "non-printing" has to be true of `window.print`
 *     as well (that is asserted by `tests/web-print.test.ts`, which requires every hidden testid to
 *     exist in `apps/web/src`).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseDocument } from "@opub/core";
import { buildGreetingCard, buildTriFoldBrochure } from "@opub/templates";

import {
  panelLabelPlacements,
  type FoldGuideLike,
} from "../apps/web/src/components/panelLabels.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const fold = (positionPt: number, axis: "x" | "y" = "x"): FoldGuideLike => ({ axis, positionPt });

/** The tri-fold's own geometry: US Letter landscape, folds at one and two thirds. */
const TRI_WIDTH = 792;

describe("panelLabelPlacements — where a label goes", () => {
  it("puts one label over each panel the fold guides cut, left to right", () => {
    const placements = panelLabelPlacements(
      TRI_WIDTH,
      [fold(528), fold(264)],
      ["Inside Flap", "Back Panel", "Front Cover"],
    );

    expect(placements).toEqual([
      { label: "Inside Flap", leftPt: 0, widthPt: 264 },
      { label: "Back Panel", leftPt: 264, widthPt: 264 },
      { label: "Front Cover", leftPt: 528, widthPt: 264 },
    ]);
  });

  it("does not assume equal panels: a half-fold gives two labels at the fold", () => {
    expect(panelLabelPlacements(792, [fold(396)], ["Back", "Front"])).toEqual([
      { label: "Back", leftPt: 0, widthPt: 396 },
      { label: "Front", leftPt: 396, widthPt: 396 },
    ]);
  });

  it("ignores horizontal guides — only a vertical fold cuts side-by-side panels", () => {
    // A horizontal guide (axis "y") on the same page is not a fold across the width: one vertical
    // fold at 264 still yields the two side-by-side panels the two labels name.
    expect(panelLabelPlacements(TRI_WIDTH, [fold(264, "y"), fold(264)], ["A", "B"])).toEqual([
      { label: "A", leftPt: 0, widthPt: 264 },
      { label: "B", leftPt: 264, widthPt: TRI_WIDTH - 264 },
    ]);
  });

  it("treats coincident guides as one fold and guides on the trim edge as none", () => {
    expect(
      panelLabelPlacements(600, [fold(0), fold(300), fold(300.001), fold(600)], ["L", "R"]),
    ).toEqual([
      { label: "L", leftPt: 0, widthPt: 300 },
      { label: "R", leftPt: 300, widthPt: 300 },
    ]);
  });

  it("refuses a label count that disagrees with the fold count, rather than guessing", () => {
    expect(panelLabelPlacements(TRI_WIDTH, [fold(264), fold(528)], ["Front Cover"])).toEqual([]);
    expect(panelLabelPlacements(TRI_WIDTH, [fold(264)], ["A", "B", "C"])).toEqual([]);
    expect(panelLabelPlacements(TRI_WIDTH, [], ["Solo"])).toEqual([]);
  });

  it("draws nothing for a page with no labels, no usable fold, or no page", () => {
    expect(panelLabelPlacements(TRI_WIDTH, [fold(264), fold(528)], [])).toEqual([]);
    expect(panelLabelPlacements(0, [fold(264)], ["A"])).toEqual([]);
    expect(panelLabelPlacements(Number.NaN, [fold(264)], ["A"])).toEqual([]);
    expect(
      panelLabelPlacements(
        TRI_WIDTH,
        [fold(-10), fold(900), fold(Number.POSITIVE_INFINITY)],
        ["A"],
      ),
    ).toEqual([]);
  });
});

describe("templates declare their folded panels", () => {
  it("names the tri-fold outside's three panels and leaves the inside spread unnamed", () => {
    const doc = parseDocument(buildTriFoldBrochure());
    expect(doc.pages[0]?.panelLabels).toEqual(["Inside Flap", "Back Panel", "Front Cover"]);
    expect(doc.pages[1]?.panelLabels).toEqual([]);

    const outside = panelLabelPlacements(
      doc.pageSetup.widthPt,
      doc.pages[0]?.guides ?? [],
      doc.pages[0]?.panelLabels ?? [],
    );
    expect(outside.map((placement) => placement.label)).toEqual([
      "Inside Flap",
      "Back Panel",
      "Front Cover",
    ]);
    // The labels sit on the fold lines the template actually draws, not on invented geometry.
    expect(outside.map((placement) => placement.leftPt)).toEqual([0, 264, 528]);
  });

  it("names the greeting card outside's back and front panels", () => {
    const doc = parseDocument(buildGreetingCard());
    expect(doc.pages[0]?.panelLabels).toEqual(["Back", "Front"]);
    expect(doc.pages[1]?.panelLabels).toEqual([]);

    const outside = panelLabelPlacements(
      doc.pageSetup.widthPt,
      doc.pages[0]?.guides ?? [],
      doc.pages[0]?.panelLabels ?? [],
    );
    expect(outside).toEqual([
      { label: "Back", leftPt: 0, widthPt: 396 },
      { label: "Front", leftPt: 396, widthPt: 396 },
    ]);
  });

  it("keeps the label text out of page objects and stories", () => {
    const docs = [parseDocument(buildTriFoldBrochure()), parseDocument(buildGreetingCard())];
    const labelText = new Set(docs.flatMap((doc) => doc.pages.flatMap((page) => page.panelLabels)));
    expect(labelText.size).toBeGreaterThan(0);

    const drawn = docs.flatMap((doc) =>
      doc.pages.flatMap((page) =>
        page.objects.flatMap((object) => (object.type === "text" ? [object.name ?? ""] : [])),
      ),
    );
    for (const label of labelText) {
      expect(drawn).not.toContain(label);
    }
    const storyText = docs.flatMap((doc) =>
      Object.values(doc.stories).flatMap((story) =>
        story.paragraphs.flatMap((paragraph) => paragraph.runs.map((run) => run.text)),
      ),
    );
    for (const label of labelText) {
      expect(storyText.some((text) => text.trim() === label)).toBe(false);
    }
  });
});

describe("schema default keeps old documents readable", () => {
  it("parses a page written before #224 with no panelLabels as an empty list", () => {
    const legacy = parseDocument({
      schemaVersion: 1,
      id: "legacy-doc",
      title: "Legacy",
      displayUnit: "pt",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        facingPages: false,
        margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
        bleedPt: 0,
        columns: { count: 1, gutterPt: 12 },
      },
      styles: { paragraph: {}, character: {} },
      stories: {},
      masterPages: {},
      pages: [{ id: "pg1", objects: [], guides: [] }],
      assets: {},
    });
    expect(legacy.pages[0]?.panelLabels).toEqual([]);
    expect(panelLabelPlacements(612, [], legacy.pages[0]?.panelLabels ?? [])).toEqual([]);
  });

  it("refuses an empty label name in the schema", () => {
    expect(() =>
      parseDocument({
        schemaVersion: 1,
        id: "bad-labels-doc",
        title: "Bad labels",
        displayUnit: "pt",
        pageSetup: {
          widthPt: 612,
          heightPt: 792,
          facingPages: false,
          margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
          bleedPt: 0,
          columns: { count: 1, gutterPt: 12 },
        },
        styles: { paragraph: {}, character: {} },
        stories: {},
        masterPages: {},
        pages: [{ id: "pg1", objects: [], guides: [], panelLabels: [""] }],
        assets: {},
      }),
    ).toThrow(/panelLabels/);
  });
});

describe("the print stylesheet hides the label chrome", () => {
  it('lists [data-testid="panel-label"] in the @media print chrome block', async () => {
    const css = await readFile(path.join(root, "apps", "web", "src", "styles.css"), "utf8");
    const printBlock = css.slice(css.indexOf("@media print"));
    expect(printBlock).toContain('[data-testid="panel-label"]');
  });
});
