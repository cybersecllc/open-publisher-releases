/**
 * The declarative shape of a Page Part (#263).
 *
 * A part is *data*: a design size plus an ordered list of blocks in the part's own coordinates
 * (origin at its top-left, `0..widthPt` × `0..heightPt`). There is no per-part code path — the
 * builder in `build.ts` is the only thing that turns a spec into page objects, so a new part is a
 * data edit and every part gets the same fitting, id-derivation and validation for free.
 *
 * Text lives on its own story per block, and every paragraph is authored with direct character
 * formatting rather than a `styleId`: a part is inserted into a document whose style table it does
 * not own, and a dangling `styleId` would be a `missing-run-character-style` violation. The
 * `styleId` fields are therefore absent by design, not by omission.
 */

/** A box in the part's local coordinates, in points. */
export interface PartBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Paragraph alignment, as the model spells it. */
export type PartAlign = "left" | "center" | "right" | "justify";

/**
 * One paragraph of a text block. Font family and size are required: without them the engine would
 * measure the run at its 12 pt Inter default, which is never what a designed part means.
 */
export interface PartParagraph {
  readonly text: string;
  readonly fontFamily: string;
  readonly fontSizePt: number;
  readonly fontWeight?: 400 | 700;
  readonly italic?: boolean;
  readonly color?: PartColor;
  readonly align?: PartAlign;
  /** Multiple of the font size, as the schema's `lineHeight`. */
  readonly lineHeight?: number;
  readonly spaceBeforePt?: number;
  readonly spaceAfterPt?: number;
  readonly listType?: "none" | "bullet" | "numbered";
}

/** A text frame plus the paragraphs its story holds. */
export interface PartTextBlock {
  readonly kind: "text";
  readonly name: string;
  readonly box: PartBox;
  readonly paragraphs: readonly PartParagraph[];
  readonly paddingPt?: Partial<{ top: number; right: number; bottom: number; left: number }>;
  readonly verticalAlign?: "top" | "middle" | "bottom";
  readonly fillColor?: PartColor | null;
}

/** A rectangle, or a zero-thickness rule, used for bars, plates and perforations. */
export interface PartShapeBlock {
  readonly kind: "shape";
  /** `rect` (default) fills a box; `line` is a stroked segment and may be 0 pt in one axis. */
  readonly shape?: "rect" | "line";
  readonly name: string;
  readonly box: PartBox;
  readonly fillColor?: PartColor | null;
  readonly strokeColor?: PartColor | null;
  readonly strokeWidthPt?: number;
  /** Dash pattern in points; a coupon's cut line is `[6, 4]`. */
  readonly strokeDash?: readonly number[];
  readonly cornerRadiusPt?: number;
}

/** One cell of a table block. */
export interface PartTableCell {
  readonly text: string;
  readonly align?: "left" | "center" | "right";
  readonly fontFamily?: string;
  readonly fontSizePt?: number;
  readonly fontWeight?: 400 | 700;
  readonly color?: PartColor;
  readonly fillColor?: PartColor | null;
}

/** A real table object — the calendar grid — not a stack of frames. */
export interface PartTableBlock {
  readonly kind: "table";
  readonly name: string;
  readonly box: PartBox;
  /** Column widths in points; their sum must equal `box.width` for the table shape rules. */
  readonly columnWidthsPt: readonly number[];
  /** Row heights in points; their sum must equal `box.height`. */
  readonly rowHeightsPt: readonly number[];
  readonly rows: readonly (readonly PartTableCell[])[];
  readonly borderColor: PartColor;
  readonly borderWidthPt?: number;
  readonly headerRowFill?: PartColor | null;
  readonly alternatingRowFill?: PartColor | null;
}

/** One block of a part. */
export type PartBlock = PartTextBlock | PartShapeBlock | PartTableBlock;

/**
 * A colour, either a literal `#RRGGBB`/`#RRGGBBAA` or a palette token.
 *
 * Tokens let the gallery recolour a whole part at insert time without each spec carrying the
 * arithmetic: `$accent` is the one token a caller may override.
 */
export type PartColor = string;

/**
 * The complete description of one Page Part. `widthPt`/`heightPt` is the box the part is designed
 * in; the builder anchors that box to the page's margin box and shrinks it only when it must.
 *
 * `Id` is the catalogue's union of part ids, so iterating `PAGE_PARTS` yields specs whose `id` is a
 * `PagePartId` rather than a bare `string` — the gallery can pass one straight back to the builder.
 */
export interface PagePartSpec<Id extends string = string> {
  readonly id: Id;
  readonly title: string;
  readonly description: string;
  /** Layer name of the group the part is inserted as. */
  readonly groupName: string;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly blocks: readonly PartBlock[];
}
