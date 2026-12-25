/**
 * The four Inspector shadow presets (issue #223), unit-tested at their one definition.
 */
import { describe, expect, it } from "vitest";

import { ShadowSchema } from "@opub/core";

import { SHADOW_PRESETS, presetOfShadow, shadowForPreset } from "../apps/web/src/lib/shadows.js";

describe("shadow presets", () => {
  it("defines exactly None / Subtle / Medium / Strong, once, in order", () => {
    expect(SHADOW_PRESETS.map((preset) => preset.id)).toEqual([
      "none",
      "subtle",
      "medium",
      "strong",
    ]);
    expect(SHADOW_PRESETS.map((preset) => preset.label)).toEqual([
      "None",
      "Subtle",
      "Medium",
      "Strong",
    ]);
  });

  it("maps None to null and every other preset to a valid Shadow", () => {
    expect(shadowForPreset("none")).toBeNull();
    for (const preset of SHADOW_PRESETS) {
      if (preset.shadow === null) continue;
      expect(ShadowSchema.safeParse(preset.shadow).success).toBe(true);
      expect(shadowForPreset(preset.id)).toEqual(preset.shadow);
    }
  });

  it("increases blur and offset from subtle to strong", () => {
    const subtle = shadowForPreset("subtle");
    const medium = shadowForPreset("medium");
    const strong = shadowForPreset("strong");
    expect(subtle).not.toBeNull();
    expect(medium).not.toBeNull();
    expect(strong).not.toBeNull();
    if (subtle === null || medium === null || strong === null) return;
    expect(subtle.blurPt).toBeLessThan(medium.blurPt);
    expect(medium.blurPt).toBeLessThan(strong.blurPt);
    expect(subtle.offsetYPt).toBeLessThan(medium.offsetYPt);
    expect(medium.offsetYPt).toBeLessThan(strong.offsetYPt);
  });

  it("recognises its own presets and leaves a custom shadow unlabelled", () => {
    for (const preset of SHADOW_PRESETS) {
      expect(presetOfShadow(preset.shadow)).toBe(preset.id);
    }
    expect(
      presetOfShadow({ offsetXPt: 3, offsetYPt: 3, blurPt: 5, color: "#12345678" }),
    ).toBeNull();
    expect(presetOfShadow(undefined)).toBe("none");
    expect(presetOfShadow(null)).toBe("none");
  });
});
