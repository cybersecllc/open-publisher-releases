import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BUNDLED_FONTS,
  loadFontRegistry,
  type FontRegistry,
  type FontBinaryLoader,
  type FontFaceRef,
} from "@opub/templates";

import { measureFace, measureRun, shapeText, verticalMetrics } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fontsDir = path.resolve(here, "..", "..", "templates", "fonts");

const readFont: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file)));

/** Same fixed corpus the golden advance-width test uses. */
const CORPUS = [
  "",
  "i",
  "W",
  "mm",
  "The quick brown fox jumps over the lazy dog",
  "Open Publisher v1 — 1 in = 72 pt",
  "{{FirstName}} {{Address}}",
];

describe("font measurement adapter", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadFontRegistry(BUNDLED_FONTS, readFont);
  });

  // 28 faces x the whole corpus x 4 sizes, each string measured twice. It is a correctness
  // assertion, not a performance guard (that budget lives in performance.test.ts and is untouched),
  // and it genuinely takes ~7 s on a loaded runner — the 5 s default turned a correct pass into a
  // TestTimeoutError. The explicit ceiling is the fix, not a raised numeric budget.
  it("matches FontRegistry.measure exactly for the whole corpus", { timeout: 60_000 }, () => {
    for (const face of BUNDLED_FONTS) {
      const font = registry.getFont(face);
      for (const text of CORPUS) {
        for (const size of [8, 12, 12.5, 72]) {
          const expected = registry.measure(face, text, size);
          const actual = measureRun(font, text, size);
          expect(actual.advanceFontUnits).toBe(expected.advanceWidth);
          expect(actual.advancePt).toBe(expected.advanceWidthPt);
          expect(actual.glyphCount).toBe(expected.glyphCount);
        }
      }
    }
  });

  it("reports per-glyph advances that sum to the run total", () => {
    const font = registry.getFont({ family: "Inter", weight: 400, style: "normal" });
    for (const text of CORPUS) {
      const measured = measureRun(font, text, 12);
      expect(measured.glyphAdvances).toHaveLength(measured.glyphCount);
      expect(measured.glyphAdvancesPt).toHaveLength(measured.glyphCount);
      const sum = measured.glyphAdvances.reduce((total, units) => total + units, 0);
      // Kerning is carried inside each glyph's xAdvance, so the sums must agree.
      expect(sum).toBeCloseTo(measured.advanceFontUnits, 6);
    }
  });

  it("uses the documented sign convention and scales linearly with size", () => {
    for (const face of BUNDLED_FONTS) {
      const font = registry.getFont(face);
      const at12 = verticalMetrics(font, 12);
      expect(at12.ascentPt).toBeGreaterThan(0);
      expect(at12.descentPt).toBeLessThan(0);
      expect(at12.lineGapPt).toBeGreaterThanOrEqual(0);
      expect(["hhea", "os2-typo"]).toContain(at12.source);

      const at24 = verticalMetrics(font, 24);
      expect(at24.ascentPt).toBeCloseTo(at12.ascentPt * 2, 6);
      expect(at24.descentPt).toBeCloseTo(at12.descentPt * 2, 6);
      expect(at24.lineGapPt).toBeCloseTo(at12.lineGapPt * 2, 6);
    }
  });

  it("resolves a missing face deterministically and reports what it used", async () => {
    // Same family, but no bold-italic face registered.
    const partial = await loadFontRegistry(
      BUNDLED_FONTS.filter(
        (face) => !(face.family === "Inter" && face.weight === 700 && face.style === "italic"),
      ),
      readFont,
    );
    const requested: FontFaceRef = { family: "Inter", weight: 700, style: "italic" };

    const first = measureFace(partial, requested, "Fallback", 12);
    const second = measureFace(partial, requested, "Fallback", 12);

    expect(first.exact).toBe(false);
    expect(first.resolvedFace).toMatchObject({ family: "Inter", weight: 400, style: "italic" });
    // The reported face is the one that produced the numbers.
    expect(first.advancePt).toBe(
      measureRun(partial.getFont(first.resolvedFace), "Fallback", 12).advancePt,
    );
    expect(second).toEqual(first);

    const exact = measureFace(registry, requested, "Fallback", 12);
    expect(exact.exact).toBe(true);
    expect(exact.resolvedFace).toMatchObject(requested);
  });

  it("is independent of call order", () => {
    const forward = new Map<string, number>();
    for (const face of BUNDLED_FONTS) {
      for (const text of CORPUS) {
        forward.set(
          `${face.family}|${face.weight}|${face.style}|${text}`,
          measureFace(registry, face, text, 12).advancePt,
        );
      }
    }
    for (const face of [...BUNDLED_FONTS].reverse()) {
      for (const text of [...CORPUS].reverse()) {
        const measured = measureFace(registry, face, text, 12);
        expect(measured.advancePt).toBe(
          forward.get(`${face.family}|${face.weight}|${face.style}|${text}`),
        );
      }
    }
  });

  it("measures the empty string as zero with no glyphs", () => {
    for (const face of BUNDLED_FONTS) {
      const measured = measureRun(registry.getFont(face), "", 12);
      expect(measured.advanceFontUnits).toBe(0);
      expect(measured.advancePt).toBe(0);
      expect(measured.glyphCount).toBe(0);
      expect(measured.glyphAdvances).toEqual([]);
      expect(measured.glyphAdvancesPt).toEqual([]);
    }
  });

  it("passes optional features through without mutating the caller's object", () => {
    const font = registry.getFont({ family: "Inter", weight: 400, style: "normal" });
    const features = Object.freeze({ liga: false, kern: false });
    const measured = measureRun(font, "office", 12, features);
    expect(measured.glyphCount).toBeGreaterThan(0);
    expect(features).toEqual({ liga: false, kern: false });
  });

  /**
   * Edge cases the advance table and the shaper can disagree on. The breaker measures per code
   * point ({@link shapeText}) and must agree with the single measurement authority
   * ({@link measureRun}, shaping off) or a line reserves a different width than its runs draw.
   */
  it("measures zero-width, combining and surrogate sequences like the shaper", () => {
    const font = registry.getFont({ family: "Inter", weight: 400, style: "normal" });
    const cases = [
      "a\u200Bb", // ZERO WIDTH SPACE between letters
      "e\u0301", // combining acute accent
      "\u{1F600}", // astral code point (surrogate pair in UTF-16)
      "\u2764\uFE0F", // variation selector (default-ignorable)
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", // ZWJ (default-ignorable) family sequence
      "ab\u200Dcd", // ZWJ between letters
    ];

    for (const text of cases) {
      const cells = shapeText(font, text, 12);
      const cellTotal = cells.reduce((total, cell) => total + cell.widthPt, 0);
      const measured = measureRun(font, text, 12, { kern: false, liga: false });
      expect(cellTotal, text).toBeCloseTo(measured.advancePt, 5);
    }
  });

  it("counts a combining mark as a zero-advance glyph and a surrogate pair as one glyph", () => {
    const font = registry.getFont({ family: "Inter", weight: 400, style: "normal" });

    const combining = measureRun(font, "e\u0301", 12);
    // The mark is shaped into the base glyph's cluster; its own advance is zero.
    const mark = font.glyphForCodePoint(0x0301);
    expect(mark.advanceWidth).toBe(0);

    const emoji = measureRun(font, "\u{1F600}", 12);
    expect(emoji.glyphCount).toBe(1);
    expect(emoji.glyphAdvances).toHaveLength(1);

    // Per-glyph advances always sum to the shaped total, whatever the cluster shape.
    for (const text of ["e\u0301", "\u{1F600}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"]) {
      const measured = measureRun(font, text, 12);
      const sum = measured.glyphAdvances.reduce((total, units) => total + units, 0);
      expect(sum, text).toBeCloseTo(measured.advanceFontUnits, 6);
      expect(combining.advancePt).toBeGreaterThan(0);
    }
  });
});
