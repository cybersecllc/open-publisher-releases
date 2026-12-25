/**
 * Shadow presets (issue #223).
 *
 * One pure table maps the Inspector's four choices to the document's `Shadow` value. The Inspector,
 * the tests and any future surface read this module rather than each carrying their own numbers;
 * `none` is `null`, which is exactly what the schema means by "no shadow".
 */
import type { Shadow } from "@opub/core";

export type ShadowPresetId = "none" | "subtle" | "medium" | "strong";

export interface ShadowPreset {
  readonly id: ShadowPresetId;
  readonly label: string;
  /** `null` for `none`; otherwise a complete `Shadow` in points. */
  readonly shadow: Shadow | null;
}

/** Ordered for the `<select>`: no shadow first, then increasingly stronger. */
export const SHADOW_PRESETS: readonly ShadowPreset[] = [
  { id: "none", label: "None", shadow: null },
  {
    id: "subtle",
    label: "Subtle",
    shadow: { offsetXPt: 1, offsetYPt: 2, blurPt: 3, color: "#00000033" },
  },
  {
    id: "medium",
    label: "Medium",
    shadow: { offsetXPt: 2, offsetYPt: 4, blurPt: 8, color: "#00000040" },
  },
  {
    id: "strong",
    label: "Strong",
    shadow: { offsetXPt: 4, offsetYPt: 8, blurPt: 16, color: "#00000059" },
  },
];

/** The `Shadow` (or `null`) a preset applies to the document. */
export function shadowForPreset(id: ShadowPresetId): Shadow | null {
  const preset = SHADOW_PRESETS.find((candidate) => candidate.id === id);
  return preset === undefined ? null : preset.shadow;
}

/** True when two shadows are the same preset value, field for field. */
function sameShadow(a: Shadow | null, b: Shadow | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.offsetXPt === b.offsetXPt &&
    a.offsetYPt === b.offsetYPt &&
    a.blurPt === b.blurPt &&
    a.color.toLowerCase() === b.color.toLowerCase()
  );
}

/**
 * Which preset the object's current shadow matches, or `null` when it is a custom shadow (an
 * imported document may carry values no preset produced). The Inspector then shows no selection
 * rather than silently relabelling the document's numbers.
 */
export function presetOfShadow(shadow: Shadow | null | undefined): ShadowPresetId | null {
  const current = shadow ?? null;
  if (current === null) return "none";
  const preset = SHADOW_PRESETS.find(
    (candidate) => candidate.shadow !== null && sameShadow(candidate.shadow, current),
  );
  return preset === undefined ? null : preset.id;
}
