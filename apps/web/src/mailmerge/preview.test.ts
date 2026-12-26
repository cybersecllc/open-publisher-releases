import { describe, expect, it } from "vitest";

import { buildAddressLabels } from "@opub/templates";
import { parseCsv, parseDocument, type Document, type MailMergeRecord } from "@opub/core";

import { mergedPageBudget, pagesPerRecord } from "./mergeExport.js";
import { previewRecord } from "./preview.js";

const doc = parseDocument(buildAddressLabels());

function labelTable(count: number) {
  const records: MailMergeRecord[] = Array.from({ length: count }, (_unused, index) => ({
    Name: `Person ${index + 1}`,
    Street: `${index + 1} Main St`,
    CityStateZip: "Town, CA 90001",
  }));
  return { headers: ["Name", "Street", "CityStateZip"], rows: records };
}

/** The joined text of one slot's story. */
function slotText(document: Document, frameId: string): string {
  const frame = document.pages[0]?.objects.find(
    (object) => object.type === "text" && object.id === frameId,
  );
  if (frame === undefined || frame.type !== "text") throw new Error(`no frame ${frameId}`);
  return (document.stories[frame.storyId]?.paragraphs ?? [])
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join(" ");
}

describe("previewRecord on a multi-up sheet", () => {
  it("shows the packed sheet with a distinct record per slot", () => {
    const preview = previewRecord(doc, labelTable(35), 0);
    expect(preview.index).toBe(0);
    expect(preview.total).toBe(35);
    expect(slotText(preview.document, "tf-al-label-1-sheet1")).toContain("Person 1");
    expect(slotText(preview.document, "tf-al-label-2-sheet1")).toContain("Person 2");
    expect(slotText(preview.document, "tf-al-label-30-sheet1")).toContain("Person 30");
  });

  it("switches to the sheet the selected record sits on", () => {
    const preview = previewRecord(doc, labelTable(35), 30);
    expect(preview.document.id).toBe("tpl-address-labels-sheet2");
    expect(slotText(preview.document, "tf-al-label-1-sheet2")).toContain("Person 31");
    expect(slotText(preview.document, "tf-al-label-5-sheet2")).toContain("Person 35");
    expect(slotText(preview.document, "tf-al-label-6-sheet2")).toBe("");
  });
});

describe("mergedPageBudget on a packed sheet", () => {
  it("counts sheets, not records, when many records share a page", () => {
    const pages = pagesPerRecord(doc);
    expect(pages).toBe(1);
    expect(mergedPageBudget(30, pages, 30).totalPages).toBe(1);
    expect(mergedPageBudget(35, pages, 30).totalPages).toBe(2);
    expect(mergedPageBudget(3, pages).totalPages).toBe(3);
  });

  it("names the sheet files in export order", async () => {
    const { sheetPdfFileName } = await import("./mergeExport.js");
    expect(sheetPdfFileName("30-up Address Labels", 0, 2)).toBe(
      "30-up-address-labels-sheet-01.pdf",
    );
  });
});

describe("previewRecord on a plain document", () => {
  it("still expands a single record", () => {
    const single: Document = parseDocument({
      ...buildAddressLabels(),
      id: "tpl-single-label",
      stories: {
        "s-one": {
          id: "s-one",
          paragraphs: [{ id: "p-one", runs: [{ text: "{{Name}}" }] }],
        },
      },
      pages: [
        {
          id: "pg-one",
          objects: [
            {
              id: "tf-one",
              type: "text",
              x: 0,
              y: 0,
              width: 200,
              height: 72,
              storyId: "s-one",
            },
          ],
          guides: [],
        },
      ],
    });
    const preview = previewRecord(single, parseCsv("Name\nAda\n"), 0);
    expect(preview.document.id).toBe("tpl-single-label-r1");
    // Expansion suffixes every id with the record number, frames included.
    expect(slotText(preview.document, "tf-one-r1")).toBe("Ada");
  });
});
