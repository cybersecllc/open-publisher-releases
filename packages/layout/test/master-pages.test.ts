/**
 * Issue #34, engine slice: master pages in the layout result.
 *
 * Covers the acceptance cases that belong to `@opub/layout`:
 *   - page-number tokens on a master resolve per page, and stay correct after inserting or
 *     reordering pages;
 *   - assigning a master to a subset of pages paints it on exactly those pages;
 *   - editing a master is visible on every page that uses it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { applyCommand, DocumentStore, parseDocument, type PageObject } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, type FrameLayout, type LayoutResult } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

const PAGE_SETUP = {
  widthPt: 400,
  heightPt: 400,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
};

/** Re-joins every run on every line with the inter-word spacing the contract implies. */
function frameText(frame: FrameLayout): string {
  return frame.lines.map((line) => line.runs.map((run) => run.text).join(" ")).join(" ");
}

/**
 * `count` pages, each with its own body story (`Body N`), and one master page whose footer carries
 * both page tokens. No page is assigned the master: each test assigns it explicitly.
 */
function pagedMasterDoc(count: number): ReturnType<typeof parseDocument> {
  const stories: Record<
    string,
    { id: string; paragraphs: { id: string; runs: { text: string }[] }[] }
  > = {
    footer: {
      id: "footer",
      paragraphs: [{ id: "f1", runs: [{ text: "Page {{pageNumber}} of {{pageCount}}" }] }],
    },
    "body-new": {
      id: "body-new",
      paragraphs: [{ id: "b-new", runs: [{ text: "Body new" }] }],
    },
  };
  for (let index = 0; index < count; index += 1) {
    stories[`body-${index}`] = {
      id: `body-${index}`,
      paragraphs: [{ id: `b-${index}`, runs: [{ text: `Body ${index + 1}` }] }],
    };
  }

  return parseDocument({
    schemaVersion: 1,
    id: "master-layout-doc",
    title: "Master layout",
    pageSetup: PAGE_SETUP,
    styles: { paragraph: {}, character: {} },
    stories,
    masterPages: {
      mp: {
        id: "mp",
        name: "Footer",
        objects: [
          {
            id: "m-foot",
            type: "text",
            x: 0,
            y: 360,
            width: 400,
            height: 30,
            storyId: "footer",
          },
        ],
      },
    },
    pages: Array.from({ length: count }, (_unused, index) => ({
      id: `pg-${index}`,
      objects: [
        {
          id: `tf-${index}`,
          type: "text" as const,
          x: 0,
          y: 0,
          width: 400,
          height: 100,
          storyId: `body-${index}`,
        },
      ],
    })),
  });
}

/** Frames with `frameId`, one per page that paints them, ordered by page index. */
function framesNamed(result: LayoutResult, frameId: string): FrameLayout[] {
  return result.frames
    .filter((frame) => frame.frameId === frameId)
    .sort((left, right) => left.pageIndex - right.pageIndex);
}

function footerTexts(result: LayoutResult): string[] {
  return framesNamed(result, "m-foot").map(frameText);
}

function bodyTexts(result: LayoutResult): string[] {
  return result.frames
    .filter((frame) => frame.frameId.startsWith("tf-"))
    .sort((left, right) => left.pageIndex - right.pageIndex)
    .map(frameText);
}

/** Assigns `mp` to every page in `pageIndexes` through the engine. */
function assignMaster(
  doc: ReturnType<typeof parseDocument>,
  pageIndexes: readonly number[],
): ReturnType<typeof parseDocument> {
  const store = new DocumentStore({ initialDocument: doc });
  for (const pageIndex of pageIndexes) {
    store.execute({
      type: "AssignMasterPage",
      pageId: `pg-${pageIndex}`,
      masterPageId: "mp",
    });
  }
  return store.getDocument();
}

describe("master pages in layoutDocument", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("assigns a master to five of eight pages and paints it on exactly those pages", () => {
    const doc = assignMaster(pagedMasterDoc(8), [0, 2, 3, 5, 7]);
    const result = layoutDocument(doc, registry);

    expect(framesNamed(result, "m-foot").map((frame) => frame.pageIndex)).toEqual([0, 2, 3, 5, 7]);
    expect(footerTexts(result)).toEqual([
      "Page 1 of 8",
      "Page 3 of 8",
      "Page 4 of 8",
      "Page 6 of 8",
      "Page 8 of 8",
    ]);
    expect(bodyTexts(result)).toEqual([
      "Body 1",
      "Body 2",
      "Body 3",
      "Body 4",
      "Body 5",
      "Body 6",
      "Body 7",
      "Body 8",
    ]);
  });

  it("recomputes page numbers and the page count after inserting a page", () => {
    const threePages = assignMaster(pagedMasterDoc(3), [0, 1, 2]);
    const before = layoutDocument(threePages, registry);
    expect(footerTexts(before)).toEqual(["Page 1 of 3", "Page 2 of 3", "Page 3 of 3"]);

    const inserted = applyCommand(threePages, {
      type: "AddPage",
      index: 1,
      page: {
        id: "pg-new",
        masterPageId: "mp",
        objects: [
          {
            id: "tf-new",
            type: "text",
            x: 0,
            y: 0,
            width: 400,
            height: 100,
            storyId: "body-new",
          },
        ],
      },
    }).document;
    const after = layoutDocument(inserted, registry);

    expect(bodyTexts(after)).toEqual(["Body 1", "Body new", "Body 2", "Body 3"]);
    expect(footerTexts(after)).toEqual([
      "Page 1 of 4",
      "Page 2 of 4",
      "Page 3 of 4",
      "Page 4 of 4",
    ]);
  });

  it("recomputes page numbers after reordering pages", () => {
    const fourPages = assignMaster(pagedMasterDoc(4), [0, 1, 2, 3]);
    const reordered = {
      ...fourPages,
      pages: [fourPages.pages[2]!, fourPages.pages[0]!, fourPages.pages[3]!, fourPages.pages[1]!],
    };
    const result = layoutDocument(reordered, registry);

    // Each page moves with its own body, while the master footer renumbers by the new position.
    expect(bodyTexts(result)).toEqual(["Body 3", "Body 1", "Body 4", "Body 2"]);
    expect(footerTexts(result)).toEqual([
      "Page 1 of 4",
      "Page 2 of 4",
      "Page 3 of 4",
      "Page 4 of 4",
    ]);
  });

  it("shows an edit to the master's story on every page that uses it", () => {
    const threePages = assignMaster(pagedMasterDoc(3), [0, 1, 2]);
    const before = layoutDocument(threePages, registry);
    expect(footerTexts(before)).toEqual(["Page 1 of 3", "Page 2 of 3", "Page 3 of 3"]);

    const store = new DocumentStore({ initialDocument: threePages });
    store.execute({
      type: "UpdateText",
      storyId: "footer",
      paragraphs: [{ id: "f1", runs: [{ text: "Revised page {{pageNumber}}/{{pageCount}}" }] }],
    });
    const result = layoutDocument(store.getDocument(), registry);

    expect(framesNamed(result, "m-foot")).toHaveLength(3);
    expect(footerTexts(result)).toEqual([
      "Revised page 1/3",
      "Revised page 2/3",
      "Revised page 3/3",
    ]);
  });

  it("lays out an edited master object on every page that uses it", () => {
    const threePages = assignMaster(pagedMasterDoc(3), [0, 1, 2]);
    const reference = framesNamed(layoutDocument(threePages, registry), "m-foot");
    const master = threePages.masterPages["mp"]!;

    const moved = parseDocument({
      ...threePages,
      masterPages: {
        mp: {
          ...master,
          objects: master.objects.map((object) =>
            object.id === "m-foot" ? ({ ...object, x: 100 } as PageObject) : object,
          ),
        },
      },
    });
    const edited = framesNamed(layoutDocument(moved, registry), "m-foot");

    expect(edited).toHaveLength(3);
    edited.forEach((frame, index) => {
      const original = reference[index]!;
      const originalRun = original.lines[0]?.runs[0];
      const editedRun = frame.lines[0]?.runs[0];
      expect(editedRun?.text).toBe(originalRun?.text);
      expect(editedRun?.x).toBeCloseTo((originalRun?.x ?? 0) + 100, 6);
    });
  });

  it("keeps an unknown token visible and warns, including on a master page", () => {
    const doc = assignMaster(pagedMasterDoc(2), [0, 1]);
    const master = doc.masterPages["mp"]!;
    const withUnknown = parseDocument({
      ...doc,
      masterPages: {
        mp: {
          ...master,
          objects: master.objects.map((object) =>
            object.id === "m-foot"
              ? ({
                  ...object,
                  storyId: "footer-unknown",
                } as PageObject)
              : object,
          ),
        },
      },
      stories: {
        ...doc.stories,
        "footer-unknown": {
          id: "footer-unknown",
          paragraphs: [{ id: "f1", runs: [{ text: "Page {{pageNumber}} {{Nope}}" }] }],
        },
      },
    });

    const result = layoutDocument(withUnknown, registry);
    expect(footerTexts(result)).toEqual(["Page 1 {{Nope}}", "Page 2 {{Nope}}"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.code).toBe("unknown-merge-field");
  });
});
