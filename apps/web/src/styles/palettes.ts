/**
 * Curated print palettes and the Color Theme swap the Styles panel offers (issue #208).
 *
 * A palette is a name plus five ordered colour roles — `primary`, `accent`, `ink`, `muted`,
 * `surface` — and nothing else. The model's palette type and the matching rule live in
 * `@opub/core` (`palette.ts`); this module only holds the curated table, the palette derived from
 * the local Brand Kit, and the two pure derivations the dialog needs: which palette the open
 * document currently reads as, and what a swap to another palette would change.
 *
 * Pure white is deliberately **not** a role colour in any palette: page paper is structural, and a
 * theme swap must never repaint a page background. Where a document carries a colour the source
 * palette does not name, that colour is reported as untouched and left as-is.
 */
import {
  PALETTE_SLOTS,
  documentPaletteColors,
  paletteSwapSummary,
  type Document,
  type PaletteColors,
  type PaletteSlot,
  type PaletteSwapSummary,
  type SwapPalette,
} from "@opub/core";

/** One curated palette: a stable id, a display name, and its five role colours. */
export interface Palette {
  readonly id: string;
  readonly name: string;
  readonly colors: PaletteColors;
}

/** Human labels for the roles, in the order the dialog shows their swatches. */
export const PALETTE_SLOT_LABELS: Readonly<Record<PaletteSlot, string>> = {
  primary: "Primary",
  accent: "Accent",
  ink: "Ink",
  muted: "Muted",
  surface: "Surface",
};

/**
 * The built-in palettes. `riverside-slate` and `midnight-navy` are the colour systems the bundled
 * Tri-Fold Brochure and Event Flyer templates already use, so a document built from either detects
 * its own palette (and recolouring it is the issue's acceptance case). The rest are curated
 * print-safe alternatives: dark inks on warm paper, one saturated accent each.
 */
export const BUILT_IN_PALETTES: readonly Palette[] = [
  {
    id: "riverside-slate",
    name: "Riverside Slate",
    colors: {
      primary: "#20313F",
      accent: "#C2703D",
      ink: "#2D2D2D",
      muted: "#7C8A95",
      surface: "#F7F5F0",
    },
  },
  {
    id: "midnight-navy",
    name: "Midnight Navy",
    colors: {
      primary: "#12263A",
      accent: "#E0A458",
      ink: "#232323",
      muted: "#5A6B78",
      surface: "#F4F1EA",
    },
  },
  {
    id: "sage-press",
    name: "Sage Press",
    colors: {
      primary: "#2F4F3E",
      accent: "#B5651D",
      ink: "#1F2A24",
      muted: "#8A9A8F",
      surface: "#F5F1E8",
    },
  },
  {
    id: "brick-works",
    name: "Brick Works",
    colors: {
      primary: "#7A2E2A",
      accent: "#D9A441",
      ink: "#2B1E1C",
      muted: "#A08C86",
      surface: "#F6EEE6",
    },
  },
  {
    id: "coastal-blue",
    name: "Coastal Blue",
    colors: {
      primary: "#1D4E6F",
      accent: "#E07A5F",
      ink: "#14212B",
      muted: "#7FA3B5",
      surface: "#F2F6F8",
    },
  },
  {
    id: "plum-studio",
    name: "Plum Studio",
    colors: {
      primary: "#4A2C4D",
      accent: "#C98B5B",
      ink: "#241B26",
      muted: "#9B8AA0",
      surface: "#F5F0F3",
    },
  },
  {
    id: "forest-ink",
    name: "Forest Ink",
    colors: {
      primary: "#254B36",
      accent: "#E2A63F",
      ink: "#17251C",
      muted: "#6E8B77",
      surface: "#F3F4EE",
    },
  },
  {
    id: "mono-charcoal",
    name: "Mono Charcoal",
    colors: {
      primary: "#2E2E2E",
      accent: "#8A8A8A",
      ink: "#121212",
      muted: "#B0B0B0",
      surface: "#F2F2F2",
    },
  },
];

/** The id of the palette derived from the local Brand Kit (never one of the built-ins). */
export const BRAND_PALETTE_ID = "brand-kit";

/**
 * The Brand Kit as a palette, or `null` when the kit cannot supply all five roles.
 *
 * The kit stores a user-ordered swatch list (`state/brandKit.ts`), so the first five colours are
 * assigned to the roles in that order — the same order the panel shows them in, which makes the
 * mapping predictable instead of guessed. A kit with fewer than five colours defines no surface /
 * muted role, and a partial palette cannot honour "the same role in the target", so it is not
 * offered rather than silently inventing colours.
 */
export function brandPalette(colors: readonly string[]): Palette | null {
  if (colors.length < PALETTE_SLOTS.length) return null;
  const [primary, accent, ink, muted, surface] = colors;
  if (
    primary === undefined ||
    accent === undefined ||
    ink === undefined ||
    muted === undefined ||
    surface === undefined
  ) {
    return null;
  }
  return {
    id: BRAND_PALETTE_ID,
    name: "Brand Kit",
    colors: { primary, accent, ink, muted, surface },
  };
}

/** Every palette the dialog offers: the built-ins, then the Brand Kit when it can supply one. */
export function paletteCandidates(brandColors: readonly string[]): readonly Palette[] {
  const brand = brandPalette(brandColors);
  return brand === null ? BUILT_IN_PALETTES : [...BUILT_IN_PALETTES, brand];
}

/** True when the palette's roles are all distinct — a check the built-in table must pass. */
export function paletteHasDistinctRoles(palette: Palette): boolean {
  const seen = new Set(PALETTE_SLOTS.map((slot) => palette.colors[slot].toUpperCase()));
  return seen.size === PALETTE_SLOTS.length;
}

/**
 * The palette the document currently reads as: the candidate with the most role colours present
 * anywhere in the document (roles compared `#RRGGBB`, case-insensitively). Ties go to the earliest
 * candidate — built-ins before the Brand Kit — so detection is deterministic for a given document
 * and candidate list. `null` when no candidate shares a single colour with the document.
 */
export function detectPalette(
  doc: Document,
  candidates: readonly Palette[] = BUILT_IN_PALETTES,
): Palette | null {
  const present = new Set(documentPaletteColors(doc));
  let best: Palette | null = null;
  let bestScore = 0;
  for (const palette of candidates) {
    const score = PALETTE_SLOTS.filter((slot) =>
      present.has(palette.colors[slot].toUpperCase()),
    ).length;
    if (score > bestScore) {
      best = palette;
      bestScore = score;
    }
  }
  return best;
}

/** Everything the dialog previews before Apply: the pair, the counts, and what stays behind. */
export interface PaletteSwapPreview {
  readonly source: Palette;
  readonly target: Palette;
  readonly summary: PaletteSwapSummary;
  /** Distinct stored colours that belong to no source role — the swap leaves them untouched. */
  readonly untouchedColors: readonly string[];
  /** The one command Apply dispatches; a whole-document swap is a single undo step. */
  readonly command: SwapPalette;
}

/**
 * The preview of swapping `doc` to `target`, or `null` when the document reads as no known palette
 * (the dialog then offers no Apply, because every matching swap would be a guess).
 */
export function paletteSwapPreview(
  doc: Document,
  target: Palette,
  candidates: readonly Palette[] = BUILT_IN_PALETTES,
): PaletteSwapPreview | null {
  const source = detectPalette(doc, candidates);
  if (source === null) return null;
  const sourceRoles = new Set(PALETTE_SLOTS.map((slot) => source.colors[slot].toUpperCase()));
  const untouchedColors = documentPaletteColors(doc).filter((color) => !sourceRoles.has(color));
  return {
    source,
    target,
    summary: paletteSwapSummary(doc, source.colors, target.colors),
    untouchedColors,
    command: { type: "SwapPalette", source: source.colors, target: target.colors },
  };
}

/** `12 fills, 3 strokes and 2 text colours` — the preview's one-line description. */
export function summarizeSwap(summary: PaletteSwapSummary): string {
  const parts: string[] = [];
  const push = (count: number, singular: string, plural: string): void => {
    if (count > 0) parts.push(`${count} ${count === 1 ? singular : plural}`);
  };
  push(summary.fills, "fill", "fills");
  push(summary.strokes, "stroke", "strokes");
  push(summary.gradients, "gradient", "gradients");
  push(summary.text, "text colour", "text colours");
  push(summary.styles, "named style", "named styles");
  if (parts.length === 0) return "Nothing in this document uses those colours.";
  if (parts.length === 1) return parts[0]!;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
