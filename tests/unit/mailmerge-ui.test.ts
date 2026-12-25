import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import type { Document, Story } from "@opub/core";

import {
  clampRecordIndex,
  crc32,
  describeCsvTable,
  diffFields,
  importCsvText,
  insertMergeToken,
  insertionTargetStoryId,
  mergeFileStem,
  mergedPageBudget,
  mergedPdfFileName,
  mergedZipFileName,
  mergeToken,
  previewRecord,
  recordLabel,
  recordPdfFileName,
  zipStore,
} from "../../apps/web/src/mailmerge/index";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument";

/** The starter document with a token in the body story. */
function documentWithToken(text = "Hello {{FirstName}}!"): Document {
  const base = createStarterDocument();
  const story = base.stories["story_body"];
  if (story === undefined) throw new Error("fixture is missing story_body");
  const first = story.paragraphs[0];
  if (first === undefined || first.runs[0] === undefined) throw new Error("fixture is empty");
  const bound: Story = {
    ...story,
    paragraphs: [{ ...first, runs: [{ ...first.runs[0], text }] }, ...story.paragraphs.slice(1)],
  };
  return { ...base, stories: { ...base.stories, story_body: bound } };
}

function table(rows: Record<string, string>[]) {
  return { headers: ["FirstName", "LastName"], rows };
}

describe("importCsvText", () => {
  it("parses a CSV into headers and records", () => {
    const result = importCsvText("First, Last\nAda,Lovelace\nGrace,Hopper\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.headers).toEqual(["First", "Last"]);
    expect(result.recordCount).toBe(2);
    expect(result.table.rows[1]).toEqual({ First: "Grace", Last: "Hopper" });
  });

  it("reports a ragged row with its 1-based CSV row number", () => {
    const result = importCsvText("First,Last\nAda,Lovelace\nGrace\n");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("ragged-row");
    expect(result.row).toBe(3);
    expect(result.message).toContain("row 3");
  });

  it("reports an empty header plainly", () => {
    const result = importCsvText(",,\nAda,Lovelace\n");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("empty-header");
    expect(result.row).toBe(1);
    expect(result.message.toLowerCase()).toContain("header");
  });

  it("summarises the table for the panel", () => {
    expect(describeCsvTable(["A", "B"], 2)).toBe("2 records · 2 columns");
    expect(describeCsvTable(["A"], 1)).toBe("1 record · 1 column");
  });
});

describe("diffFields", () => {
  it("names fields present on only one side, preserving order", () => {
    expect(diffFields(["Name", "City", "Zip"], ["Name", "Zip", "Country"])).toEqual({
      csvOnly: ["Country"],
      documentOnly: ["City"],
      matched: ["Name", "Zip"],
    });
  });
});

describe("insertMergeToken", () => {
  const story: Story = {
    id: "s1",
    paragraphs: [
      {
        id: "p1",
        runs: [
          { text: "Hello ", fontSizePt: 12 },
          { text: "world", fontSizePt: 18, fontWeight: 700 },
        ],
      },
    ],
  };

  it("appends the token to the story's last run without mutating the input", () => {
    const next = insertMergeToken(story, "FirstName");
    expect(next.paragraphs[0]?.runs.map((run) => run.text)).toEqual([
      "Hello ",
      "world",
      "{{FirstName}}",
    ]);
    expect(story.paragraphs[0]?.runs.map((run) => run.text)).toEqual(["Hello ", "world"]);
  });

  it("inserts at a caret inside a run and keeps the run's formatting on the token", () => {
    const next = insertMergeToken(story, "City", { paragraphId: "p1", offset: 9 });
    const runs = next.paragraphs[0]?.runs ?? [];
    expect(runs.map((run) => run.text)).toEqual(["Hello ", "wor", "{{City}}", "ld"]);
    expect(runs[2]).toMatchObject({ fontSizePt: 18, fontWeight: 700 });
  });

  it("rejects a field name with braces", () => {
    expect(() => mergeToken("a{b")).toThrow(/not a usable merge field/);
    expect(mergeToken("  Name  ")).toBe("{{Name}}");
  });
});

describe("insertionTargetStoryId", () => {
  it("finds the story of the single selected text frame", () => {
    const doc = createStarterDocument();
    const text = doc.pages[0]?.objects.find((object) => object.type === "text");
    expect(text?.id).toBeDefined();
    expect(insertionTargetStoryId(doc, 0, [text?.id ?? ""])).toBe("story_title");
  });

  it("refuses an empty, multi- or non-text selection", () => {
    const doc = createStarterDocument();
    const objects = doc.pages[0]?.objects ?? [];
    const shape = objects.find((object) => object.type === "shape");
    expect(insertionTargetStoryId(doc, 0, [])).toBeNull();
    expect(
      insertionTargetStoryId(
        doc,
        0,
        objects.map((object) => object.id),
      ),
    ).toBeNull();
    if (shape !== undefined) expect(insertionTargetStoryId(doc, 0, [shape.id])).toBeNull();
  });
});

describe("previewRecord", () => {
  it("binds the selected record into a copy and leaves the source document alone", () => {
    const doc = documentWithToken();
    const preview = previewRecord(doc, table([{ FirstName: "Ada", LastName: "L" }]), 0);
    const runs = preview.document.stories["story_body-r1"]?.paragraphs[0]?.runs ?? [];
    expect(runs.map((run) => run.text).join("")).toBe("Hello Ada!");
    // The open document still has its token and unsuffixed ids.
    expect(doc.stories["story_body"]?.paragraphs[0]?.runs[0]?.text).toBe("Hello {{FirstName}}!");
    expect(doc.stories["story_body-r1"]).toBeUndefined();
  });

  it("uses the record's own 1-based suffix and clamps out-of-range indices", () => {
    const doc = documentWithToken();
    const preview = previewRecord(
      doc,
      table([
        { FirstName: "Ada", LastName: "L" },
        { FirstName: "Grace", LastName: "H" },
      ]),
      9,
    );
    expect(preview.index).toBe(1);
    expect(preview.document.stories["story_body-r2"]?.paragraphs[0]?.runs[0]?.text).toBe(
      "Hello Grace!",
    );
  });

  it("reports an unknown field instead of throwing", () => {
    const doc = documentWithToken("Hello {{Missing}}");
    const preview = previewRecord(doc, table([{ FirstName: "Ada", LastName: "L" }]), 0);
    expect(preview.warnings.map((warning) => warning.field)).toContain("Missing");
  });

  it("refuses an empty table", () => {
    expect(() => previewRecord(documentWithToken(), table([]), 0)).toThrow(/no records/);
    expect(clampRecordIndex(5, 0)).toBe(0);
    expect(recordLabel(2, 12)).toBe("Record 3 of 12");
  });
});

describe("export naming and budget", () => {
  it("builds stable file names", () => {
    expect(mergeFileStem("Quarterly Report!")).toBe("quarterly-report");
    expect(mergedPdfFileName("My Doc")).toBe("my-doc-merged.pdf");
    expect(mergedZipFileName("My Doc")).toBe("my-doc-records.zip");
    expect(recordPdfFileName("My Doc", 2, 12)).toBe("my-doc-record-03.pdf");
    expect(recordPdfFileName("My Doc", 0, 3)).toBe("my-doc-record-01.pdf");
  });

  it("multiplies records by pages and rejects empty inputs", () => {
    expect(mergedPageBudget(3, 2)).toEqual({
      recordCount: 3,
      pagesPerRecord: 2,
      totalPages: 6,
    });
    expect(() => mergedPageBudget(0, 2)).toThrow(/no records/);
    expect(() => mergedPageBudget(2, 0)).toThrow(/no pages/);
  });
});

describe("zipStore", () => {
  it("writes a store-method archive every unzip tool can read", () => {
    const bytes = zipStore([
      { name: "a.txt", bytes: new TextEncoder().encode("hello") },
      { name: "nested/b.bin", bytes: new Uint8Array([1, 2, 3]) },
    ]);
    const files = unzipSync(bytes);
    expect(Object.keys(files).sort()).toEqual(["a.txt", "nested/b.bin"]);
    expect(new TextDecoder().decode(files["a.txt"])).toBe("hello");
    expect([...(files["nested/b.bin"] ?? [])]).toEqual([1, 2, 3]);
  });

  it("computes the standard CRC-32 vector and rejects duplicates", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(() =>
      zipStore([
        { name: "same.pdf", bytes: new Uint8Array([1]) },
        { name: "same.pdf", bytes: new Uint8Array([2]) },
      ]),
    ).toThrow(/Duplicate ZIP entry/);
    expect(() => zipStore([])).toThrow(/at least one file/);
  });
});
