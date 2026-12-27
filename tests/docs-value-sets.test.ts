import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Docs value sets: every raster-DPI set quoted in `README.md` or `docs/*.md` must equal
 * `RASTER_DPIS`.
 *
 * `docs/GUARDS.md` row 70 (lesson 70) is the rule this file mechanises: a user-facing value set is
 * also written in prose, and #460 widened `RasterDpi` to 72 | 96 | 150 | 300 while documents went
 * on quoting the old 72/150/300 as the shipped set. A phrase blacklist would miss the same defect
 * spelled another way, so the check is semantic: read the constant out of its source file, recognise
 * the spellings the docs actually use (`72/96/150/300`, `72, 96, 150 or 300`,
 * `RasterDpi = 72 | 96 | 150 | 300`), and compare each quoted list to the constant as an unordered
 * set.
 *
 * The constant is parsed from the source text rather than imported from `@opub/pdf`: this test is
 * about what the source declares, and reading it as text keeps the check independent of a build.
 *
 * What it cannot do is judge prose. A sentence that describes the resolutions without listing the
 * numbers ("the four supported densities") is invisible here, a list whose separator is a word
 * other than `or` ("72 and 96") is not read as a set, and a list is only a claim when dpi/DPI/
 * raster/RasterDpi appears on the same line within a few words of it.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Where `RASTER_DPIS` is declared. */
const RASTER_SOURCE = "packages/pdf/src/rasterOptions.ts";

/**
 * Files whose DPI lists are recorded as history or held by the operator, allowlisted by name with
 * the reason they are not enforced. A file is listed here only when the old set is its subject, not
 * its claim about what ships today; a new stale quote anywhere else fails the scan.
 */
const ALLOWLIST: Readonly<Record<string, string>> = {
  "docs/LESSONS.md":
    "lesson 70 records the 72/150/300 defect and the widening to 96 dpi — the old set is the subject of the lesson, not a claim about the shipped set",
  "docs/GUARDS.md":
    "the guard ledger: row 70 quotes the historical set and the spellings this check must recognise",
  "docs/M6-GATE.md":
    'a dated M6 assessment of the tree at 773334e: criterion 8\'s title and the "raster contract" bullet record what gate-m6.test.ts asserted then, and row 8 states the set was widened to 72/96/150/300 by #460',
  "docs/MILESTONES.md":
    "the M6 plan as written: criterion 8's deliverable line is the promise that milestone was scoped against, not the current set",
  "docs/SPEC.md":
    "operator-owned v1.0/v1.1 specification: line 84's \"72, 150, 300 DPI\" predates #460 and editing this file is the operator's decision — an open stale quote, recorded here, not history",
};

/** How far from a number list the dpi/DPI/raster word may sit on the same line and still qualify. */
const ADJACENCY_WINDOW = 40;

/**
 * A DPI set quoted in prose: two or more numbers joined by `/`, `,`, `|` or `or`.
 *
 * Numbers are bounded to 36–1200 so pixel dimensions on a line that also says "dpi" — `612×792 at
 * 72, 1275×1650 at 150` — are not mistaken for a DPI list.
 */
const NUMBER_LIST_RE = /(?<![\d.])\d{2,4}(?:(?:\s*(?:\/|\||,)\s*|\s+or\s+)\d{2,4})+(?![\d.])/gi;
const SEPARATOR_RE = /\s*(?:\/|\||,)\s*|\s+or\s+/i;
const MIN_DPI = 36;
const MAX_DPI = 1200;

interface Claim {
  /** The file the claim was written in, repo-root-relative. */
  readonly file: string;
  /** 1-based line number in that file. */
  readonly line: number;
  /** The list exactly as the doc spelled it. */
  readonly quoted: string;
  /** The numbers in the list, in the order written. */
  readonly values: number[];
}

/** Reads `RASTER_DPIS` out of the source text; throws if the declaration stops being a literal list. */
async function readRasterDpis(): Promise<number[]> {
  const source = await readFile(path.join(root, RASTER_SOURCE), "utf8");
  const match = /export const RASTER_DPIS\b[^=]*=\s*\[([^\]]+)\]/.exec(source);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error(
      `${RASTER_SOURCE}: could not read \`export const RASTER_DPIS = [...]\` — the declaration changed shape, so this test cannot know the expected set`,
    );
  }
  const values = body.split(",").map((part) => Number(part.trim()));
  if (values.length === 0 || values.some((value) => !Number.isInteger(value))) {
    throw new Error(
      `${RASTER_SOURCE}: RASTER_DPIS parsed to ${JSON.stringify(values)}, which is not a list of integers`,
    );
  }
  return values;
}

/** The DPI-set claims on one line of markdown. */
function claimsOnLine(line: string, file: string, lineNumber: number): Claim[] {
  const claims: Claim[] = [];
  for (const match of line.matchAll(NUMBER_LIST_RE)) {
    const quoted = match[0];
    const start = match.index ?? 0;
    const context = line.slice(
      Math.max(0, start - ADJACENCY_WINDOW),
      Math.min(line.length, start + quoted.length + ADJACENCY_WINDOW),
    );
    if (!/dpi|raster/i.test(context)) continue;
    const values = quoted.split(SEPARATOR_RE).map((token) => Number(token.trim()));
    if (values.length < 2) continue;
    if (values.some((value) => !Number.isInteger(value) || value < MIN_DPI || value > MAX_DPI)) {
      continue;
    }
    claims.push({ file, line: lineNumber, quoted, values });
  }
  return claims;
}

/** The markdown files the guard scans: the README and every top-level `docs/*.md` page. */
async function scannedFiles(): Promise<string[]> {
  const entries = await readdir(path.join(root, "docs"), { withFileTypes: true });
  const pages = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `docs/${entry.name}`)
    .sort();
  return ["README.md", ...pages];
}

/** Every DPI-set claim in every scanned file, allowlisted or not. */
async function allClaims(): Promise<Claim[]> {
  const claims: Claim[] = [];
  for (const file of await scannedFiles()) {
    const text = await readFile(path.join(root, file), "utf8");
    text.split("\n").forEach((line, index) => {
      claims.push(...claimsOnLine(line, file, index + 1));
    });
  }
  return claims;
}

/** The claims the guard enforces: every file not allowlisted by name above. */
async function enforceableClaims(): Promise<Claim[]> {
  return (await allClaims()).filter((claim) => !Object.hasOwn(ALLOWLIST, claim.file));
}

/** Set equality, order-insensitive: `[96, 72, 96, 150, 300]` equals `[72, 96, 150, 300]`. */
function sameSet(quoted: readonly number[], expected: readonly number[]): boolean {
  const left = new Set(quoted);
  const right = new Set(expected);
  return left.size === right.size && [...left].every((value) => right.has(value));
}

/** A stable, sorted display of a list's members. */
function members(values: readonly number[]): string {
  return [...new Set(values)].sort((a, b) => a - b).join(", ");
}

/**
 * The claims the scan actually finds on the current tree: 15 in total, 7 enforced (README.md once,
 * docs/ARCHITECTURE.md five times, docs/CONTEXT.md once) and 8 in the allowlisted files
 * (docs/GUARDS.md once, docs/LESSONS.md once, docs/M6-GATE.md four times, docs/MILESTONES.md once,
 * docs/SPEC.md once). The floor below is the enforced count, so emptying or gutting the scan fails
 * the self-check instead of passing vacuously.
 */
const EXPECTED_ENFORCED_CLAIMS = 7;

describe("docs value sets", () => {
  it("recognises the DPI-set spellings the docs use", () => {
    const samples = [
      "PNG/JPEG raster export at\n72/96/150/300 DPI (the rasteriser",
      "JPEG at 72, 96, 150 or 300 dpi. It rasterises the PDF",
      "96 dpi a real raster resolution (`RasterDpi = 72 | 96 | 150 | 300`)",
    ];
    for (const sample of samples) {
      const claims = sample
        .split("\n")
        .flatMap((line, index) => claimsOnLine(line, "sample.md", index + 1));
      expect(
        claims.map((claim) => members(claim.values)),
        sample,
      ).toEqual(["72, 96, 150, 300"]);
    }
  });

  it("does not mistake single numbers, pixel sizes or other words for a DPI set", () => {
    const negatives = [
      "the golden proof is 72 dpi, 792 × 612 px",
      "pixel size is round(MediaBox pt · dpi/72) exactly (612×792 at 72, 1275×1650 at 150, 2550×3300 at 300)",
      "rasterises at 72 and 96 dpi",
      "the M6 gate lists 72/150/300 without the word",
    ];
    for (const sample of negatives) {
      expect(claimsOnLine(sample, "sample.md", 1), sample).toEqual([]);
    }
  });

  it("quotes the raster-DPI set consistently with RASTER_DPIS", async () => {
    const expected = await readRasterDpis();
    expect(expected.length, `${RASTER_SOURCE}: RASTER_DPIS is empty`).toBeGreaterThanOrEqual(2);

    const problems = (await enforceableClaims())
      .filter((claim) => !sameSet(claim.values, expected))
      .map(
        (claim) =>
          `${claim.file}:${claim.line}: quoted DPI set "${claim.quoted}" = [${members(claim.values)}], ` +
          `but RASTER_DPIS (${RASTER_SOURCE}) = [${members(expected)}]`,
      );
    expect(problems).toEqual([]);
  });

  it("recognises enough real claims that an empty scan cannot pass", async () => {
    const claims = await enforceableClaims();
    expect(
      claims.length,
      `only ${claims.length} DPI-set claim(s) recognised in README.md + docs/*.md (expected at least ${EXPECTED_ENFORCED_CLAIMS}) — the scan or the recogniser has gone blind`,
    ).toBeGreaterThanOrEqual(EXPECTED_ENFORCED_CLAIMS);

    const files = new Set(claims.map((claim) => claim.file));
    for (const file of ["README.md", "docs/ARCHITECTURE.md", "docs/CONTEXT.md"]) {
      expect(
        files.has(file),
        `no DPI-set claim recognised in ${file} — is the recogniser broken?`,
      ).toBe(true);
    }
  });

  it("allowlists only files that still carry a DPI-set claim", async () => {
    const claims = await allClaims();
    const stale = Object.keys(ALLOWLIST)
      .filter((file) => !claims.some((claim) => claim.file === file))
      .map((file) => `${file} (${ALLOWLIST[file]})`);
    expect(
      stale,
      "an allowlisted file no longer quotes a DPI set — delete its entry from ALLOWLIST so the guard covers it again",
    ).toEqual([]);
  });
});
