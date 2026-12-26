/**
 * Plain-English export presets (#221): the dialog's first row, expressed as values the dialog
 * already owns.
 *
 * A preset is not a second export path. It is a named combination of the existing form state —
 * output, resolution, layout mode, the N-up grid and the print marks — so choosing "Send to print
 * shop" is the same thing as ticking Bleed and Crop marks by hand, and `buildExportPlan` still
 * validates whatever the form says. That is why this module has no export logic in it: a preset
 * that could skip a check would be a preset that ships a broken file.
 *
 * {@link presetFor} is the reverse mapping, so the selector shows the preset that the *current*
 * state actually describes. Edit a detailed control below and the selector says "Custom", because
 * that is then the truth; it never claims a preset the options are no longer producing.
 */
import type { RasterDpi } from "@opub/pdf/raster-browser";

import { type ExportOutput } from "./imageOptions.js";
import { type ExportMode } from "./request.js";

/** The presets the dialog offers, in the order it offers them. */
export const EXPORT_PRESETS = ["home", "print-shop", "booklet", "cards", "web-image"] as const;

/** One selectable preset. */
export type ExportPreset = (typeof EXPORT_PRESETS)[number];

/** The label a person reads; it names the output so the choice is not colour- or icon-only. */
export const EXPORT_PRESET_LABELS: Readonly<Record<ExportPreset, string>> = {
  home: "Print at home / Email (PDF)",
  "print-shop": "Send to print shop (PDF + bleed & crop marks)",
  booklet: "Folded booklet (double-sided)",
  cards: "Multiple per sheet (cards / postcards)",
  "web-image": "Web / social image (PNG)",
};

/** One-line hints, shown under the selector so "preset" is never a mystery. */
export const EXPORT_PRESET_DESCRIPTIONS: Readonly<Record<ExportPreset, string>> = {
  home: "One page per sheet, trim size only — prints on a home printer or attaches to an email.",
  "print-shop": "Standard PDF with 0.125 in bleed and crop marks, for a commercial printer.",
  booklet: "Two pages per landscape side, saddle-stitched — pages 1–4 become one folded sheet.",
  cards: "Repeats the pages 2 × 2 on one sheet, for cutting into cards or postcards.",
  "web-image": "One PNG per page at 96 dpi — a social canvas exports at its advertised pixels.",
};

/** The form state a preset sets. Every field is an option the dialog already exposes. */
export interface ExportPresetSettings {
  readonly output: ExportOutput;
  readonly dpi: RasterDpi;
  readonly mode: ExportMode;
  readonly bleed: boolean;
  readonly crop: boolean;
  readonly rows: number;
  readonly cols: number;
}

/** The fields the selector reads back, i.e. exactly what {@link presetSettings} writes. */
export type ExportPresetForm = ExportPresetSettings;

/** Preset → settings, as plain values so the dialog can `setState` them one by one. */
export const EXPORT_PRESET_SETTINGS: Readonly<Record<ExportPreset, ExportPresetSettings>> = {
  home: {
    output: "pdf",
    dpi: 300,
    mode: "standard",
    bleed: false,
    crop: false,
    rows: 5,
    cols: 2,
  },
  "print-shop": {
    output: "pdf",
    dpi: 300,
    mode: "standard",
    bleed: true,
    crop: true,
    rows: 5,
    cols: 2,
  },
  booklet: {
    output: "pdf",
    dpi: 300,
    mode: "booklet",
    bleed: false,
    crop: false,
    rows: 5,
    cols: 2,
  },
  cards: {
    output: "pdf",
    dpi: 300,
    mode: "nup",
    bleed: false,
    crop: false,
    rows: 2,
    cols: 2,
  },
  "web-image": {
    output: "png",
    // 96 dpi is the CSS pixel canvas: an 810 × 810 pt social-square page is 1080 × 1080 px,
    // exactly the size the platform advertises (1 px = 0.75 pt, so 810 · 96/72 = 1080).
    dpi: 96,
    mode: "standard",
    bleed: false,
    crop: false,
    rows: 5,
    cols: 2,
  },
};

/** A fresh copy of a preset's settings, so a caller cannot mutate the shared table. */
export function presetSettings(preset: ExportPreset): ExportPresetSettings {
  return { ...EXPORT_PRESET_SETTINGS[preset] };
}

/**
 * The preset the current form state describes, or `null` for "Custom".
 *
 * Matching is on the fields a preset writes. `dpi` only narrows the image preset, because the
 * dialog keeps a resolution while a PDF is selected and that resolution is not part of what a
 * PDF preset says. Crop marks imply bleed in the request builder, so the print-shop preset is
 * matched by both flags being on rather than by reading the normalised request.
 */
export function presetFor(form: ExportPresetForm): ExportPreset | null {
  for (const preset of EXPORT_PRESETS) {
    const settings = EXPORT_PRESET_SETTINGS[preset];
    const sameMarks = settings.bleed === form.bleed && settings.crop === form.crop;
    if (
      settings.output === form.output &&
      settings.mode === form.mode &&
      sameMarks &&
      (settings.mode !== "nup" || (settings.rows === form.rows && settings.cols === form.cols)) &&
      (settings.output !== "png" || settings.dpi === form.dpi)
    ) {
      return preset;
    }
  }
  return null;
}
