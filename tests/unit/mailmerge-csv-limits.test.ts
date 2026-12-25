/**
 * Import caps for the mail-merge CSV picker (#235).
 *
 * The panel used to call `file.text()` on whatever the user picked and hand the whole string to
 * `parseCsv`. A multi-hundred-MiB export or a 50k-row table then froze the WebView. These caps are
 * the refusal contract: a file over 10 MiB is refused before it is read, and a parsed table over
 * 5,000 records or 200 columns is refused with a sentence the panel can show verbatim.
 */
import { describe, expect, it } from "vitest";

import {
  MAX_CSV_BYTES,
  MAX_CSV_COLUMNS,
  MAX_CSV_ROWS,
  checkCsvFileSize,
  importCsvText,
} from "../../apps/web/src/mailmerge/csv.js";

/** `count` records of one column, under a single header. */
function csvWithRows(count: number): string {
  return `Name\n${Array.from({ length: count }, (_, index) => `R${index}`).join("\n")}\n`;
}

/** `count` columns in the header and one matching data row. */
function csvWithColumns(count: number): string {
  const header = Array.from({ length: count }, (_, index) => `C${index}`).join(",");
  const row = Array.from({ length: count }, (_, index) => `v${index}`).join(",");
  return `${header}\n${row}\n`;
}

describe("CSV import caps", () => {
  it("documents the limits the issue asked for", () => {
    expect(MAX_CSV_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_CSV_ROWS).toBe(5_000);
    expect(MAX_CSV_COLUMNS).toBe(200);
  });

  it("refuses an oversized file by its byte size before any read", () => {
    const refusal = checkCsvFileSize(MAX_CSV_BYTES + 1);
    expect(refusal).not.toBeNull();
    expect(refusal?.code).toBe("file-too-large");
    expect(refusal?.message).toContain("10 MiB");
    expect(refusal?.message).toMatch(/split/i);

    // Exactly at the cap is allowed; the limit is inclusive.
    expect(checkCsvFileSize(MAX_CSV_BYTES)).toBeNull();
    expect(checkCsvFileSize(1024)).toBeNull();
  });

  it("refuses text whose UTF-8 bytes exceed the cap", () => {
    const oversized = `Name\n${"x".repeat(MAX_CSV_BYTES)}`;
    const result = importCsvText(oversized);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("file-too-large");
    expect(result.message).toContain("10 MiB");
  });

  it("counts multibyte text by bytes, not code units", () => {
    // 4 MiB of 4-byte emoji is 1M code units but 4,194,304 bytes: still under the cap.
    const multibyte = `Name\n${"😀".repeat(1_000_000)}`;
    const result = importCsvText(multibyte);
    expect(result.ok).toBe(true);
  });

  it("refuses a table with more records than the row cap", () => {
    const result = importCsvText(csvWithRows(MAX_CSV_ROWS + 1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("too-many-rows");
    expect(result.message).toContain("5,000");
    expect(result.message).toMatch(/records/);
    expect(result.message).toMatch(/split/i);
  });

  it("accepts exactly the row cap", () => {
    const result = importCsvText(csvWithRows(MAX_CSV_ROWS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recordCount).toBe(MAX_CSV_ROWS);
  });

  it("refuses a table with more columns than the column cap", () => {
    const result = importCsvText(csvWithColumns(MAX_CSV_COLUMNS + 1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("too-many-columns");
    expect(result.message).toContain("200");
    expect(result.message).toMatch(/columns/);
  });

  it("accepts exactly the column cap", () => {
    const result = importCsvText(csvWithColumns(MAX_CSV_COLUMNS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.headers).toHaveLength(MAX_CSV_COLUMNS);
  });

  it("keeps the engine's own reasons for malformed CSV", () => {
    const ragged = importCsvText("A,B\n1\n");
    expect(ragged.ok).toBe(false);
    if (ragged.ok) return;
    expect(ragged.code).toBe("ragged-row");
    expect(ragged.row).toBe(2);
  });
});
