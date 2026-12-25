/**
 * Colour palettes and the document-wide colour remap behind the one-click Color Theme swap
 * (issue #208).
 *
 * ## Matching rule (decided here, pinned by `test/palette.test.ts`)
 *
 * A swap is defined by two palettes — a **source** (the palette the document currently reads as)
 * and a **target** — each carrying the same five colour roles. A document colour is rewritten
 * **only when it is exactly one of the source palette's role colours**, compared as `#RRGGBB`
 * case-insensitively; it becomes the target palette's colour for that same role. Everything else
 * is left alone:
 *
 *   - a colour that belongs to no source role stays byte-identical (the partial-match case — a
 *     template usually carries tints and greys its palette never named);
 *   - a document with no source-palette colour at all is untouched, so swapping a palette into an
 *     unrelated document is a no-op rather than a re-tint;
 *   - pure white `#FFFFFF` is not a role colour in any built-in palette (`apps/web/src/styles/
 *     palettes.ts`), because page paper is structural: a theme swap must never repaint a page
 *     background.
 *
 * A fill or stroke may carry an alpha suffix (`#RRGGBBAA`). The alpha is *not* a palette colour:
 * it is matched on the `RRGGBB` prefix and carried through unchanged, so a 20 %-tinted accent keeps
 * its translucency.
 *
 * ## What a swap touches
 *
 * Only colour fields: object fills and strokes (shapes, text frames, image strokes, table borders,
 * header/alternating row fills and cell fills), both gradient stops, text-run colours, and the
 * colour field of every named paragraph and character style. The style fields rewritten are exactly
 * the ones `resolveRunStyle` reads — this module never materialises a *resolved* colour into a run,
 * so the named-style cascade order (`styles.ts`) stays the single place that decides precedence.
 * Geometry, text content, structure and every non-colour style field are never written, and the
 * whole remap is one command → one undo step.
 *
 * Pure: no DOM, no clock, no mutation of its input. Browser-safe.
 */
import { z } from "zod";
import { ColorSchema, type Document, type PageObject } from "./schema.js";

/** The colour roles a palette defines, weakest-to-strongest is meaningless here: order is stable. */
export const PALETTE_SLOTS = ["primary", "accent", "ink", "muted", "surface"] as const;

export type PaletteSlot = (typeof PALETTE_SLOTS)[number];

/** A palette's five role colours, each an opaque `#RRGGBB` value. */
export const PaletteColorsSchema = z.object({
  primary: ColorSchema,
  accent: ColorSchema,
  ink: ColorSchema,
  muted: ColorSchema,
  surface: ColorSchema,
});

export type PaletteColors = z.infer<typeof PaletteColorsSchema>;

/** The colour-bearing parts of a document a palette owns; also the summary's counters. */
export type PaletteCategory = "fill" | "stroke" | "gradient" | "text" | "style";

/** One colour field found while walking a document. */
export interface PaletteColorSlot {
  readonly category: PaletteCategory;
  /** The stored value, exactly as the document holds it (6 or 8 hex digits). */
  readonly value: string;
  /**
   * Writes `next` back to the slot this value came from. Only meaningful on a draft — walking the
   * read-only document and calling `assign` mutates nothing the caller can see.
   */
  readonly assign: (next: string) => void;
}

/** Per-category counts of colour fields a swap would rewrite. */
export interface PaletteSwapSummary {
  readonly fills: number;
  readonly strokes: number;
  readonly gradients: number;
  readonly text: number;
  readonly styles: number;
  readonly total: number;
}

/**
 * Splits `#RRGGBB` / `#RRGGBBAA` into its RGB key (uppercase) and alpha suffix (`""` or 2 digits).
 * Colour fields are schema-validated, so anything else is a programming error, not input to reject
 * — the suffix is simply returned empty and the value compared verbatim.
 */
function splitColor(value: string): { key: string; alpha: string } {
  if (value.length === 9) return { key: value.slice(0, 7).toUpperCase(), alpha: value.slice(7) };
  return { key: value.toUpperCase(), alpha: "" };
}

/**
 * The colour `value` becomes under a source→target swap, or `undefined` when the palette does not
 * own it (not a source role colour, or already the target's colour). See the module comment for
 * the matching rule, including alpha handling.
 */
export function remapPaletteColor(
  value: string,
  source: PaletteColors,
  target: PaletteColors,
): string | undefined {
  const { key, alpha } = splitColor(value);
  for (const slot of PALETTE_SLOTS) {
    if (source[slot].toUpperCase() !== key) continue;
    const next = target[slot];
    if (next.toUpperCase() === key) return undefined;
    return `${next}${alpha}`;
  }
  return undefined;
}

/**
 * Visits every palette-owned colour field of a document — pages, master pages, group children,
 * stories and named styles — in document order. Both the summary and the command are built on
 * this one traversal, so "what the preview counts" and "what Apply rewrites" cannot drift.
 */
export function walkPaletteColors(doc: Document, visit: (slot: PaletteColorSlot) => void): void {
  const visitObject = (object: PageObject): void => {
    switch (object.type) {
      case "shape":
        if (object.fillColor != null)
          visit({
            category: "fill",
            value: object.fillColor,
            assign: (v) => (object.fillColor = v),
          });
        if (object.gradientFill != null) {
          const gradient = object.gradientFill;
          visit({
            category: "gradient",
            value: gradient.startColor,
            assign: (v) => (gradient.startColor = v),
          });
          visit({
            category: "gradient",
            value: gradient.endColor,
            assign: (v) => (gradient.endColor = v),
          });
        }
        if (object.strokeColor != null)
          visit({
            category: "stroke",
            value: object.strokeColor,
            assign: (v) => (object.strokeColor = v),
          });
        break;
      case "text":
        if (object.fillColor != null)
          visit({
            category: "fill",
            value: object.fillColor,
            assign: (v) => (object.fillColor = v),
          });
        if (object.gradientFill != null) {
          const gradient = object.gradientFill;
          visit({
            category: "gradient",
            value: gradient.startColor,
            assign: (v) => (gradient.startColor = v),
          });
          visit({
            category: "gradient",
            value: gradient.endColor,
            assign: (v) => (gradient.endColor = v),
          });
        }
        if (object.strokeColor != null)
          visit({
            category: "stroke",
            value: object.strokeColor,
            assign: (v) => (object.strokeColor = v),
          });
        break;
      case "image":
        if (object.strokeColor != null)
          visit({
            category: "stroke",
            value: object.strokeColor,
            assign: (v) => (object.strokeColor = v),
          });
        break;
      case "table":
        visit({
          category: "stroke",
          value: object.borderColor,
          assign: (v) => (object.borderColor = v),
        });
        if (object.headerRowFill != null)
          visit({
            category: "fill",
            value: object.headerRowFill,
            assign: (v) => (object.headerRowFill = v),
          });
        if (object.alternatingRowFill != null)
          visit({
            category: "fill",
            value: object.alternatingRowFill,
            assign: (v) => (object.alternatingRowFill = v),
          });
        for (const row of object.cells) {
          for (const cell of row) {
            if (cell.fillColor != null)
              visit({
                category: "fill",
                value: cell.fillColor,
                assign: (v) => (cell.fillColor = v),
              });
            if (cell.style.color !== undefined)
              visit({
                category: "text",
                value: cell.style.color,
                assign: (v) => (cell.style.color = v),
              });
          }
        }
        break;
      case "group":
        for (const child of object.children) visitObject(child);
        break;
    }
  };

  for (const page of doc.pages) {
    for (const object of page.objects) visitObject(object);
  }
  for (const master of Object.values(doc.masterPages)) {
    for (const object of master.objects) visitObject(object);
  }
  for (const story of Object.values(doc.stories)) {
    for (const paragraph of story.paragraphs) {
      for (const run of paragraph.runs) {
        if (run.color !== undefined)
          visit({ category: "text", value: run.color, assign: (v) => (run.color = v) });
      }
    }
  }
  for (const style of Object.values(doc.styles.paragraph)) {
    if (style.color !== undefined)
      visit({ category: "style", value: style.color, assign: (v) => (style.color = v) });
  }
  for (const style of Object.values(doc.styles.character)) {
    if (style.color !== undefined)
      visit({ category: "style", value: style.color, assign: (v) => (style.color = v) });
  }
}

/**
 * How many colour fields a source→target swap would rewrite, per category. Pure and cheap: the
 * theme dialog's preview is this function, and Apply is the same traversal behind one command.
 */
export function paletteSwapSummary(
  doc: Document,
  source: PaletteColors,
  target: PaletteColors,
): PaletteSwapSummary {
  let fills = 0;
  let strokes = 0;
  let gradients = 0;
  let text = 0;
  let styles = 0;
  walkPaletteColors(doc, (slot) => {
    if (remapPaletteColor(slot.value, source, target) === undefined) return;
    if (slot.category === "fill") fills += 1;
    else if (slot.category === "stroke") strokes += 1;
    else if (slot.category === "gradient") gradients += 1;
    else if (slot.category === "text") text += 1;
    else styles += 1;
  });
  return {
    fills,
    strokes,
    gradients,
    text,
    styles,
    total: fills + strokes + gradients + text + styles,
  };
}

/**
 * Every distinct `#RRGGBB` value the document stores in a palette-owned field, uppercase and
 * sorted. The dialog subtracts a palette's roles from this list to say how many colours the swap
 * will leave alone.
 */
export function documentPaletteColors(doc: Document): readonly string[] {
  const colors = new Set<string>();
  walkPaletteColors(doc, (slot) => {
    colors.add(splitColor(slot.value).key);
  });
  return [...colors].sort();
}
