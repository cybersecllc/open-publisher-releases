/**
 * Page Setup conversions and validation (issue #193).
 *
 * These are the assertions Chromium should not have to make: points are canonical, the dialog's
 * inch/millimetre fields round-trip without drift, presets are recognised in either orientation,
 * and every refusal the schema produces is explained in plain language instead of leaking a Zod
 * message.
 */
import { PAGE_PRESETS, type PageSetup } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  EMAIL_PRESET_PX,
  MAX_PAGE_COLUMNS,
  PAGE_SIZE_PRESETS,
  PX_PER_INCH,
  SOCIAL_PRESET_PX,
  formatLength,
  matchPreset,
  orientationOf,
  orientedSize,
  parseLengthInput,
  ptFromPx,
  sizeFromPreset,
  validatePageSetup,
} from "../../apps/web/src/state/pageSetup.js";

function pageSetup(overrides: Partial<PageSetup> = {}): PageSetup {
  return {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
    ...overrides,
  };
}

describe("length conversion at the UI boundary", () => {
  it("converts inches, millimetres, centimetres and points to points", () => {
    expect(parseLengthInput("8.5", "in")).toBe(612);
    expect(parseLengthInput("1", "in")).toBe(72);
    expect(parseLengthInput("25.4", "mm")).toBeCloseTo(72, 10);
    expect(parseLengthInput("210", "mm")).toBeCloseTo(PAGE_PRESETS.a4.widthPt, 10);
    expect(parseLengthInput("2.54", "cm")).toBeCloseTo(72, 10);
    expect(parseLengthInput("21", "cm")).toBeCloseTo(PAGE_PRESETS.a4.widthPt, 10);
    expect(parseLengthInput("72", "pt")).toBe(72);
    expect(parseLengthInput("595.2755905511812", "pt")).toBe(PAGE_PRESETS.a4.widthPt);
  });

  it("formats points back without trailing noise", () => {
    expect(formatLength(612, "in")).toBe("8.5");
    expect(formatLength(595.2755905511812, "mm")).toBe("210");
    expect(formatLength(36, "in")).toBe("0.5");
    expect(formatLength(595.2755905511812, "cm")).toBe("21");
    expect(formatLength(595.2755905511812, "pt")).toBe("595.276");
  });

  it("round-trips a typed value through points", () => {
    const points = parseLengthInput("1.25", "in");
    expect(points).not.toBeNull();
    expect(formatLength(points as number, "in")).toBe("1.25");
  });

  it("rejects empty, non-numeric and negative fields instead of producing NaN", () => {
    expect(parseLengthInput("", "in")).toBeNull();
    expect(parseLengthInput("   ", "mm")).toBeNull();
    expect(parseLengthInput("wide", "in")).toBeNull();
    expect(parseLengthInput("-1", "in")).toBeNull();
    expect(parseLengthInput("Infinity", "mm")).toBeNull();
  });
});

describe("presets and orientation", () => {
  it("offers exactly the SPEC §3.1 presets plus the four social canvases and the email header", () => {
    expect(PAGE_SIZE_PRESETS.map((preset) => preset.id)).toEqual([
      "us-letter",
      "us-legal",
      "tabloid",
      "a4",
      "a5",
      "a3",
      "business-card",
      "postcard",
      "social-square",
      "social-story",
      "social-landscape",
      "social-link-card",
      "email-header",
    ]);
  });

  it("takes the print presets from core, including cards and A3", () => {
    expect(sizeFromPreset("a3", "portrait")).toEqual(PAGE_PRESETS.a3);
    expect(sizeFromPreset("business-card", "landscape")).toEqual(PAGE_PRESETS["business-card"]);
    expect(sizeFromPreset("postcard", "landscape")).toEqual(PAGE_PRESETS.postcard);
    expect(sizeFromPreset("business-card", "landscape")).toEqual({ widthPt: 252, heightPt: 144 });
    expect(sizeFromPreset("postcard", "landscape")).toEqual({ widthPt: 432, heightPt: 288 });
    // 3.5 × 2 in and 6 × 4 in, in points.
    expect(PAGE_PRESETS["business-card"].widthPt).toBe(3.5 * 72);
    expect(PAGE_PRESETS.postcard.widthPt).toBe(6 * 72);
  });

  it("derives every social size from its pixel canvas at 96 px/in, 1 px = 0.75 pt", () => {
    // 72 pt/in ÷ 96 px/in = 0.75 pt/px exactly, so no preset rounds.
    expect(ptFromPx(1080)).toBe(810);
    expect(ptFromPx(1920)).toBe(1440);
    expect(ptFromPx(1200)).toBe(900);
    expect(ptFromPx(628)).toBe(471);

    for (const [id, px] of Object.entries(SOCIAL_PRESET_PX)) {
      const preset = PAGE_SIZE_PRESETS.find((entry) => entry.id === id)!;
      expect(preset.widthPt, id).toBe(ptFromPx(px.widthPx));
      expect(preset.heightPt, id).toBe(ptFromPx(px.heightPx));
      // The canvas is recoverable: exporting at 96 dpi yields the platform's pixels.
      expect(preset.widthPt * (PX_PER_INCH / 72), id).toBe(px.widthPx);
      expect(preset.heightPt * (PX_PER_INCH / 72), id).toBe(px.heightPx);
    }
  });

  it("derives the email header from its 600 × 200 px canvas at 1 px = 0.75 pt", () => {
    const preset = PAGE_SIZE_PRESETS.find((entry) => entry.id === "email-header")!;
    // 600 px × 72 / 96 = 450 pt; 200 px × 72 / 96 = 150 pt.
    expect(preset.widthPt).toBe(450);
    expect(preset.heightPt).toBe(150);
    expect(preset.widthPt).toBe(ptFromPx(EMAIL_PRESET_PX["email-header"].widthPx));
    expect(preset.heightPt).toBe(ptFromPx(EMAIL_PRESET_PX["email-header"].heightPx));
    // The canvas is recoverable: exporting at 96 dpi yields the mail client's pixels.
    expect(preset.widthPt * (PX_PER_INCH / 72)).toBe(600);
    expect(preset.heightPt * (PX_PER_INCH / 72)).toBe(200);
    expect(matchPreset({ widthPt: 450, heightPt: 150 })).toBe("email-header");
  });

  it("builds social preset sizes in either orientation", () => {
    expect(sizeFromPreset("social-square", "portrait")).toEqual({ widthPt: 810, heightPt: 810 });
    expect(sizeFromPreset("social-square", "landscape")).toEqual({ widthPt: 810, heightPt: 810 });
    expect(sizeFromPreset("social-story", "portrait")).toEqual({ widthPt: 810, heightPt: 1440 });
    expect(sizeFromPreset("social-landscape", "landscape")).toEqual({
      widthPt: 1440,
      heightPt: 810,
    });
    expect(sizeFromPreset("social-link-card", "landscape")).toEqual({
      widthPt: 900,
      heightPt: 471,
    });
  });

  it("reads a social preset back in the stored reading order", () => {
    expect(matchPreset({ widthPt: 810, heightPt: 810 })).toBe("social-square");
    expect(matchPreset({ widthPt: 810, heightPt: 1440 })).toBe("social-story");
    expect(matchPreset({ widthPt: 1440, heightPt: 810 })).toBe("social-landscape");
    expect(matchPreset({ widthPt: 900, heightPt: 471 })).toBe("social-link-card");
    // A transposed story is still recognised, by the swapped pass.
    expect(matchPreset({ widthPt: 1440, heightPt: 810 })).not.toBe("social-story");
  });

  it("builds preset sizes in either orientation", () => {
    expect(sizeFromPreset("a4", "portrait")).toEqual({
      widthPt: PAGE_PRESETS.a4.widthPt,
      heightPt: PAGE_PRESETS.a4.heightPt,
    });
    expect(sizeFromPreset("a4", "landscape")).toEqual({
      widthPt: PAGE_PRESETS.a4.heightPt,
      heightPt: PAGE_PRESETS.a4.widthPt,
    });
    expect(sizeFromPreset("us-legal", "portrait")).toEqual({ widthPt: 612, heightPt: 1008 });
  });

  it("swaps only when the reading order actually changes", () => {
    expect(orientedSize(612, 792, "landscape")).toEqual({ widthPt: 792, heightPt: 612 });
    expect(orientedSize(792, 612, "landscape")).toEqual({ widthPt: 792, heightPt: 612 });
    expect(orientedSize(612, 792, "portrait")).toEqual({ widthPt: 612, heightPt: 792 });
    // A square page is already both readings; nothing moves.
    expect(orientedSize(500, 500, "landscape")).toEqual({ widthPt: 500, heightPt: 500 });
  });

  it("reads orientation from the stored width/height", () => {
    expect(orientationOf({ widthPt: 612, heightPt: 792 })).toBe("portrait");
    expect(orientationOf({ widthPt: 792, heightPt: 612 })).toBe("landscape");
    expect(orientationOf({ widthPt: 500, heightPt: 500 })).toBe("portrait");
  });

  it("recognises a preset in either orientation and falls back to custom", () => {
    expect(matchPreset({ widthPt: 612, heightPt: 792 })).toBe("us-letter");
    expect(matchPreset({ widthPt: 792, heightPt: 612 })).toBe("us-letter");
    expect(
      matchPreset({ widthPt: PAGE_PRESETS.a4.widthPt, heightPt: PAGE_PRESETS.a4.heightPt }),
    ).toBe("a4");
    expect(
      matchPreset({ widthPt: PAGE_PRESETS.a4.heightPt, heightPt: PAGE_PRESETS.a4.widthPt }),
    ).toBe("a4");
    expect(matchPreset({ widthPt: 600, heightPt: 800 })).toBe("custom");
  });
});

describe("validatePageSetup", () => {
  it("accepts a legal setup and returns the schema's parsed value", () => {
    const result = validatePageSetup(pageSetup({ widthPt: 595.2755905511812 }));
    expect(result.ok).toBe(true);
  });

  it("refuses margins that consume the page height and says so in the shown unit", () => {
    const result = validatePageSetup(
      pageSetup({ margins: { top: 500, bottom: 400, inside: 54, outside: 54 } }),
      "in",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("top and bottom margins");
    expect(result.message).toContain("12.5 in");
    expect(result.message).toContain("11 in tall page");
  });

  it("refuses horizontal margins that leave no printable width", () => {
    const result = validatePageSetup(
      pageSetup({ margins: { top: 54, bottom: 54, inside: 400, outside: 300 } }),
      "mm",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("inside and outside margins");
    expect(result.message).toContain("246.944 mm");
  });

  it("refuses negative margins in plain language", () => {
    const result = validatePageSetup(
      pageSetup({ margins: { top: -1, bottom: 54, inside: 54, outside: 54 } }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("Margins cannot be negative");
  });

  it("refuses page dimensions outside the schema's bounds and names the range", () => {
    const tooSmall = validatePageSetup(pageSetup({ widthPt: 0 }));
    expect(tooSmall.ok).toBe(false);
    if (!tooSmall.ok) {
      expect(tooSmall.message).toContain("Page width must be between");
      expect(tooSmall.message).toContain("200 in");
    }

    const tooWide = validatePageSetup(pageSetup({ heightPt: 20_000 }), "mm");
    expect(tooWide.ok).toBe(false);
    if (!tooWide.ok) expect(tooWide.message).toContain("Page height must be between");
  });

  it("accepts bleed and column guides and returns the parsed setup", () => {
    const result = validatePageSetup(
      pageSetup({ bleedPt: 9, columns: { count: 3, gutterPt: 18 } }),
      "in",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.setup.bleedPt).toBe(9);
    expect(result.setup.columns).toEqual({ count: 3, gutterPt: 18 });
  });

  it("refuses a column count outside 1–50 and a negative gutter in plain language", () => {
    const tooMany = validatePageSetup(
      pageSetup({ columns: { count: MAX_PAGE_COLUMNS + 1, gutterPt: 12 } }),
    );
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.message).toContain("Column count must be a whole number");

    const fractional = validatePageSetup(pageSetup({ columns: { count: 2.5, gutterPt: 12 } }));
    expect(fractional.ok).toBe(false);
    if (!fractional.ok) expect(fractional.message).toContain("Column count must be a whole number");

    const negativeGutter = validatePageSetup(pageSetup({ columns: { count: 2, gutterPt: -1 } }));
    expect(negativeGutter.ok).toBe(false);
    if (!negativeGutter.ok) expect(negativeGutter.message).toContain("Column count must be");
  });
});
