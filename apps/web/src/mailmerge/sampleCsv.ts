/**
 * The "Download sample CSV" onboarding helper (#225, SPEC §3.5): a template CSV whose columns are
 * the merge fields the open document actually uses, so a first-time user can import it and see a
 * merged preview without hand-authoring a spreadsheet.
 *
 * Pure and React-free: `buildSampleCsv` takes the field names `listMergeFields` reports (reserved
 * layout tokens are already excluded there) and returns text. The panel owns the download itself.
 *
 * The output is deliberately plain RFC 4180: `\n` line endings only (no CRLF), cells quoted only
 * when they hold a comma, a double quote or a line break, and embedded quotes doubled. That is the
 * shape `parseCsv` reads back, so a downloaded file round-trips into the same headers and five rows.
 *
 * `sampleCsvDownload` is the panel's click handler in pure form: it decides the bytes and the file
 * name from the open document, and the panel only performs the browser download. That keeps the
 * handler testable in a Node test without a DOM.
 */
import { listMergeFields, type Document } from "@opub/core";

/** Columns used when the document has no `{{Field}}` tokens yet. */
export const DEFAULT_SAMPLE_FIELDS: readonly string[] = ["Name", "Company", "Role"];

/** Rows the sample carries. Five is enough to page through a merged preview. */
export const SAMPLE_RECORD_COUNT = 5;

/** Suggested download name; the panel passes it straight to the browser. */
export const SAMPLE_CSV_FILE_NAME = "mail-merge-sample.csv";

/**
 * Five realistic values per well-known field, matched case-insensitively. The comma and quote in
 * the address rows is intentional: it exercises the quoting the importer has to undo.
 */
const SAMPLE_VALUES: Readonly<Record<string, readonly string[]>> = {
  name: ["Ada Lovelace", "Grace Hopper", "Katherine Johnson", "Alan Turing", "Margaret Hamilton"],
  firstname: ["Ada", "Grace", "Katherine", "Alan", "Margaret"],
  first: ["Ada", "Grace", "Katherine", "Alan", "Margaret"],
  lastname: ["Lovelace", "Hopper", "Johnson", "Turing", "Hamilton"],
  last: ["Lovelace", "Hopper", "Johnson", "Turing", "Hamilton"],
  company: [
    "Analytical Engines Ltd",
    "US Navy",
    "NASA",
    "Bletchley Park",
    "MIT Instrumentation Lab",
  ],
  organization: [
    "Analytical Engines Ltd",
    "US Navy",
    "NASA",
    "Bletchley Park",
    "MIT Instrumentation Lab",
  ],
  role: [
    "Mathematician",
    "Rear Admiral",
    "Aerospace Technologist",
    "Cryptanalyst",
    "Lead Engineer",
  ],
  title: ["Editor", "Director", "Researcher", "Analyst", "Engineer"],
  department: ["Research", "Operations", "Flight Dynamics", "Signals", "Software"],
  team: ["Engines", "Logistics", "Orbit", "Cipher", "Apollo"],
  email: [
    "ada@example.com",
    "grace@example.com",
    "katherine@example.com",
    "alan@example.com",
    "margaret@example.com",
  ],
  phone: [
    "+1 202 555 0101",
    "+1 202 555 0102",
    "+1 202 555 0103",
    "+1 202 555 0104",
    "+1 202 555 0105",
  ],
  address: [
    "12 Baker Street, London",
    '221B "Sherlock" Road, London',
    "1 Infinite Loop, Cupertino",
    "Bletchley Park, Milton Keynes",
    "300 Apollo Way, Houston",
  ],
  city: ["London", "London", "Cupertino", "Milton Keynes", "Houston"],
  state: ["Greater London", "Greater London", "California", "Buckinghamshire", "Texas"],
  country: ["United Kingdom", "United Kingdom", "United States", "United Kingdom", "United States"],
  zip: ["NW1 6XE", "NW1 6XE", "95014", "MK3 6EB", "77058"],
  postalcode: ["NW1 6XE", "NW1 6XE", "95014", "MK3 6EB", "77058"],
  date: ["2027-01-15", "2027-02-12", "2027-03-19", "2027-04-23", "2027-05-28"],
  event: ["Winter Gala", "Spring Meetup", "Summer Fair", "Autumn Expo", "Year-End Party"],
};

/** `Row 1` … `Row 5` for fields with no canned values, so every column still looks like data. */
function fallbackValue(row: number): string {
  return `Sample ${row + 1}`;
}

/** One field's value for one row, preferring realistic data and falling back to a placeholder. */
function sampleValue(field: string, row: number): string {
  const values = SAMPLE_VALUES[field.toLowerCase()];
  return values?.[row] ?? fallbackValue(row);
}

/**
 * One CSV cell: quoted only when it contains a comma, quote, CR or LF, with embedded quotes
 * doubled. Everything else is emitted verbatim — a plain name never grows quotes.
 */
export function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * Builds a five-record CSV whose header row is `fields` in the order given.
 *
 * Empty input falls back to `Name,Company,Role` so the button still produces something importable
 * on a blank document. Names are trimmed, blank names dropped and repeats collapsed, because
 * `parseCsv` refuses a duplicate or blank header — a template we wrote must never fail to import.
 */
export function buildSampleCsv(fields: readonly string[]): string {
  const source = fields.length === 0 ? DEFAULT_SAMPLE_FIELDS : fields;
  const names: string[] = [];
  for (const field of source) {
    const name = field.trim();
    if (name === "" || names.includes(name)) continue;
    names.push(name);
  }

  const lines: string[] = [names.map(csvCell).join(",")];
  for (let row = 0; row < SAMPLE_RECORD_COUNT; row += 1) {
    lines.push(names.map((name) => csvCell(sampleValue(name, row))).join(","));
  }
  return `${lines.join("\n")}\n`;
}

/** The file a "Download sample CSV" click should save: its bytes and its name. */
export interface SampleCsvDownload {
  readonly blob: Blob;
  readonly fileName: string;
}

/**
 * The panel's download handler, without the browser: the open document's merge fields go in, the
 * CSV text becomes the Blob, and the name is the shared constant.
 *
 * `listMergeFields` already drops reserved layout tokens, so `{{pageNumber}}`/`{{pageCount}}` can
 * never become columns here. The panel calls this and then `saveBlob` with what it returns.
 */
export function sampleCsvDownload(document: Document): SampleCsvDownload {
  const csv = buildSampleCsv(listMergeFields(document).names);
  return {
    blob: new Blob([csv], { type: "text/csv;charset=utf-8" }),
    fileName: SAMPLE_CSV_FILE_NAME,
  };
}
