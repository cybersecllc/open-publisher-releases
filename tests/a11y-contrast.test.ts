/**
 * Contrast contract for the editor shell (#40, acceptance: "automated contrast + focus-ring checks
 * pass with an explicit exception ledger — no threshold loosening").
 *
 * `docs/ACCESSIBILITY.md` §6 publishes the colour pairs the shell paints text and focus rings in.
 * This test reads that table as the single source of truth — it does not carry a second copy of the
 * palette — and does five things with it:
 *
 * - recomputes every stated ratio from the two hexes in the row, so a row cannot claim a number the
 *   palette does not produce;
 * - holds every `Pass` row to **4.5:1**, the WCAG 2.1 SC 1.4.3 floor for text this small, and the
 *   constant here is asserted to be 4.5 so "no threshold loosening" is a check, not a promise;
 * - fails on any `Fail` row: a failing pair is a defect, not a table entry;
 * - requires every `Exempt` verdict to name an entry in the document's exception ledger, and that
 *   entry to cite a WCAG success criterion — an exception cannot be invented in prose;
 * - reads the shell source and fails when a token the table does not cover appears: `neutral-500`
 *   text outside a `disabled:` variant, or a `text-white` control painted on a fill with no measured
 *   row.
 *
 * A source read is enough for the token scan because the classes are literal strings in JSX; the
 * Playwright suite is what proves the rendered result.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps", "web", "src");
const auditPath = path.join(root, "docs", "ACCESSIBILITY.md");

/** WCAG 2.1 SC 1.4.3: 10–12 px shell text is well under the large-text threshold. */
const TEXT_MIN = 4.5;
/** WCAG 2.1 SC 1.4.11: a focus indicator is non-text, so its floor is 3:1. */
const RING_MIN = 3;
/** The table rounds to two decimals; a row may not drift further than half a rounding step. */
const RATIO_SLACK = 0.02;

/** Tailwind v4 palette values, mirrored from the classes the shell actually paints. */
const PALETTE: Record<string, string> = {
  "neutral-100": "#f5f5f5",
  "neutral-200": "#e5e5e5",
  "neutral-300": "#d4d4d4",
  "neutral-400": "#a3a3a3",
  "neutral-500": "#737373",
  "neutral-600": "#525252",
  "neutral-700": "#404040",
  "neutral-800": "#262626",
  "neutral-900": "#171717",
  "neutral-950": "#0a0a0a",
  "indigo-200": "#c7d2fe",
  "indigo-400": "#818cf8",
  "indigo-500": "#6366f1",
  "indigo-600": "#4f46e5",
  "indigo-700": "#4338ca",
  // The primary brand accent (issue #270) — declared in `apps/web/src/styles.css`. It resolves to
  // the indigo-600/700 hexes today, so the white-on-fill rows that measure those values cover it;
  // naming the token here is what makes the fill check apply to a `bg-brand-*` CTA at all.
  "brand-600": "#4f46e5",
  "brand-700": "#4338ca",
  "sky-200": "#bae6fd",
  "sky-500": "#0ea5e9",
  "sky-600": "#0284c7",
  "sky-700": "#0369a1",
  "sky-800": "#075985",
  "sky-950": "#082f49",
  "red-400": "#f87171",
  white: "#ffffff",
};

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map(
    (offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255,
  );
  const linear = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((left, right) => right - left) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

function audit(): string {
  return readFileSync(auditPath, "utf8");
}

/** The body of one `## ` section, up to the next `## ` heading. */
function section(heading: string): string {
  const text = audit();
  const start = text.indexOf(heading);
  if (start < 0) throw new Error(`docs/ACCESSIBILITY.md has no "${heading}" section`);
  const rest = text.slice(start + heading.length);
  const end = rest.indexOf("\n## ");
  return end < 0 ? rest : rest.slice(0, end);
}

/** Rows of a markdown table in `chunk`, as trimmed cells, header and separator dropped. */
function tableRows(chunk: string, columns: number): string[][] {
  return (
    chunk
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      )
      .filter((cells) => cells.length === columns)
      .filter((cells) => !cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === ""))
      // Table headers share the column count, so drop the known label row by name.
      .filter((cells) => !/^(id|Foreground|Claim|Check)$/.test(cells[0] ?? ""))
  );
}

type Row = { fg: string; bg: string; stated: number; verdict: string; where: string };

/** Every data row of §6, with the hexes and the stated ratio pulled out of it. */
function contrastRows(): Row[] {
  const rows: Row[] = [];
  for (const cells of tableRows(section("## 6. Colour contrast"), 5)) {
    const fg = cells[0]!.match(/#[0-9a-f]{6}/i)?.[0];
    const bg = cells[1]!.match(/#[0-9a-f]{6}/i)?.[0];
    const stated = Number(cells[2]!.match(/([\d.]+)\s*:\s*1/)?.[1]);
    if (fg === undefined || bg === undefined || !Number.isFinite(stated)) continue;
    rows.push({ fg, bg, stated, verdict: cells[3]!, where: cells[4]! });
  }
  return rows;
}

type Ledger = { id: string; pair: string; measured: string; why: string; rule: string };

function ledger(): Ledger[] {
  return tableRows(section("## Exception ledger"), 5).map((cells) => ({
    id: cells[0]!,
    pair: cells[1]!,
    measured: cells[2]!,
    why: cells[3]!,
    rule: cells[4]!,
  }));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|css)$/.test(entry) ? [full] : [];
  });
}

function sourceNames(): Set<string> {
  return new Set(sourceFiles(webSrc).map((file) => path.basename(file)));
}

/** Every literal class string in the shell that paints white text. */
function whiteTextClasses(): { file: string; classes: string }[] {
  const found: { file: string; classes: string }[] = [];
  for (const file of sourceFiles(webSrc)) {
    if (!file.endsWith(".tsx")) continue;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/"([^"\n]*\btext-white\b[^"\n]*)"/g)) {
      found.push({ file: path.basename(file), classes: match[1]! });
    }
  }
  return found;
}

describe("contrast contract", () => {
  it("applies the WCAG text floor without loosening it", () => {
    expect(TEXT_MIN).toBe(4.5);
    const chunk = section("## 6. Colour contrast");
    expect(chunk).toMatch(/minimum is \*\*4\.5:1\*\*/);
    expect(chunk).toMatch(/not 3:1/);
  });

  it("publishes a table with measured rows", () => {
    const rows = contrastRows();
    expect(rows.length).toBeGreaterThanOrEqual(10);
    for (const row of rows) {
      expect(row.verdict, `${row.fg} on ${row.bg} has no verdict`).not.toBe("");
    }
  });

  it("recomputes every stated ratio from the row's own hexes", () => {
    const drifted: string[] = [];
    for (const row of contrastRows()) {
      const measured = contrast(row.fg, row.bg);
      if (Math.abs(measured - row.stated) > RATIO_SLACK) {
        drifted.push(
          `${row.fg} on ${row.bg}: table says ${row.stated}:1, the palette measures ${measured.toFixed(2)}:1`,
        );
      }
    }
    expect(drifted).toEqual([]);
  });

  it("holds every passing row to 4.5:1 and leaves no failing row", () => {
    const under: string[] = [];
    const failing: string[] = [];
    for (const row of contrastRows()) {
      const measured = contrast(row.fg, row.bg);
      if (/^Fail/.test(row.verdict)) {
        failing.push(`${row.fg} on ${row.bg} at ${measured.toFixed(2)}:1 — ${row.where}`);
        continue;
      }
      if (/^Pass/.test(row.verdict) && measured < TEXT_MIN) {
        under.push(`${row.fg} on ${row.bg} at ${measured.toFixed(2)}:1 — ${row.where}`);
      }
    }
    expect(under).toEqual([]);
    expect(failing).toEqual([]);
  });

  it("requires every exempt row to name a ledger entry that cites its rule", () => {
    const entries = ledger();
    const ids = new Set(entries.map((entry) => entry.id));
    const problems: string[] = [];
    for (const row of contrastRows()) {
      const exempt = row.verdict.match(/^Exempt\s*\(([^)]+)\)/);
      if (exempt === null) {
        if (/^Exempt/.test(row.verdict)) {
          problems.push(`${row.fg} on ${row.bg} is exempt without naming a ledger id`);
        }
        continue;
      }
      const id = exempt[1]!;
      if (!ids.has(id)) {
        problems.push(`${row.fg} on ${row.bg} cites missing ledger entry ${id}`);
      }
    }
    for (const entry of entries) {
      const referenced = contrastRows().some((row) => row.verdict.includes(`(${entry.id})`));
      if (!referenced) problems.push(`ledger entry ${entry.id} is cited by no row`);
      if (!/WCAG 2\.1 SC 1\.4\.\d+/.test(entry.rule)) {
        problems.push(`ledger entry ${entry.id} does not cite a WCAG success criterion`);
      }
      if (!/[1-5]\.\d\d:1/.test(entry.measured)) {
        problems.push(`ledger entry ${entry.id} does not measure its pair`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("keeps the focus ring on its 3:1 non-text floor", () => {
    expect(RING_MIN).toBe(3);
    const ring = contrastRows().filter((row) => row.fg.toLowerCase() === "#818cf8");
    expect(ring.length).toBe(2);
    for (const row of ring) {
      expect(contrast(row.fg, row.bg), `${row.fg} on ${row.bg}`).toBeGreaterThanOrEqual(RING_MIN);
    }
  });

  it("cites only source files that still exist", () => {
    const names = sourceNames();
    const missing: string[] = [];
    for (const row of contrastRows()) {
      for (const match of row.where.matchAll(/`([\w./-]+\.(?:tsx|ts|css))(?::\d+)?`/g)) {
        const file = path.basename(match[1]!);
        if (!names.has(file)) missing.push(`${file} (row: ${row.fg} on ${row.bg})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("allows neutral-500 text only on disabled controls (ledger E1)", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(webSrc)) {
      if (!/\.(tsx|ts)$/.test(file)) continue;
      const source = readFileSync(file, "utf8").replaceAll("disabled:text-neutral-500", "");
      if (source.includes("text-neutral-500")) {
        offenders.push(path.relative(webSrc, file).split(path.sep).join("/"));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("measures every fill the shell paints white text on", () => {
    const rows = contrastRows();
    const problems: string[] = [];
    for (const { file, classes } of whiteTextClasses()) {
      for (const token of classes.split(/\s+/)) {
        if (token.startsWith("disabled:")) continue;
        const fill = token.match(/^(?:[a-z-]+:)?bg-([a-z]+-\d+)$/);
        if (fill === null) continue;
        const key = fill[1]!;
        const hex = PALETTE[key];
        if (hex === undefined) {
          problems.push(`${file}: no palette value for bg-${key} — measure it before using it`);
          continue;
        }
        const row = rows.find(
          (candidate) =>
            candidate.fg.toLowerCase() === "#ffffff" && candidate.bg.toLowerCase() === hex,
        );
        if (row === undefined) {
          problems.push(`${file}: white on bg-${key} (${hex}) has no row in §6`);
          continue;
        }
        if (!/^Pass/.test(row.verdict) || contrast(row.fg, row.bg) < TEXT_MIN) {
          problems.push(`${file}: white on bg-${key} is §6 "${row.verdict}"`);
        }
      }
    }
    expect([...new Set(problems)]).toEqual([]);
  });
});
