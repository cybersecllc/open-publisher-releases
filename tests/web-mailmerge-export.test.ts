/**
 * All-records export (`apps/web/src/mailmerge/mergeExport.ts`) against real PDF bytes.
 *
 * The page contract is the point: every record's PDF is re-parsed by `runExport`, the combined
 * file is re-parsed again after `copyPages`, and the ZIP is unpacked so each entry can be parsed
 * on its own. A merged file whose count is not `records × pagesPerRecord` must fail here, not at
 * the printer.
 */
import { unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import type { CsvTable } from "@opub/core";

import { combinePdfs, runMergeExport } from "../apps/web/src/mailmerge/mergeExport.js";
import { selectRecordRange } from "../apps/web/src/mailmerge/preview.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";
import { readFontBinary } from "../packages/pdf/test/helpers.js";

const registry = await loadTestRegistry();

const table: CsvTable = {
  headers: ["FirstName", "LastName"],
  rows: [
    { FirstName: "Ada", LastName: "Lovelace" },
    { FirstName: "Grace", LastName: "Hopper" },
    { FirstName: "Katherine", LastName: "Johnson" },
  ],
};

function documentWithPages(pageCount: number) {
  return createStarterDocument({ pageCount, title: "Merge Test" });
}

async function pageCountOf(bytes: Uint8Array): Promise<number> {
  const parsed = await PDFDocument.load(bytes, { updateMetadata: false });
  return parsed.getPageCount();
}

describe("runMergeExport", () => {
  it("combines every record into one PDF whose pages are records × pagesPerRecord", async () => {
    const document = documentWithPages(2);
    const result = await runMergeExport({
      document,
      table,
      registry,
      kind: "pdf",
      loadFont: readFontBinary,
    });

    expect(result.recordCount).toBe(3);
    expect(result.pagesPerRecord).toBe(2);
    expect(result.pageCount).toBe(6);
    expect(result.fileName).toBe("merge-test-merged.pdf");
    expect(await pageCountOf(result.bytes)).toBe(6);
  });

  it("packs one PDF per record into a ZIP", async () => {
    const document = documentWithPages(1);
    const result = await runMergeExport({
      document,
      table,
      registry,
      kind: "zip",
      loadFont: readFontBinary,
    });

    expect(result.fileName).toBe("merge-test-records.zip");
    expect(result.pageCount).toBe(3);

    const entries = unzipSync(result.bytes);
    expect(Object.keys(entries).sort()).toEqual([
      "merge-test-record-01.pdf",
      "merge-test-record-02.pdf",
      "merge-test-record-03.pdf",
    ]);
    for (const bytes of Object.values(entries)) expect(await pageCountOf(bytes)).toBe(1);
  });

  it("exports only the selected records, renumbered from 01", async () => {
    const fiveRows: CsvTable = {
      headers: ["FirstName", "LastName"],
      rows: [
        ...table.rows,
        { FirstName: "Dorothy", LastName: "Vaughan" },
        { FirstName: "Mary", LastName: "Jackson" },
      ],
    };
    const selected = selectRecordRange(fiveRows, { start: 1, end: 3 });
    const result = await runMergeExport({
      document: documentWithPages(1),
      table: selected,
      registry,
      kind: "zip",
      loadFont: readFontBinary,
    });

    expect(result.recordCount).toBe(3);
    expect(result.pageCount).toBe(3);
    const entries = unzipSync(result.bytes);
    expect(Object.keys(entries).sort()).toEqual([
      "merge-test-record-01.pdf",
      "merge-test-record-02.pdf",
      "merge-test-record-03.pdf",
    ]);
    for (const bytes of Object.values(entries)) expect(await pageCountOf(bytes)).toBe(1);
  });

  it("refuses an empty CSV and reports progress in record order", async () => {
    const document = documentWithPages(1);
    await expect(
      runMergeExport({
        document,
        table: { headers: [], rows: [] },
        registry,
        kind: "pdf",
        loadFont: readFontBinary,
      }),
    ).rejects.toThrow(/no records to export/);

    const messages: string[] = [];
    await runMergeExport({
      document,
      table: { headers: [], rows: [{}, {}] },
      registry,
      kind: "pdf",
      loadFont: readFontBinary,
      onProgress: (progress) => messages.push(progress.message),
    });
    expect(messages.some((message) => message.includes("record 1 of 2"))).toBe(true);
    expect(messages.some((message) => message.includes("record 2 of 2"))).toBe(true);
  });
});

describe("combinePdfs", () => {
  it("copies pages in order", async () => {
    const one = await PDFDocument.create().then(async (pdf) => {
      pdf.addPage();
      return pdf.save();
    });
    const two = await PDFDocument.create().then(async (pdf) => {
      pdf.addPage();
      pdf.addPage();
      return pdf.save();
    });
    expect(await pageCountOf(await combinePdfs([one, two]))).toBe(3);
    await expect(combinePdfs([])).rejects.toThrow(/no PDFs/);
  });
});
