import { describe, expect, it } from "vitest";

import { buildAddressLabels, buildNameBadges } from "@opub/templates";
import {
  packSheets,
  parseDocument,
  validateDocument,
  type Document,
  type MailMergeRecord,
} from "@opub/core";

/** One label record: the three fields the 30-up template binds. */
function labelRecord(index: number): MailMergeRecord {
  const number = index + 1;
  return {
    Name: `Person ${number}`,
    Street: `${number} Main St`,
    CityStateZip: `Town ${number}, CA 9000${index % 10}`,
  };
}

function labelRecords(count: number): MailMergeRecord[] {
  return Array.from({ length: count }, (_unused, index) => labelRecord(index));
}

/** The bound text of one slot, paragraphs joined by a space. */
function slotText(doc: Document, frameId: string): string {
  const frame = doc.pages[0]?.objects.find(
    (object) => object.type === "text" && object.id === frameId,
  );
  if (frame === undefined || frame.type !== "text") throw new Error(`no frame ${frameId}`);
  const story = doc.stories[frame.storyId];
  if (story === undefined) throw new Error(`no story ${frame.storyId}`);
  return story.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join(" ");
}

describe("30-up Address Labels sheet packing", () => {
  it("puts 30 distinct records on one sheet", () => {
    const doc = parseDocument(buildAddressLabels());
    const { sheets, sheetCount, blankSlotsOnLastSheet } = packSheets(doc, labelRecords(30), 30);
    expect(sheetCount).toBe(1);
    expect(blankSlotsOnLastSheet).toBe(0);
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0];
    if (sheet === undefined) throw new Error("no sheet");

    for (let slot = 1; slot <= 30; slot += 1) {
      const text = slotText(sheet, `tf-al-label-${slot}-sheet1`);
      expect(text).toContain(`Person ${slot}`);
      expect(text).toContain(`${slot} Main St`);
    }
    // Thirty frames, thirty distinct stories — no slot repeats another.
    expect(new Set(Object.keys(sheet.stories)).size).toBe(30);
    expect(validateDocument(sheet)).toEqual([]);
  });

  it("prints 35 records on two sheets: sheet 2 has 5 filled slots and 25 blank ones", () => {
    const doc = parseDocument(buildAddressLabels());
    const { sheets, sheetCount, blankSlotsOnLastSheet } = packSheets(doc, labelRecords(35), 30);
    expect(sheetCount).toBe(2);
    // 2 sheets × 30 slots = 60; 35 records leave 25 slots blank (the issue's "5 trailing slots"
    // are the five that are filled).
    expect(blankSlotsOnLastSheet).toBe(25);
    expect(sheets).toHaveLength(2);

    const first = sheets[0];
    const second = sheets[1];
    if (first === undefined || second === undefined) throw new Error("missing sheet");
    expect(slotText(first, "tf-al-label-1-sheet1")).toContain("Person 1");
    expect(slotText(first, "tf-al-label-30-sheet1")).toContain("Person 30");
    expect(slotText(second, "tf-al-label-1-sheet2")).toContain("Person 31");
    expect(slotText(second, "tf-al-label-5-sheet2")).toContain("Person 35");

    for (let slot = 6; slot <= 30; slot += 1) {
      const frame = second.pages[0]?.objects.find(
        (object) => object.type === "text" && object.id === `tf-al-label-${slot}-sheet2`,
      );
      if (frame === undefined || frame.type !== "text") throw new Error(`no frame ${slot}`);
      expect(second.stories[frame.storyId]?.paragraphs).toEqual([]);
    }
    expect(validateDocument(second)).toEqual([]);
  });

  it("is idempotent: packing twice gives identical sheets and leaves the template alone", () => {
    const doc = parseDocument(buildAddressLabels());
    const before = structuredClone(doc);
    const first = packSheets(doc, labelRecords(35), 30);
    const second = packSheets(doc, labelRecords(35), 30);
    expect(JSON.stringify(first.sheets)).toBe(JSON.stringify(second.sheets));
    expect(doc).toEqual(before);
  });
});

describe("6-up Event Name Badges sheet packing", () => {
  it("puts 6 distinct records on one sheet", () => {
    const doc = parseDocument(buildNameBadges());
    const records: MailMergeRecord[] = Array.from({ length: 6 }, (_unused, index) => ({
      FirstName: `First${index + 1}`,
      LastName: `Last${index + 1}`,
      Organization: `Org ${index + 1}`,
      Role: "Speaker",
    }));
    const { sheets, sheetCount, blankSlotsOnLastSheet } = packSheets(doc, records, 6);
    expect(sheetCount).toBe(1);
    expect(blankSlotsOnLastSheet).toBe(0);
    const sheet = sheets[0];
    if (sheet === undefined) throw new Error("no sheet");
    for (let slot = 1; slot <= 6; slot += 1) {
      expect(slotText(sheet, `tf-nb-badge-${slot}-sheet1`)).toContain(`First${slot} Last${slot}`);
    }
    expect(validateDocument(sheet)).toEqual([]);
  });

  it("spills 8 records onto a second sheet with four blank badges", () => {
    const doc = parseDocument(buildNameBadges());
    const records: MailMergeRecord[] = Array.from({ length: 8 }, (_unused, index) => ({
      FirstName: `First${index + 1}`,
      LastName: `Last${index + 1}`,
      Organization: `Org ${index + 1}`,
      Role: "Attendee",
    }));
    const { sheets, blankSlotsOnLastSheet } = packSheets(doc, records, 6);
    expect(blankSlotsOnLastSheet).toBe(4);
    const second = sheets[1];
    if (second === undefined) throw new Error("no second sheet");
    expect(slotText(second, "tf-nb-badge-1-sheet2")).toContain("First7 Last7");
    expect(slotText(second, "tf-nb-badge-2-sheet2")).toContain("First8 Last8");
    for (let slot = 3; slot <= 6; slot += 1) {
      const frame = second.pages[0]?.objects.find(
        (object) => object.type === "text" && object.id === `tf-nb-badge-${slot}-sheet2`,
      );
      if (frame === undefined || frame.type !== "text") throw new Error(`no frame ${slot}`);
      expect(second.stories[frame.storyId]?.paragraphs).toEqual([]);
    }
  });
});
