/**
 * The sample-CSV template (#225): the header must be the document's own merge fields, in document
 * order, and the text must be CSV `parseCsv` reads back — same headers, five records, quoting
 * undone exactly.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { listMergeFields, parseCsv, type Document, type Story } from "@opub/core";

import {
  buildSampleCsv,
  csvCell,
  DEFAULT_SAMPLE_FIELDS,
  sampleCsvDownload,
  SAMPLE_CSV_FILE_NAME,
  SAMPLE_RECORD_COUNT,
} from "../../apps/web/src/mailmerge/index";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument";

/** The starter document with `text` as the first body paragraph's single run. */
function documentWithText(text: string): Document {
  const base = createStarterDocument();
  const story = base.stories["story_body"];
  if (story === undefined) throw new Error("fixture is missing story_body");
  const first = story.paragraphs[0];
  if (first === undefined) throw new Error("fixture is empty");
  const bound: Story = {
    ...story,
    paragraphs: [
      { ...first, runs: [{ ...(first.runs[0] ?? {}), text }] },
      ...story.paragraphs.slice(1),
    ],
  };
  return { ...base, stories: { ...base.stories, story_body: bound } };
}

describe("buildSampleCsv", () => {
  it("uses the document's detected fields, in document order, as the header row", () => {
    const document = documentWithText("{{Company}} — {{Name}} — {{Role}} · page {{pageNumber}}");
    const manifest = listMergeFields(document);
    expect(manifest.names).toEqual(["Company", "Name", "Role"]);

    const csv = buildSampleCsv(manifest.names);
    expect(csv.split("\n")[0]).toBe("Company,Name,Role");
  });

  it("parses cleanly back into the same headers and five records", () => {
    const document = documentWithText("{{Company}} {{Name}} {{Role}} {{pageCount}}");
    const manifest = listMergeFields(document);
    const table = parseCsv(buildSampleCsv(manifest.names));

    expect(table.headers).toEqual(manifest.names);
    expect(table.rows).toHaveLength(SAMPLE_RECORD_COUNT);
    for (const row of table.rows) {
      expect(Object.keys(row)).toEqual(manifest.names);
      expect(Object.values(row).every((value) => value !== "")).toBe(true);
    }
  });

  it("ends every line with \\n and never emits CRLF", () => {
    const csv = buildSampleCsv(["Name"]);
    expect(csv).not.toContain("\r");
    expect(csv.endsWith("\n")).toBe(true);
    expect(csv.split("\n")).toHaveLength(SAMPLE_RECORD_COUNT + 2);
  });

  it("quotes cell values with commas and doubles embedded quotes", () => {
    const csv = buildSampleCsv(["Address", "Name"]);
    expect(csv).toContain('"221B ""Sherlock"" Road, London"');
    expect(csv).toContain('"12 Baker Street, London"');
    expect(csv).toContain("Ada Lovelace");

    const table = parseCsv(csv);
    expect(table.headers).toEqual(["Address", "Name"]);
    expect(table.rows[0]?.Address).toBe("12 Baker Street, London");
    expect(table.rows[1]?.Address).toBe('221B "Sherlock" Road, London');
  });

  it("quotes a field name containing a comma so the header survives the import", () => {
    const csv = buildSampleCsv(["First, Last", "Name"]);
    expect(csv.split("\n")[0]).toBe('"First, Last",Name');
    expect(parseCsv(csv).headers).toEqual(["First, Last", "Name"]);
  });

  it("falls back to Name,Company,Role when the document has no fields", () => {
    expect(buildSampleCsv([]).split("\n")[0]).toBe(DEFAULT_SAMPLE_FIELDS.join(","));
  });

  it("drops blank names and collapses repeats, which parseCsv would refuse", () => {
    const csv = buildSampleCsv(["Name", " ", "Name", "City"]);
    expect(parseCsv(csv).headers).toEqual(["Name", "City"]);
  });
});

describe("csvCell", () => {
  it("emits plain values untouched", () => {
    expect(csvCell("Ada Lovelace")).toBe("Ada Lovelace");
  });

  it("quotes commas, quotes and line breaks", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell("line\rbreak")).toBe('"line\rbreak"');
  });
});

describe("sampleCsvDownload", () => {
  it("saves the open document's merge fields as a parseable CSV, reserved tokens excluded", async () => {
    const document = documentWithText(
      "{{Company}} — {{Name}} — {{Role}} · page {{pageNumber}} of {{pageCount}}",
    );
    const download = sampleCsvDownload(document);
    const text = await download.blob.text();
    const table = parseCsv(text);

    expect(download.fileName).toBe(SAMPLE_CSV_FILE_NAME);
    expect(download.fileName.endsWith(".csv")).toBe(true);
    expect(download.blob.type).toBe("text/csv;charset=utf-8");
    expect(table.headers).toEqual(listMergeFields(document).names);
    expect(table.headers).not.toContain("pageNumber");
    expect(table.headers).not.toContain("pageCount");
    expect(table.rows).toHaveLength(SAMPLE_RECORD_COUNT);
  });

  it("falls back to Name,Company,Role on a document with no merge fields", async () => {
    const document = documentWithText("A document without any merge tokens.");
    const table = parseCsv(await sampleCsvDownload(document).blob.text());

    expect(table.headers).toEqual(DEFAULT_SAMPLE_FIELDS);
    expect(table.rows).toHaveLength(SAMPLE_RECORD_COUNT);
    expect(Object.keys(table.rows[0] ?? {})).toEqual(DEFAULT_SAMPLE_FIELDS);
  });

  it("is the handler the panel's button calls, and only saveBlob touches the browser", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const panel = readFileSync(
      path.join(root, "apps", "web", "src", "components", "MailMergePanel.tsx"),
      "utf8",
    );

    expect(panel).toContain('data-testid="merge-download-sample"');
    expect(panel).toMatch(/onClick=\{downloadSampleCsv\}/);
    expect(panel).toMatch(/sampleCsvDownload\(document\)/);
    expect(panel).toMatch(/saveBlob\(blob, fileName\)/);
  });
});
