/**
 * Property/fuzz suite for the CSV/TSV delimited-text scanner (#652): `parseCsv` (mail-merge
 * import) and `parseCsvRows(source, "\t")` (table paste, re-exported by `@opub/core`) must each
 * resolve to a parsed table or a structured `CsvError` with a documented code and row number.
 *
 * The corpus is a small RFC 4180 sample carrying every shape the scanner branches on — a quoted
 * comma, an escaped quote, an embedded CRLF, a BOM — and the text mutator targets record starts,
 * quotes and delimiters. A failing case prints its seed and mutation index.
 */
import { describe, expect, it } from "vitest";

import { CsvError, parseCsv, parseCsvRows } from "../src/mailmerge.js";
import { TEXT_OPERATORS, mutateText, runFuzz } from "./fuzz/mutator.js";

/** Every code `parseCsv` may raise; a new one must be documented here first. */
const DOCUMENTED_CODES = new Set<string>([
  "empty-header",
  "duplicate-header",
  "ragged-row",
  "unterminated-quote",
]);

/** `parseCsvRows` has no header or rectangle rules, so only an unterminated quote can refuse. */
const ROW_CODES = new Set<string>(["unterminated-quote"]);

function csvRefusalCode(error: unknown): string | undefined {
  if (!(error instanceof CsvError)) return undefined;
  const code: string = error.code;
  if (code.length === 0) return undefined;
  return DOCUMENTED_CODES.has(code) ? code : `undocumented:${code}`;
}

function rowRefusalCode(error: unknown): string | undefined {
  if (!(error instanceof CsvError)) return undefined;
  const code: string = error.code;
  if (code.length === 0) return undefined;
  return ROW_CODES.has(code) ? code : `undocumented:${code}`;
}

const CSV_CORPUS = [
  "\uFEFFName,Email,City,Notes",
  '"Doe, Jane",jane@example.com,Paris,"Line one\r\nLine two"',
  'Bob,bob@example.com,"São Paulo","He said ""hi"""',
  "Ada,ada@example.com,London,",
  "",
].join("\r\n");

const TSV_CORPUS = [
  "Name\tEmail\tCity\tNotes",
  "Doe, Jane\tjane@example.com\tParis\tLine one",
  'Bob\tbob@example.com\tSão Paulo\tHe said "hi"',
  "",
].join("\n");

/** Record starts, quotes, delimiters and line breaks: the offsets the scanner branches on. */
function textBoundaries(text: string): number[] {
  const offsets: number[] = [];
  for (let offset = 0; offset < text.length; offset += 1) {
    const char = text[offset]!;
    if (
      char === "\n" ||
      char === "\r" ||
      char === '"' ||
      char === "," ||
      char === "\t" ||
      char === "\0"
    ) {
      offsets.push(offset);
    }
  }
  return offsets;
}

const MAX_CASES = 240;

describe("CSV mail-merge parser under mutation (#652)", () => {
  it(`mutates ${MAX_CASES} cases from a fixed seed; each parses or refuses with a code`, () => {
    const report = runFuzz<string>({
      label: "csv",
      seed: 652_004,
      cases: MAX_CASES,
      corpus: () => CSV_CORPUS,
      boundaries: textBoundaries,
      mutate: mutateText,
      run: (text) => {
        const table = parseCsv(text);
        // A parsed table must satisfy the header contract: non-empty, unique column names and one
        // value per header on every row. A mutation that breaks that is a defect, not a refusal.
        expect(table.headers.length).toBeGreaterThan(0);
        expect(new Set(table.headers).size).toBe(table.headers.length);
        expect(table.headers.every((name) => name.trim() !== "")).toBe(true);
        for (const row of table.rows) {
          expect(Object.keys(row)).toHaveLength(table.headers.length);
          expect(Object.values(row).every((value) => typeof value === "string")).toBe(true);
        }
        return "parsed";
      },
      refusalCode: csvRefusalCode,
    });

    expect(report.cases).toBe(MAX_CASES);
    expect(report.operators.size).toBe(TEXT_OPERATORS.length);
    expect(report.outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) => outcome.startsWith("refused:")).length,
    ).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) =>
        outcome.startsWith("refused:undocumented:"),
      ),
    ).toEqual([]);
    expect(report.slowestMs).toBeLessThan(1_000);
  });
});

describe("TSV table-paste parser under mutation (#652)", () => {
  it(`mutates ${MAX_CASES} TSV cases from a fixed seed; each parses or refuses with a code`, () => {
    const report = runFuzz<string>({
      label: "tsv",
      seed: 652_005,
      cases: MAX_CASES,
      corpus: () => TSV_CORPUS,
      boundaries: textBoundaries,
      mutate: mutateText,
      run: (text) => {
        const rows = parseCsvRows(text, "\t");
        // A paste is deliberately ragged and headerless; the scanner's only contract is that every
        // row is a non-empty list of string fields.
        for (const row of rows) {
          expect(Array.isArray(row)).toBe(true);
          expect(row.length).toBeGreaterThan(0);
          expect(row.every((field) => typeof field === "string")).toBe(true);
        }
        return "parsed";
      },
      refusalCode: rowRefusalCode,
    });

    expect(report.cases).toBe(MAX_CASES);
    expect(report.operators.size).toBe(TEXT_OPERATORS.length);
    expect(report.outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) =>
        outcome.startsWith("refused:undocumented:"),
      ),
    ).toEqual([]);
    expect(report.slowestMs).toBeLessThan(1_000);
  });

  it("refuses an unterminated quote in a TSV paste with unterminated-quote", () => {
    let thrown: unknown;
    try {
      parseCsvRows('a\tb\n"never closed\tstill open', "\t");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CsvError);
    expect((thrown as CsvError).code).toBe("unterminated-quote");
    expect((thrown as CsvError).row).toBe(2);
  });
});

describe("CSV/TSV parsing budgets (#652)", () => {
  // A wall-clock sample inside the parallel unit lane measures the runner, not the scanner
  // (guard 74): the same 200-column / 5 000-row parse timed ~900 ms here and 2 190-2 689 ms on the
  // shared rig.
  // So these two guards assert SHAPE instead of absolute speed: the scanner must stay linear in
  // input size. Each compares the fastest of three runs at 1/8 of the input against the fastest of
  // three at the full size (8x the cells). Linear costs ~8x; quadratic costs ~64x. The bound is
  // 16x + 2 000 ms (a 2x-linear allowance plus a fixed cushion large enough that a fast small
  // sample cannot make noise look superlinear), and every sample is printed. A 30 s ceiling stays
  // as a hang detector only.
  const fastestOfThree = (run: () => void): { fastestMs: number; samples: number[] } => {
    const samples: number[] = [];
    let fastestMs = Number.POSITIVE_INFINITY;
    for (let index = 0; index < 3; index += 1) {
      const started = performance.now();
      run();
      const elapsedMs = performance.now() - started;
      samples.push(Math.round(elapsedMs));
      if (elapsedMs < fastestMs) fastestMs = elapsedMs;
    }
    return { fastestMs, samples };
  };

  it(
    "parses a paste at the app's 200-column / 5 000-row limits without superlinear cost",
    { timeout: 60_000 },
    () => {
      // `MAX_CSV_COLUMNS` and `MAX_CSV_ROWS` (apps/web/src/mailmerge/csv.ts) are the app's import
      // ceiling; the core scanner has no byte cap of its own, so the assertion here is the scanner's
      // growth shape at the largest table the app will accept.
      const columns = 200;
      const rows = 5_000;
      const header = Array.from({ length: columns }, (_, index) => `c${index}`).join(",");
      const record = Array.from({ length: columns }, (_, index) => `v${index}`).join(",");
      const pasteOf = (rowCount: number): string =>
        [header, ...Array.from({ length: rowCount }, () => record)].join("\n");
      const small = pasteOf(rows / 8);
      const full = pasteOf(rows);
      expect(full.length).toBeGreaterThan(1_000_000);

      const smallRun = fastestOfThree(() => void parseCsv(small));
      let table = parseCsv(full);
      const fullRun = fastestOfThree(() => {
        table = parseCsv(full);
      });
      expect(table.headers).toHaveLength(columns);
      expect(table.rows).toHaveLength(rows);
      const bound = 16 * smallRun.fastestMs + 2_000;
      console.log(
        `[#652] CSV 8x rows: small ${smallRun.samples.join(", ")} ms, full ${fullRun.samples.join(", ")} ms, bound ${Math.round(bound)} ms`,
      );
      expect(
        fullRun.fastestMs,
        `8x rows: small ${smallRun.samples.join(", ")} ms vs full ${fullRun.samples.join(", ")} ms (bound ${Math.round(bound)})`,
      ).toBeLessThan(bound);
      expect(fullRun.fastestMs).toBeLessThan(30_000);
    },
  );

  it(
    "terminates on a 1 MB quote-heavy paste without quadratic blow-up",
    { timeout: 60_000 },
    () => {
      // Alternating escaped quotes and delimiters is the scanner's worst case for field copying.
      const line = '"a""b"\t"c,d"\n';
      const small = `a\tb\n${line.repeat(10_000)}`;
      const full = `a\tb\n${line.repeat(80_000)}`;
      expect(full.length).toBeGreaterThan(1_000_000);

      const smallRun = fastestOfThree(() => void parseCsvRows(small, "\t"));
      let rows: unknown[] = [];
      const fullRun = fastestOfThree(() => {
        rows = parseCsvRows(full, "\t");
      });
      expect(rows.length).toBeGreaterThan(60_000);
      const bound = 16 * smallRun.fastestMs + 2_000;
      console.log(
        `[#652] TSV 8x input: small ${smallRun.samples.join(", ")} ms, full ${fullRun.samples.join(", ")} ms, bound ${Math.round(bound)} ms`,
      );
      expect(
        fullRun.fastestMs,
        `8x input: small ${smallRun.samples.join(", ")} ms vs full ${fullRun.samples.join(", ")} ms (bound ${Math.round(bound)})`,
      ).toBeLessThan(bound);
      expect(fullRun.fastestMs).toBeLessThan(30_000);
    },
  );
});
