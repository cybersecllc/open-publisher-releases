import { describe, expect, it } from "vitest";
import {
  detectNupSheetPlan,
  expandDocument,
  packSheets,
  packedSheetCount,
  parseDocument,
  type DocumentInput,
  type MailMergeRecord,
} from "@opub/core";

/**
 * A minimal four-slot label sheet: four text frames, all sharing `s-label`, in reading order.
 * Positions are arbitrary because packing never touches geometry.
 */
const fourUp: DocumentInput = {
  schemaVersion: 1,
  id: "fx-four-up",
  title: "Four Up",
  displayUnit: "pt",
  pageSetup: {
    widthPt: 200,
    heightPt: 200,
    facingPages: false,
    margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 0 },
  },
  stories: {
    "s-label": {
      id: "s-label",
      paragraphs: [
        { id: "p-name", runs: [{ text: "{{Name}}" }] },
        { id: "p-city", runs: [{ text: "{{City}}" }] },
      ],
    },
  },
  pages: [
    {
      id: "pg-sheet",
      objects: [1, 2, 3, 4].map((slot) => ({
        id: `tf-label-${slot}`,
        type: "text" as const,
        x: 0,
        y: (slot - 1) * 50,
        width: 100,
        height: 50,
        storyId: "s-label",
      })),
      guides: [],
    },
  ],
  assets: {},
};

const plain: DocumentInput = {
  ...fourUp,
  id: "fx-plain",
  stories: { "s-body": { id: "s-body", paragraphs: [{ id: "p-1", runs: [{ text: "Hello" }] }] } },
  pages: [
    {
      id: "pg-1",
      objects: [
        { id: "tf-body", type: "text", x: 0, y: 0, width: 100, height: 50, storyId: "s-body" },
      ],
      guides: [],
    },
  ],
};

function records(...names: string[]): MailMergeRecord[] {
  return names.map((name, index) => ({ Name: name, City: `City ${index + 1}` }));
}

/** The bound text of one frame's story, paragraphs joined by a space. */
function frameText(doc: ReturnType<typeof parseDocument>, frameId: string): string {
  const page = doc.pages[0];
  const frame = page?.objects.find((object) => object.type === "text" && object.id === frameId);
  if (frame === undefined || frame.type !== "text") throw new Error(`no frame ${frameId}`);
  const story = doc.stories[frame.storyId];
  if (story === undefined) throw new Error(`no story ${frame.storyId}`);
  return story.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join(" ");
}

describe("detectNupSheetPlan", () => {
  it("finds the four frames sharing the merge story, in document order", () => {
    expect(detectNupSheetPlan(parseDocument(fourUp))).toEqual({
      pageIndex: 0,
      storyId: "s-label",
      frameIds: ["tf-label-1", "tf-label-2", "tf-label-3", "tf-label-4"],
      slotCount: 4,
    });
  });

  it("returns null for a one-frame document", () => {
    expect(detectNupSheetPlan(parseDocument(plain))).toBeNull();
  });
});

describe("packSheets", () => {
  it("fills consecutive slots with consecutive records (4 records → 1 sheet)", () => {
    const { sheets, sheetCount, blankSlotsOnLastSheet } = packSheets(
      parseDocument(fourUp),
      records("Ada", "Grace", "Alan", "Edsger"),
      4,
    );
    expect(sheetCount).toBe(1);
    expect(blankSlotsOnLastSheet).toBe(0);
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0];
    if (sheet === undefined) throw new Error("no sheet");
    expect(frameText(sheet, "tf-label-1-sheet1")).toBe("Ada City 1");
    expect(frameText(sheet, "tf-label-2-sheet1")).toBe("Grace City 2");
    expect(frameText(sheet, "tf-label-3-sheet1")).toBe("Alan City 3");
    expect(frameText(sheet, "tf-label-4-sheet1")).toBe("Edsger City 4");
  });

  it("starts a new sheet when the slots run out (6 records → 2 sheets, 2 blank slots)", () => {
    const { sheets, sheetCount, blankSlotsOnLastSheet } = packSheets(
      parseDocument(fourUp),
      records("A", "B", "C", "D", "E", "F"),
      4,
    );
    expect(sheetCount).toBe(2);
    expect(blankSlotsOnLastSheet).toBe(2);
    const second = sheets[1];
    if (second === undefined) throw new Error("no second sheet");
    expect(frameText(second, "tf-label-1-sheet2")).toBe("E City 5");
    expect(frameText(second, "tf-label-2-sheet2")).toBe("F City 6");
    // The trailing slots keep a frame but carry an empty story: blank paper, not a repeat.
    const blank = second.pages[0]?.objects.find(
      (object) => object.type === "text" && object.id === "tf-label-3-sheet2",
    );
    if (blank === undefined || blank.type !== "text") throw new Error("no blank frame");
    expect(second.stories[blank.storyId]?.paragraphs).toEqual([]);
  });

  it("is idempotent and leaves the input document untouched", () => {
    const doc = parseDocument(fourUp);
    const before = structuredClone(doc);
    const table = records("A", "B", "C", "D", "E");
    const first = packSheets(doc, table, 4);
    const second = packSheets(doc, table, 4);
    expect(JSON.stringify(first.sheets)).toBe(JSON.stringify(second.sheets));
    expect(doc).toEqual(before);
  });

  it("builds one sheet on request without losing the record's id suffix", () => {
    const { sheets } = packSheets(parseDocument(fourUp), records("A", "B", "C", "D", "E", "F"), 4, {
      sheetNumbers: [1],
    });
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0];
    if (sheet === undefined) throw new Error("no sheet");
    expect(sheet.id).toBe("fx-four-up-sheet2");
    // Record 5 keeps the `-r5` suffix `expandDocument` would give it in a full export.
    expect(Object.keys(sheet.stories).sort()).toEqual(
      ["s-label-r5", "s-label-r6", "s-label-sheet2-blank3", "s-label-sheet2-blank4"].sort(),
    );
  });

  it("reports the same slot count and pages as the engine's expansion", () => {
    const doc = parseDocument(fourUp);
    const table = records("A", "B");
    const { documents } = expandDocument(doc, { headers: [], rows: table });
    expect(documents).toHaveLength(2);
    expect(documents[0]?.pages).toHaveLength(1);
  });

  it("refuses a document that is not a multi-up sheet", () => {
    expect(() => packSheets(parseDocument(plain), records("A"), 2)).toThrow(/not a multi-up sheet/);
  });

  it("refuses a slot count larger than the sheet has", () => {
    expect(() => packSheets(parseDocument(fourUp), records("A"), 5)).toThrow(RangeError);
    expect(() => packSheets(parseDocument(fourUp), records("A"), 1)).toThrow(RangeError);
  });

  it("refuses an out-of-range or repeated sheet number", () => {
    const doc = parseDocument(fourUp);
    expect(() =>
      packSheets(doc, records("A", "B", "C", "D", "E"), 4, { sheetNumbers: [2] }),
    ).toThrow(RangeError);
    expect(() =>
      packSheets(doc, records("A", "B", "C", "D", "E"), 4, { sheetNumbers: [0, 0] }),
    ).toThrow(RangeError);
  });
});

describe("packedSheetCount", () => {
  it("rounds up and handles the empty case", () => {
    expect(packedSheetCount(30, 30)).toBe(1);
    expect(packedSheetCount(35, 30)).toBe(2);
    expect(packedSheetCount(31, 30)).toBe(2);
    expect(packedSheetCount(0, 30)).toBe(0);
    expect(() => packedSheetCount(3, 0)).toThrow(RangeError);
  });
});
