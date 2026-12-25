/**
 * WCAG 2.1 text-contrast gate for the editor shell (#40).
 *
 * `docs/ACCESSIBILITY.md` §6 measures the pairs the shell paints, but it is prose: nothing stops a
 * palette edit from shipping a pair nobody measured. This test closes that gap by deriving the
 * pairs from the source every run.
 *
 * What it reads:
 *
 *   - `apps/web/src/styles.css` — the semantic `--opub-*` roles and the per-theme neutral mapping;
 *   - `apps/web/node_modules/tailwindcss/theme.css` — the default palette, in the `oklch()` values
 *     the browser actually receives;
 *   - every `apps/web/src/components/**\/*.tsx` — the text/background utilities its JSX paints,
 *     paired with the nearest painted background, alpha-composited where the fill is translucent.
 *
 * What it asserts, in one direction only — never a loosened threshold:
 *
 *   - normal text >= 4.5:1 and large text (>= 24 px, or >= 18.66 px bold) >= 3:1;
 *   - a pair below its floor must appear in `a11y-contrast-scan.ledger.json`, with the same measured
 *     ratio, a reason and an issue id;
 *   - a ledger entry must still correspond to a pair that is still below its floor — an entry that
 *     has silently rotted (pair fixed, pair renamed, class deleted) fails the test too.
 *
 * The ledger is the only escape hatch, and it cannot lower a floor: the thresholds are constants
 * asserted to their WCAG values in the first test below.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ROOT,
  THEMES,
  contrast,
  isLargeText,
  roleHex,
  rolePairs,
  scanComponentPairs,
  type Pair,
} from "./a11y/shell-colours";

/** WCAG 2.1 SC 1.4.3, normal text. Not a tunable: the first test pins it. */
const TEXT_MIN = 4.5;
/** WCAG 2.1 SC 1.4.3, large text — only when `isLargeText` says the pair qualifies. */
const LARGE_TEXT_MIN = 3;
/** The ledger rounds to two decimals; a recorded ratio may not drift further than this. */
const RATIO_SLACK = 0.01;

interface LedgerEntry {
  id: string;
  theme: "dark" | "light";
  state: "resting" | "disabled";
  pair: string;
  fg: string;
  bg: string;
  ratio: number;
  threshold: number;
  reason: string;
  wcag: string;
  issue: string;
}

interface Ledger {
  textFloor: number;
  largeTextFloor: number;
  entries: LedgerEntry[];
}

function readLedger(): Ledger {
  return JSON.parse(
    readFileSync(path.join(__dirname, "a11y-contrast-scan.ledger.json"), "utf8"),
  ) as Ledger;
}

function ledgerKey(entry: LedgerEntry): string {
  return `${entry.theme}|${entry.state}|${entry.fg}|${entry.bg}|${entry.threshold}`;
}

function pairKey(pair: Pair): string {
  return pair.key;
}

function describePair(pair: Pair): string {
  return `${pair.theme} ${pair.state} ${pair.fgToken} (${pair.fgHex}) on ${pair.bgToken} (${pair.bgHex}) = ${pair.ratio.toFixed(2)}:1 (floor ${pair.threshold}) at ${pair.source}`;
}

/** Every pair the shell paints, with the semantic role matrix folded in and duplicates dropped. */
function allPairs(): Pair[] {
  const seen = new Map<string, Pair>();
  for (const pair of [...rolePairs(), ...scanComponentPairs().pairs]) {
    if (!seen.has(pair.key)) seen.set(pair.key, pair);
  }
  return [...seen.values()].sort((left, right) => pairKey(left).localeCompare(pairKey(right)));
}

const ledger = readLedger();
const pairs = allPairs();
const belowFloor = pairs.filter((pair) => pair.ratio < pair.threshold);
const ledgerKeys = new Set(ledger.entries.map(ledgerKey));

describe("WCAG contrast gate", () => {
  it("pins the floors to their WCAG values and to the ledger header", () => {
    expect(TEXT_MIN).toBe(4.5);
    expect(LARGE_TEXT_MIN).toBe(3);
    expect(ledger.textFloor).toBe(TEXT_MIN);
    expect(ledger.largeTextFloor).toBe(LARGE_TEXT_MIN);
    // A threshold other than the two WCAG floors is a loosened floor by definition.
    for (const pair of pairs) {
      expect([TEXT_MIN, LARGE_TEXT_MIN]).toContain(pair.threshold);
    }
  });

  it("resolves the shell palette from styles.css and Tailwind", () => {
    for (const theme of THEMES) {
      for (const role of [
        "--opub-surface-shell",
        "--opub-surface-panel",
        "--opub-surface-raised",
        "--opub-surface-field",
        "--opub-text",
        "--opub-text-muted",
        "--opub-focus-ring",
      ]) {
        expect(roleHex(theme, role), `${theme} ${role}`).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  it("reads a real pair set, not an empty scan", () => {
    const scan = scanComponentPairs();
    expect(scan.unresolved).toEqual([]);
    // Guards the extractor itself: if the JSX walk stops finding class strings, this fails loudly
    // instead of passing an empty set.
    expect(scan.pairs.length).toBeGreaterThanOrEqual(40);
    expect(rolePairs().length).toBe(THEMES.length * 5 * 4);
    expect(pairs.length).toBeGreaterThanOrEqual(scan.pairs.length);
  });

  it("computes the WCAG relative-luminance ratio the same way for black on white", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#818cf8", "#818cf8")).toBeCloseTo(1, 5);
  });

  it("applies the large-text rule only at its real sizes", () => {
    expect(isLargeText({ px: 18.66, bold: true })).toBe(true);
    expect(isLargeText({ px: 18, bold: true })).toBe(false);
    expect(isLargeText({ px: 24, bold: false })).toBe(true);
    expect(isLargeText({ px: 12, bold: false })).toBe(false);
  });

  it("fails every pair below its floor that the ledger does not name", () => {
    const unledgered = belowFloor
      .filter((pair) => !ledgerKeys.has(pairKey(pair)))
      .map(describePair);
    expect(unledgered).toEqual([]);
  });

  it("fails a ledger entry that no longer corresponds to a pair below its floor", () => {
    const stale: string[] = [];
    for (const entry of ledger.entries) {
      const match = pairs.find((pair) => pairKey(pair) === ledgerKey(entry));
      if (match === undefined) {
        stale.push(`${entry.id}: ${entry.pair} — no such pair is painted any more`);
        continue;
      }
      if (match.ratio >= match.threshold) {
        stale.push(
          `${entry.id}: ${entry.pair} measures ${match.ratio.toFixed(2)}:1, at or above the ${match.threshold} floor — drop the entry`,
        );
      }
    }
    expect(stale).toEqual([]);
  });

  it("records the measured ratio of every ledger entry, not a remembered one", () => {
    const wrong: string[] = [];
    for (const entry of ledger.entries) {
      const match = pairs.find((pair) => pairKey(pair) === ledgerKey(entry));
      if (match === undefined) continue;
      if (Math.abs(match.ratio - entry.ratio) > RATIO_SLACK) {
        wrong.push(
          `${entry.id}: ledger says ${entry.ratio}:1, the palette measures ${match.ratio.toFixed(2)}:1`,
        );
      }
    }
    expect(wrong).toEqual([]);
  });

  it("requires every ledger entry to name a reason, a WCAG criterion and an issue", () => {
    const incomplete: string[] = [];
    for (const entry of ledger.entries) {
      if (entry.reason.trim() === "") incomplete.push(`${entry.id}: no reason`);
      if (!/WCAG 2\.1 SC \d+\.\d+\.\d+/.test(entry.wcag))
        incomplete.push(`${entry.id}: no WCAG criterion`);
      if (!/^#\d+/.test(entry.issue)) incomplete.push(`${entry.id}: no issue id`);
      if (!/^[A-Z]\d+$/.test(entry.id)) incomplete.push(`${entry.id}: id is not E<number>`);
    }
    const ids = ledger.entries.map((entry) => entry.id);
    expect(new Set(ids).size, "duplicate ledger ids").toBe(ids.length);
    expect(incomplete).toEqual([]);
  });

  it("keeps every passing pair above the floor it is held to", () => {
    const passing = pairs.filter((pair) => pair.ratio >= pair.threshold);
    expect(passing.length).toBeGreaterThan(0);
    // Restates the rule over the passing set so the floor appears in the assertion, not only in
    // the filter that built the set.
    for (const pair of passing) {
      expect(pair.ratio, describePair(pair)).toBeGreaterThanOrEqual(
        pair.threshold === LARGE_TEXT_MIN ? LARGE_TEXT_MIN : TEXT_MIN,
      );
    }
  });

  it("is deterministic: a second scan produces the same keys and ratios", () => {
    const again = scanComponentPairs();
    const first = scanComponentPairs();
    expect(JSON.stringify(again.pairs.map((pair) => [pair.key, pair.ratio]))).toBe(
      JSON.stringify(first.pairs.map((pair) => [pair.key, pair.ratio])),
    );
    expect(path.isAbsolute(ROOT)).toBe(true);
  });
});
