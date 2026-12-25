import type { FontFaceRef } from "./fontRegistry.js";

/** A bundled face: the family/weight/style it provides plus its file inside `packages/templates/fonts/`. */
export interface BundledFontFace extends FontFaceRef {
  readonly file: string;
}

/**
 * The eight families that ship with Open Publisher v1 (all SIL Open Font License). The first four
 * are the report/document set; the last four are the marketing pack: geometric display, condensed,
 * editorial and script.
 */
export const BUNDLED_FAMILIES = [
  "Inter",
  "Merriweather",
  "Lora",
  "JetBrains Mono",
  "Montserrat",
  "Oswald",
  "Playfair Display",
  "Caveat",
] as const;

export type BundledFamily = (typeof BUNDLED_FAMILIES)[number];

const FILE_STEMS: Record<BundledFamily, string> = {
  Inter: "Inter",
  Merriweather: "Merriweather",
  Lora: "Lora",
  "JetBrains Mono": "JetBrainsMono",
  Montserrat: "Montserrat",
  Oswald: "Oswald",
  "Playfair Display": "PlayfairDisplay",
  Caveat: "Caveat",
};

interface FaceVariant {
  readonly suffix: string;
  readonly weight: 400 | 700;
  readonly style: "normal" | "italic";
}

const FOUR_FACES: readonly FaceVariant[] = [
  { suffix: "Regular", weight: 400, style: "normal" },
  { suffix: "Italic", weight: 400, style: "italic" },
  { suffix: "Bold", weight: 700, style: "normal" },
  { suffix: "BoldItalic", weight: 700, style: "italic" },
];

/** Regular + Bold only, for families whose upstream ships no italic instance (Oswald, Caveat). */
const TWO_FACES: readonly FaceVariant[] = [
  { suffix: "Regular", weight: 400, style: "normal" },
  { suffix: "Bold", weight: 700, style: "normal" },
];

const FAMILY_FACES: Record<BundledFamily, readonly FaceVariant[]> = {
  Inter: FOUR_FACES,
  Merriweather: FOUR_FACES,
  Lora: FOUR_FACES,
  "JetBrains Mono": FOUR_FACES,
  Montserrat: FOUR_FACES,
  Oswald: TWO_FACES,
  "Playfair Display": FOUR_FACES,
  Caveat: TWO_FACES,
};

/**
 * Every bundled face. Fetched by `pnpm fonts:fetch` from pinned upstream revisions and verified by
 * `pnpm fonts:verify`; the binaries are what the canvas and the PDF exporter both measure with.
 */
export const BUNDLED_FONTS: readonly BundledFontFace[] = BUNDLED_FAMILIES.flatMap((family) =>
  FAMILY_FACES[family].map((variant) => ({
    family,
    weight: variant.weight,
    style: variant.style,
    file: `${FILE_STEMS[family]}-${variant.suffix}.ttf`,
  })),
);

/** Directory (relative to the templates package root) that holds the bundled font binaries. */
export const BUNDLED_FONTS_DIR = "fonts";

/** One row of {@link FONT_FALLBACK_TABLE}: a name pattern and the bundled family it maps to. */
export interface FontFallbackRule {
  /** Tested against the family name lowercased with everything but `[a-z0-9]` removed. */
  readonly match: RegExp;
  readonly family: BundledFamily;
}

/**
 * Deterministic mapping from a requested family name to a bundled family. Rows are evaluated in
 * order, so the first match wins; the final row is the catch-all.
 *
 * The order matters: `sans-serif` contains `serif`, and would otherwise be classified as a serif
 * face. `sans` is therefore tested before the serif patterns, and maps to Inter like every other
 * non-serif, non-mono family.
 */
export const FONT_FALLBACK_TABLE: readonly FontFallbackRule[] = [
  { match: /monospace|courier|consolas|mono|menlo/, family: "JetBrains Mono" },
  { match: /caveat|script|handwritten|handwriting|brush/, family: "Caveat" },
  { match: /oswald|condensed|narrow|compact/, family: "Oswald" },
  { match: /montserrat|geometric/, family: "Montserrat" },
  { match: /playfair|editorial|display/, family: "Playfair Display" },
  { match: /sans/, family: "Inter" },
  {
    match: /serif|times|georgia|garamond|cambria|palatino|book/,
    family: "Merriweather",
  },
  { match: /.*/, family: "Inter" },
];

/**
 * Classifies a requested family name against {@link FONT_FALLBACK_TABLE}. Pure and independent of
 * registry state, so two registries classify the same name identically.
 */
export function classifyFontFamily(family: string): BundledFamily {
  const normalized = family.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const rule of FONT_FALLBACK_TABLE) {
    if (rule.match.test(normalized)) return rule.family;
  }
  return "Inter";
}
