/**
 * Page Setup dialog model (#193).
 *
 * The document is the only thing that stores page geometry, and it stores **points**. This module
 * is the UI boundary the issue asks for: it converts inches/millimetres to points on the way in and
 * points back on the way out, matches the current size against the standard presets, and asks
 * `PageSetupSchema` — not a second copy of the rules — whether a proposed setup is legal. The dialog
 * in `../components/PageSetupDialog.tsx` owns only form state; every accepted value still travels
 * through `SetPageSetup`/`SetDocumentTitle` commands on the single `useDocumentStore`.
 *
 * ## Social presets and the pixel → point mapping (#212)
 *
 * A social platform describes its canvases in pixels, not on paper. Those canvases assume the CSS
 * reference pixel: `1 in = 96 px` (CSS Images 3 §4.1), and the document's canonical ratio is
 * `1 in = 72 pt`, so `1 px = 72 / 96 = 0.75 pt` exactly. The pixel-canvas presets are therefore
 * authored in points as an exact multiplication of the published pixel size — no rounding, no
 * inches in the middle:
 *
 * | preset id         | platform pixels | points          |
 * | ----------------- | --------------- | --------------- |
 * | `social-square`   | 1080 × 1080     | 810 × 810       |
 * | `social-story`    | 1080 × 1920     | 810 × 1440      |
 * | `social-landscape`| 1920 × 1080     | 1440 × 810      |
 * | `social-link-card`| 1200 × 628      | 900 × 471       |
 *
 * The email header is the same kind of canvas — a mail client sizes the banner it frames in pixels,
 * not on paper — so it comes from the same px → pt mapping (#471):
 *
 * | preset id      | mail canvas | points  | arithmetic            |
 * | -------------- | ----------- | ------- | --------------------- |
 * | `email-header` | 600 × 200   | 450 × 150 | `600 × 72 / 96`, `200 × 72 / 96` |
 *
 * `ptFromPx` below is the only conversion, and the presets are the only place pixels appear: once
 * a size is chosen the editor stores points like every other page. Export at 96 dpi (the default
 * raster density) reproduces the platform's pixel dimensions exactly.
 */

import {
  MAX_PAGE_DIMENSION_PT,
  MIN_PAGE_DIMENSION_PT,
  PAGE_PRESETS,
  POINTS_PER_INCH,
  PageSetupSchema,
  fromPt,
  toPt,
  type PageSetup,
} from "@opub/core";

/** Units the dialog exposes. Points never leave the document; these are display only. */
export const PAGE_SETUP_UNITS = ["in", "mm", "cm", "pt"] as const;

export type PageSetupUnit = (typeof PAGE_SETUP_UNITS)[number];

/**
 * Upper bound the dialog checks before building a candidate. `PageSetupSchema` enforces the same
 * number (1–50) as the source of truth; this copy only exists so the dialog can explain the
 * refusal before the command is attempted, the way every other field is explained.
 */
export const MAX_PAGE_COLUMNS = 50;

/** Reading order of a page; the dialog swaps the stored width/height, never rotates content. */
export type Orientation = "portrait" | "landscape";

/** Presets offered by the dialog, in the order the picker lists them (issue #193, extended by #212). */
export const PAGE_SIZE_PRESET_IDS = [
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
] as const;

export type PageSizePresetId = (typeof PAGE_SIZE_PRESET_IDS)[number];

export type PageSizeChoice = PageSizePresetId | "custom";

/** CSS reference pixels per inch; the density a platform's canvas is published at. */
export const PX_PER_INCH = 96;

/** Platform canvas sizes, in pixels, for the social presets. */
export const SOCIAL_PRESET_PX = {
  "social-square": { widthPx: 1080, heightPx: 1080 },
  "social-story": { widthPx: 1080, heightPx: 1920 },
  "social-landscape": { widthPx: 1920, heightPx: 1080 },
  "social-link-card": { widthPx: 1200, heightPx: 628 },
} as const;

export type SocialPresetId = keyof typeof SOCIAL_PRESET_PX;

/**
 * Mail-client banner sizes, in pixels (#471). An email header is the same kind of canvas as a social
 * post — the client frames it in CSS pixels — so it uses the same `ptFromPx` mapping and lives in
 * its own map only because "social" would be the wrong word for it.
 *
 * 600 × 200 px → 600 × 72 / 96 = 450 pt wide, 200 × 72 / 96 = 150 pt tall, both exact.
 */
export const EMAIL_PRESET_PX = {
  "email-header": { widthPx: 600, heightPx: 200 },
} as const;

export type EmailPresetId = keyof typeof EMAIL_PRESET_PX;

/**
 * Converts CSS pixels to points: `px × 72 / 96 = px × 0.75`, exact for every preset below
 * (1080 → 810, 1920 → 1440, 1200 → 900, 628 → 471).
 */
export function ptFromPx(px: number): number {
  return (px * POINTS_PER_INCH) / PX_PER_INCH;
}

function socialSize(id: SocialPresetId): { widthPt: number; heightPt: number } {
  const { widthPx, heightPx } = SOCIAL_PRESET_PX[id];
  return { widthPt: ptFromPx(widthPx), heightPt: ptFromPx(heightPx) };
}

function emailSize(id: EmailPresetId): { widthPt: number; heightPt: number } {
  const { widthPx, heightPx } = EMAIL_PRESET_PX[id];
  return { widthPt: ptFromPx(widthPx), heightPt: ptFromPx(heightPx) };
}

export interface PageSizePreset {
  readonly id: PageSizePresetId;
  readonly label: string;
  /** Portrait dimensions in points: `PAGE_PRESETS` for paper, the px → pt mapping for social. */
  readonly widthPt: number;
  readonly heightPt: number;
}

const PRESET_LABELS: Record<PageSizePresetId, string> = {
  "us-letter": "Letter (8.5 × 11 in)",
  "us-legal": "Legal (8.5 × 14 in)",
  tabloid: "Tabloid (11 × 17 in)",
  a4: "A4 (210 × 297 mm)",
  a5: "A5 (148 × 210 mm)",
  a3: "A3 (297 × 420 mm)",
  "business-card": "Business card (3.5 × 2 in)",
  postcard: "Postcard (6 × 4 in)",
  "social-square": "Square post (1080 × 1080 px)",
  "social-story": "Portrait story (1080 × 1920 px)",
  "social-landscape": "Landscape post (1920 × 1080 px)",
  "social-link-card": "Link card (1200 × 628 px)",
  "email-header": "Email header (600 × 200 px)",
};

/** Dimensions of every preset, in points. Paper comes from core; social is derived once here. */
export const PAGE_SIZE_PRESET_SIZES: Readonly<
  Record<PageSizePresetId, { widthPt: number; heightPt: number }>
> = {
  "us-letter": PAGE_PRESETS["us-letter"],
  "us-legal": PAGE_PRESETS["us-legal"],
  tabloid: PAGE_PRESETS.tabloid,
  a4: PAGE_PRESETS.a4,
  a5: PAGE_PRESETS.a5,
  a3: PAGE_PRESETS.a3,
  "business-card": PAGE_PRESETS["business-card"],
  postcard: PAGE_PRESETS.postcard,
  "social-square": socialSize("social-square"),
  "social-story": socialSize("social-story"),
  "social-landscape": socialSize("social-landscape"),
  "social-link-card": socialSize("social-link-card"),
  "email-header": emailSize("email-header"),
};

export const PAGE_SIZE_PRESETS: readonly PageSizePreset[] = PAGE_SIZE_PRESET_IDS.map((id) => ({
  id,
  label: PRESET_LABELS[id],
  widthPt: PAGE_SIZE_PRESET_SIZES[id].widthPt,
  heightPt: PAGE_SIZE_PRESET_SIZES[id].heightPt,
}));

/** How close a stored dimension must be to a preset before the picker calls it that preset. */
const PRESET_TOLERANCE_PT = 0.5;

/**
 * Parses a length typed in `unit` into points. Returns `null` for an empty, non-numeric or negative
 * field so the caller can explain the field instead of executing a command with `NaN`.
 */
export function parseLengthInput(text: string, unit: PageSetupUnit): number | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return toPt(value, unit);
}

/**
 * Formats points in `unit` for an input. Three decimals is enough for 1/1000 mm and keeps a value
 * the user just typed stable across a re-render; trailing zeros are dropped.
 */
export function formatLength(points: number, unit: PageSetupUnit): string {
  return String(Number(fromPt(points, unit).toFixed(3)));
}

/** Whether `setup` reads as a landscape page. A square page counts as portrait. */
export function orientationOf(setup: Pick<PageSetup, "widthPt" | "heightPt">): Orientation {
  return setup.widthPt > setup.heightPt ? "landscape" : "portrait";
}

/** Applies `orientation` to a raw width/height pair by swapping it when the reading order differs. */
export function orientedSize(
  widthPt: number,
  heightPt: number,
  orientation: Orientation,
): { widthPt: number; heightPt: number } {
  const alreadyLandscape = widthPt > heightPt;
  if ((orientation === "landscape") === alreadyLandscape) return { widthPt, heightPt };
  return { widthPt: heightPt, heightPt: widthPt };
}

/** A preset's dimensions in the requested reading order. */
export function sizeFromPreset(
  id: PageSizePresetId,
  orientation: Orientation,
): { widthPt: number; heightPt: number } {
  const preset = PAGE_SIZE_PRESET_SIZES[id];
  return orientedSize(preset.widthPt, preset.heightPt, orientation);
}

/**
 * The preset a stored size came from, in either orientation, or `"custom"`. Orientation is a
 * separate control, so the picker must recognise a landscape A4 as A4 rather than falling back to
 * custom.
 *
 * A reading-order match wins over a swapped match: `social-story` (810 × 1440) and
 * `social-landscape` (1440 × 810) are the same pair of lengths, and only the stored orientation can
 * tell the two presets apart. Paper presets have no landscape sibling, so the swapped pass still
 * recognises them.
 */
export function matchPreset(setup: Pick<PageSetup, "widthPt" | "heightPt">): PageSizeChoice {
  const close = (a: number, b: number): boolean => Math.abs(a - b) <= PRESET_TOLERANCE_PT;

  for (const preset of PAGE_SIZE_PRESETS) {
    if (close(setup.widthPt, preset.widthPt) && close(setup.heightPt, preset.heightPt)) {
      return preset.id;
    }
  }

  const short = Math.min(setup.widthPt, setup.heightPt);
  const long = Math.max(setup.widthPt, setup.heightPt);
  for (const preset of PAGE_SIZE_PRESETS) {
    const presetShort = Math.min(preset.widthPt, preset.heightPt);
    const presetLong = Math.max(preset.widthPt, preset.heightPt);
    if (close(short, presetShort) && close(long, presetLong)) {
      return preset.id;
    }
  }
  return "custom";
}

/** A validation failure, or the parsed setup to write. */
export type PageSetupValidation =
  | { readonly ok: true; readonly setup: PageSetup }
  | { readonly ok: false; readonly message: string };

/** The slice of a Zod issue this module reads; keeps the helper independent of Zod's version. */
interface SchemaIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

function marginsMessage(
  candidate: PageSetup,
  unit: PageSetupUnit,
  axis: "vertical" | "horizontal",
): string {
  const total =
    axis === "vertical"
      ? candidate.margins.top + candidate.margins.bottom
      : candidate.margins.inside + candidate.margins.outside;
  const page =
    axis === "vertical"
      ? `a ${formatLength(candidate.heightPt, unit)} ${unit} tall page`
      : `a ${formatLength(candidate.widthPt, unit)} ${unit} wide page`;
  const sides = axis === "vertical" ? "top and bottom" : "inside and outside";
  return `The ${sides} margins add up to ${formatLength(total, unit)} ${unit}, which leaves no printable room on ${page}. Reduce them so the total is less than the page ${axis === "vertical" ? "height" : "width"}.`;
}

/** Turns the schema's first complaint into a sentence a person can act on. */
function explainIssue(issue: SchemaIssue, candidate: PageSetup, unit: PageSetupUnit): string {
  const field = String(issue.path[0] ?? "");

  if (field === "widthPt" || field === "heightPt") {
    const name = field === "widthPt" ? "width" : "height";
    return `Page ${name} must be between ${formatLength(MIN_PAGE_DIMENSION_PT, unit)} and ${formatLength(MAX_PAGE_DIMENSION_PT, unit)} ${unit}. Enter a size inside that range.`;
  }

  if (field === "margins") {
    if (issue.message.includes("vertical margins")) {
      return marginsMessage(candidate, unit, "vertical");
    }
    if (issue.message.includes("horizontal margins")) {
      return marginsMessage(candidate, unit, "horizontal");
    }
    return "Margins cannot be negative. Enter 0 or a larger value for every margin.";
  }

  if (field === "bleedPt") {
    return "Bleed cannot be negative. Enter 0 or a larger value.";
  }

  if (field === "columns") {
    return `Column count must be a whole number from 1 to ${MAX_PAGE_COLUMNS}, with a gutter of 0 or more.`;
  }

  return `That page setup is not allowed: ${issue.message}`;
}

/**
 * Validates a proposed `PageSetup` against the document schema and explains any refusal in the
 * unit the dialog is showing. This is the only place the dialog decides whether to execute a
 * command, so a size or margin the schema rejects can never reach the document.
 */
export function validatePageSetup(
  candidate: PageSetup,
  unit: PageSetupUnit = "in",
): PageSetupValidation {
  const parsed = PageSetupSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, setup: parsed.data };
  const first = parsed.error.issues[0];
  if (first === undefined) {
    return {
      ok: false,
      message: "That page setup is not allowed. Check the page size and margins.",
    };
  }
  return { ok: false, message: explainIssue(first, candidate, unit) };
}
