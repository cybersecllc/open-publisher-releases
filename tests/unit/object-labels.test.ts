/**
 * Layer labels (issue #218): the pure derivation behind the Layers panel's row text.
 *
 * These are the assertions that run without a browser: what a text frame, image, shape, table and
 * group read as, how a long snippet is cut at a word boundary, and what happens when the story or
 * asset a label would describe is missing. The label is presentation only — every object here is
 * parsed from `PageObjectSchema`, so a fixture is a real document object and nothing is mutated.
 */
import { PageObjectSchema, type AssetEntry, type PageObject, type Story } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  LABEL_TEXT_LIMIT,
  formatPtLabel,
  objectLabel,
  storyText,
  truncateAtWord,
} from "../../apps/web/src/components/objectLabels.js";

function object(input: Record<string, unknown>): PageObject {
  return PageObjectSchema.parse({ ...input, id: input.id ?? "obj-1", x: 0, y: 0 });
}

const story: Story = {
  id: "story-1",
  paragraphs: [{ id: "p1", runs: [{ text: "Welcome to our newsletter" }] }],
};

const twoParagraphs: Story = {
  id: "story-two",
  paragraphs: [
    { id: "p1", runs: [{ text: "Welcome to our newsletter" }] },
    { id: "p2", runs: [{ text: "Issue" }, { text: " two" }] },
  ],
};

const logo: AssetEntry = {
  id: "asset-logo",
  filename: "logo.png",
  mimeType: "image/png",
  sha256: "0".repeat(64),
};

const context = {
  stories: { "story-1": story },
  assets: { "asset-logo": logo },
};

function textFrame(storyId = "story-1", id = "tf-1"): PageObject {
  return object({ id, type: "text", storyId, width: 200, height: 100 });
}

describe("truncateAtWord", () => {
  it("leaves a snippet at or under the limit alone, quotes and all", () => {
    expect(truncateAtWord("Welcome to our newsletter")).toBe("Welcome to our newsletter");
    expect(truncateAtWord("Welcome to our newsletter").length).toBeLessThan(LABEL_TEXT_LIMIT);
  });

  it("cuts at a word boundary, never mid-word, and marks the cut", () => {
    const label = truncateAtWord("Welcome to our newsletter about the winter market");
    expect(label).toBe("Welcome to our newsletter…");
    expect(label.endsWith("…")).toBe(true);
    // No dangling space before the ellipsis.
    expect(label).not.toMatch(/\s…/u);
  });

  it("collapses line breaks and runs of spaces before counting", () => {
    expect(truncateAtWord("  Welcome\nto   our newsletter  ")).toBe("Welcome to our newsletter");
  });

  it("cuts mid-word only when there is no boundary inside the window", () => {
    const label = truncateAtWord("Supercalifragilisticexpialidocious headlines");
    expect(label).toBe(`${"Supercalifragilisticexpialidocious".slice(0, LABEL_TEXT_LIMIT - 1)}…`);
    expect(label).not.toContain(" ");
  });

  it("strips trailing punctuation left by the cut", () => {
    expect(truncateAtWord("Welcome to our newsletter, issue two is here")).toBe(
      "Welcome to our newsletter…",
    );
  });
});

describe("storyText", () => {
  it("joins runs within a paragraph and separates paragraphs with a space", () => {
    expect(storyText(twoParagraphs)).toBe("Welcome to our newsletter Issue two");
  });

  it("treats a missing or empty story as no text", () => {
    expect(storyText(undefined)).toBe("");
    expect(storyText({ id: "empty", paragraphs: [{ id: "p", runs: [] }] })).toBe("");
  });
});

describe("formatPtLabel", () => {
  it("prints one decimal at most and drops a trailing zero", () => {
    expect(formatPtLabel(120)).toBe("120");
    expect(formatPtLabel(80.25)).toBe("80.3");
    expect(formatPtLabel(0.04)).toBe("0");
  });
});

describe("objectLabel", () => {
  it("reads a text frame as its opening words", () => {
    expect(objectLabel(textFrame(), context)).toBe("Text: “Welcome to our newsletter”");
  });

  it("truncates a long story at a word boundary inside the quotes", () => {
    const long = {
      id: "story-long",
      paragraphs: [
        {
          id: "p1",
          runs: [{ text: "Welcome to our newsletter about the winter market and its stalls" }],
        },
      ],
    };
    const label = objectLabel(textFrame("story-long"), {
      stories: { "story-long": long },
      assets: {},
    });
    expect(label).toBe("Text: “Welcome to our newsletter…”");
  });

  it("says so when the story has no text", () => {
    const empty = { id: "story-empty", paragraphs: [{ id: "p1", runs: [] }] };
    expect(
      objectLabel(textFrame("story-empty"), { stories: { "story-empty": empty }, assets: {} }),
    ).toBe("Empty text frame");
  });

  it("falls back to the raw id when the story is missing", () => {
    expect(
      objectLabel(textFrame("story-missing", "tf-tri-p1-3"), { stories: {}, assets: {} }),
    ).toBe("Text tf-tri-p1-3");
  });

  it("reads an image frame as its asset filename", () => {
    const image = object({
      id: "img-1",
      type: "image",
      assetId: "asset-logo",
      width: 100,
      height: 50,
    });
    expect(objectLabel(image, context)).toBe("Image: logo.png");
  });

  it("falls back to the raw id when the asset is missing or unnamed", () => {
    const image = object({
      id: "img-1",
      type: "image",
      assetId: "asset-gone",
      width: 100,
      height: 50,
    });
    expect(objectLabel(image, context)).toBe("Image img-1");
    const blank = { ...logo, id: "asset-blank", filename: "   " };
    expect(
      objectLabel(
        object({ id: "img-2", type: "image", assetId: "asset-blank", width: 1, height: 1 }),
        {
          stories: {},
          assets: { "asset-blank": blank },
        },
      ),
    ).toBe("Image img-2");
  });

  it("reads a shape as its kind and size in points", () => {
    const rect = object({ id: "sh-1", type: "shape", shapeKind: "rect", width: 120, height: 80 });
    expect(objectLabel(rect, context)).toBe("Rectangle 120×80 pt");
    const star = object({ id: "sh-2", type: "shape", shapeKind: "star", width: 40, height: 40 });
    expect(objectLabel(star, context)).toBe("Star 40×40 pt");
    const arrow = object({
      id: "sh-3",
      type: "shape",
      shapeKind: "arrow",
      width: 60.5,
      height: 12,
    });
    expect(objectLabel(arrow, context)).toBe("Arrow 60.5×12 pt");
  });

  it("reads a table as its rows and columns", () => {
    const table = object({
      id: "tbl-1",
      type: "table",
      width: 300,
      height: 120,
      rows: 4,
      cols: 3,
      colWidthsPt: [100, 100, 100],
      rowHeightsPt: [30, 30, 30, 30],
      cells: [],
      borderColor: "#000000",
    });
    expect(objectLabel(table, context)).toBe("Table 4×3");
  });

  it("reads a group as its child count", () => {
    const child = object({
      id: "child-1",
      type: "shape",
      shapeKind: "ellipse",
      width: 10,
      height: 10,
    });
    const group = object({
      id: "grp-1",
      type: "group",
      width: 10,
      height: 10,
      children: [child, child],
    });
    expect(objectLabel(group, context)).toBe("Group (2)");
    const emptyGroup = object({ id: "grp-2", type: "group", width: 10, height: 10, children: [] });
    expect(objectLabel(emptyGroup, context)).toBe("Group (0)");
  });

  it("prefers an author-set name over derived content", () => {
    const named = object({
      id: "img-1",
      type: "image",
      assetId: "asset-logo",
      name: "Cover photo",
      width: 100,
      height: 50,
    });
    expect(objectLabel(named, context)).toBe("Image: Cover photo");
  });
});
