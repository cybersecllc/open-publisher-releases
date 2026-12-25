/**
 * CSV import for the mail-merge panel: the engine's `parseCsv` behind a result type the UI can
 * render without a try/catch of its own.
 *
 * `parseCsv` throws `CsvError` with a stable `code` and, for row problems, the 1-based CSV row
 * number (the header is row 1). The panel needs both the table for binding and the plain sentence
 * to show under the file picker, so this module returns one or the other — never both.
 *
 * Import is bounded (#235). A picked file is checked by its byte size *before* it is read, so a
 * huge export never becomes a string in memory; the parsed table is then checked for records and
 * columns. Each refusal is a `CsvImportFailure` with a code the panel can style and a sentence a
 * non-technical user can act on.
 */
import { CsvError, parseCsv, type CsvErrorCode, type CsvTable } from "@opub/core";

/** Largest CSV the panel will read, in bytes. Checked against `File.size` before any read. */
export const MAX_CSV_BYTES = 10 * 1024 * 1024;

/** Largest number of data records (header excluded) a single import may carry. */
export const MAX_CSV_ROWS = 5_000;

/** Largest number of columns (fields in the header row) a single import may carry. */
export const MAX_CSV_COLUMNS = 200;

/** Stable reasons the panel refuses a CSV before the engine ever parses it. */
export type CsvLimitCode = "file-too-large" | "too-many-rows" | "too-many-columns";

/** A refused CSV: the engine's (or the cap's) reason code, its message, and the row when known. */
export interface CsvImportFailure {
  readonly ok: false;
  readonly code: CsvErrorCode | CsvLimitCode | "unknown";
  /** Plain sentence for the panel, e.g. `row 4: the header has 3 columns but this row has 2`. */
  readonly message: string;
  /** 1-based CSV row (header = 1), when the engine could attribute the problem to one. */
  readonly row?: number;
}

/** A parsed CSV, with the counts the panel shows above the field list. */
export interface CsvImportSuccess {
  readonly ok: true;
  readonly table: CsvTable;
  readonly headers: readonly string[];
  readonly recordCount: number;
}

export type CsvImportResult = CsvImportSuccess | CsvImportFailure;

/** `10 MiB`, `512 KiB`, `900 B` — for the refusal sentences. */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${mib.toFixed(Number.isInteger(mib) ? 0 : 1)} MiB`;
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

/**
 * UTF-8 byte length of `text`, counted only far enough to prove it is over `limit`.
 *
 * Returns the exact count when the text fits, and any value greater than `limit` when it does
 * not, so the caller can refuse a 200 MiB string without walking all of it.
 */
function utf8ByteLength(text: string, limit: number): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A high surrogate plus its low partner is one 4-byte character.
      bytes += 4;
      index += 1;
    } else bytes += 3;
    if (bytes > limit) return bytes;
  }
  return bytes;
}

function tooLargeFailure(bytes: number): CsvImportFailure {
  return {
    ok: false,
    code: "file-too-large",
    message: `This CSV is ${formatBytes(
      bytes,
    )}; the limit is ${formatBytes(MAX_CSV_BYTES)}. Split it into smaller files and import them one at a time.`,
  };
}

/**
 * Refuses a file over the byte cap from its `File.size`, before the panel reads it.
 *
 * `null` means the file is small enough to read. This is the only check that can run before the
 * bytes exist in memory, so the panel calls it before `file.text()`.
 */
export function checkCsvFileSize(bytes: number): CsvImportFailure | null {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return bytes > MAX_CSV_BYTES ? tooLargeFailure(bytes) : null;
}

/** Turns any thrown value into a panel-safe failure, keeping `CsvError`'s code and row. */
export function describeCsvError(error: unknown): CsvImportFailure {
  if (error instanceof CsvError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.row === undefined ? {} : { row: error.row }),
    };
  }
  return {
    ok: false,
    code: "unknown",
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Parses CSV text and never throws.
 *
 * The byte cap is applied first, from the text's UTF-8 length (or `options.byteLength` when the
 * caller already knows the file's size), so an oversized paste or read is refused without being
 * parsed. Rows and columns are checked on the parsed table; the engine's own messages are shown
 * verbatim for malformed CSV, since they already name the row.
 */
export function importCsvText(
  text: string,
  options: { readonly byteLength?: number } = {},
): CsvImportResult {
  const bytes = options.byteLength ?? utf8ByteLength(text, MAX_CSV_BYTES);
  if (bytes > MAX_CSV_BYTES) return tooLargeFailure(bytes);

  let table: CsvTable;
  try {
    table = parseCsv(text);
  } catch (error) {
    return describeCsvError(error);
  }

  if (table.headers.length > MAX_CSV_COLUMNS) {
    return {
      ok: false,
      code: "too-many-columns",
      message: `This CSV has ${table.headers.length.toLocaleString("en-US")} columns; the limit is ${MAX_CSV_COLUMNS.toLocaleString("en-US")}. Remove unused columns and import it again.`,
    };
  }
  if (table.rows.length > MAX_CSV_ROWS) {
    return {
      ok: false,
      code: "too-many-rows",
      message: `This CSV has ${table.rows.length.toLocaleString("en-US")} records; the limit is ${MAX_CSV_ROWS.toLocaleString("en-US")}. Split it into smaller files and export them one at a time.`,
    };
  }

  return {
    ok: true,
    table,
    headers: table.headers,
    recordCount: table.rows.length,
  };
}

/** `3 records · 4 columns` — the summary line under the file name. */
export function describeCsvTable(headers: readonly string[], recordCount: number): string {
  const columns = headers.length;
  return `${recordCount} record${recordCount === 1 ? "" : "s"} · ${columns} column${
    columns === 1 ? "" : "s"
  }`;
}
