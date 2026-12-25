/**
 * The `.opub` document model — executed from `docs/DOCUMENT_SCHEMA.md`.
 *
 * Zod is the single source of truth: every TypeScript type in this module is derived from its
 * schema, so a validated document and a typed document can never disagree. All spatial values are
 * in points (`1 in = 72 pt`) and every `undefined` in a style means "inherit", never "use a magic
 * default".
 *
 * Two things the spec leaves implicit and are therefore decided here (raise with the operator before
 * changing them):
 *   - `ParagraphStyle` / `CharacterStyle` shapes, which the document references but never defines.
 *   - Object defaults: `opacity` 1, `rotationDeg` 0, `locked` false, `visible` true,
 *     `wrap` `none` at 6 pt.
 */
import { z } from "zod";

/**
 * Keys that exist on every plain JavaScript object through `Object.prototype` (issue #147). An id
 * is looked up in `Record<ID, …>` maps, so allowing one of these would make `map[id]` resolve to
 * an inherited property — a reference that appears to exist and is not in the document.
 */
const PROTOTYPE_IDS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Identifiers for model entities (nanoid / UUIDv4). Opaque to the model, but never a
 * prototype-related key — see `PROTOTYPE_IDS`.
 */
export const IdSchema = z
  .string()
  .min(1, "id must be a non-empty string")
  .refine((value) => !PROTOTYPE_IDS.has(value), {
    message: 'id must not be a prototype key ("__proto__", "constructor" or "prototype")',
  });

/**
 * Asset ids are used verbatim as container file names (`assets/<id>.<ext>`), so they are restricted
 * to characters that cannot escape the `assets/` directory or confuse a host filesystem (issue #147).
 */
const ASSET_ID = /^[A-Za-z0-9_-]+$/;

/** Maximum `group` nesting depth (issue #147): deeper documents are refused, not stack-overflowed. */
export const MAX_GROUP_DEPTH = 64;

// Defensive bounds (issue #147). They are deliberately far outside anything a real layout uses;
// their job is to keep a hostile `document.json` from asking for an unbounded allocation.
export const MAX_PAGE_DIMENSION_PT = 14_400; // 200 in
export const MIN_PAGE_DIMENSION_PT = 1;
const MAX_FONT_SIZE_PT = 2_000;
const MIN_FONT_SIZE_PT = 0.1;
const MIN_LINE_HEIGHT = 0.1;
const MAX_LINE_HEIGHT = 50;
const MAX_COLUMNS = 50;
const MAX_POLYGON_SIDES = 100;
const MAX_IMAGE_SCALE = 1_000;
export const MAX_TABLE_DIMENSION = 500;
const MAX_STROKE_DASH_ENTRIES = 32;

const COLOR = /^#[0-9a-fA-F]{6}$/;
const COLOR_WITH_ALPHA = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** `#RRGGBB` — used for text runs and paragraph/character styles. */
export const ColorSchema = z.string().regex(COLOR, "expected a #RRGGBB colour");

/** `#RRGGBB` or `#RRGGBBAA` — used for fills and strokes, which may be translucent. */
export const ColorWithAlphaSchema = z
  .string()
  .regex(COLOR_WITH_ALPHA, "expected a #RRGGBB or #RRGGBBAA colour");

/**
 * A linear gradient fill (issue #266), an optional alternative to `fillColor`.
 *
 * `angleDeg` is the gradient's direction on the *unrotated* object box, in degrees clockwise from
 * the +x axis with +y pointing down the page (the CSS `linear-gradient` convention): `0` runs
 * left→right, `90` runs top→bottom. When the object is rotated the gradient rotates with it.
 * Stops are opaque `#RRGGBB`: translucency is the object's own `opacity`, so both painters have one
 * alpha to apply instead of a per-stop value PDF shading cannot represent.
 */
export const GradientFillSchema = z.object({
  startColor: ColorSchema,
  endColor: ColorSchema,
  angleDeg: z.number().finite().min(-360).max(360),
});

export type GradientFill = z.infer<typeof GradientFillSchema>;

/**
 * A soft drop shadow on a shape or frame (issue #223).
 *
 * Offsets and blur are points (1 in = 72 pt), like every other geometry field; the colour is
 * `#RRGGBB` or `#RRGGBBAA`, so its own alpha is the shadow's strength. Both renderers paint the
 * same silhouette: a translucent, offset, blurred copy of the object's box under the object.
 */
export const ShadowSchema = z.object({
  offsetXPt: z.number().finite(),
  offsetYPt: z.number().finite(),
  blurPt: z.number().finite().min(0),
  color: ColorWithAlphaSchema,
});

export type Shadow = z.infer<typeof ShadowSchema>;

export const DisplayUnitSchema = z.enum(["in", "mm", "cm", "pt"]);

export const FontWeightSchema = z.union([z.literal(400), z.literal(700)]);
export const FontStyleSchema = z.enum(["normal", "italic"]);

const Pt = z.number().finite();
const NonNegativePt = z.number().finite().min(0);
const PositiveDim = z.number().finite().min(1);

// ---------------------------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------------------------

/**
 * Character formatting fields, shared by `CharacterStyle`, `ParagraphStyle` and text runs.
 * Every field is optional: `undefined` always means "inherit", never "use a default".
 */
const CharacterFields = {
  fontFamily: z.string().min(1).optional(),
  fontSizePt: z.number().finite().min(MIN_FONT_SIZE_PT).max(MAX_FONT_SIZE_PT).optional(),
  fontWeight: FontWeightSchema.optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strikethrough: z.boolean().optional(),
  color: ColorSchema.optional(),
};

/** Partial character formatting (issue #51). */
export const CharacterStyleOverrideSchema = z.object(CharacterFields);

export type CharacterStyleOverride = z.infer<typeof CharacterStyleOverrideSchema>;

/**
 * How many line heights an editorial drop cap spans in a paragraph (#265).
 *
 * `0` (or an absent field) means "no drop cap"; a cap is meaningful only across 2-4 line heights,
 * so `1` is rejected rather than silently treated as a small cap. The value is the author's
 * intent, not a measurement: `packages/layout` is the only place that turns it into a glyph size,
 * an indent and a box height.
 */
export const DropCapLinesSchema = z.union([z.literal(0), z.literal(2), z.literal(3), z.literal(4)]);

export type DropCapLines = z.infer<typeof DropCapLinesSchema>;

/**
 * A named paragraph style. On top of the paragraph-scoped fields it may carry its own character
 * formatting and may point at a named character style through `characterStyleId`.
 *
 * Resolution order for character fields, weakest to strongest, applied uniformly to every field
 * (see `resolveRunStyle` in `styles.ts`):
 *   1. `CHARACTER_STYLE_DEFAULTS`
 *   2. the character fields on this paragraph style
 *   3. `characterStyleId` → `styles.character[characterStyleId]`
 *   4. the run's `styleId` → `styles.character[run.styleId]`
 *   5. the run's own character fields
 *
 * Each layer only contributes the fields it sets, so step 3 beats step 2 field by field (not
 * wholesale) and step 4 inherits anything it omits from steps 3 and below.
 *
 * `characterStyleId` is optional and additive: documents written before issue #51 are still valid
 * and keep resolving through steps 2 and 4-5.
 */
export const ParagraphStyleSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  characterStyleId: IdSchema.optional(),
  ...CharacterFields,
  align: z.enum(["left", "center", "right", "justify"]).optional(),
  lineHeight: z.number().finite().min(MIN_LINE_HEIGHT).max(MAX_LINE_HEIGHT).optional(),
  spaceBeforePt: NonNegativePt.optional(),
  spaceAfterPt: NonNegativePt.optional(),
  firstLineIndentPt: Pt.optional(),
  listType: z.enum(["none", "bullet", "numbered"]).optional(),
  dropCapLines: DropCapLinesSchema.optional(),
});

export type ParagraphStyle = z.infer<typeof ParagraphStyleSchema>;

export const CharacterStyleSchema = CharacterStyleOverrideSchema.extend({
  id: IdSchema,
  name: z.string().min(1),
});

export type CharacterStyle = z.infer<typeof CharacterStyleSchema>;

// ---------------------------------------------------------------------------------------------
// Rich text
// ---------------------------------------------------------------------------------------------

export const TextRunSchema = z.object({
  text: z.string(),
  styleId: IdSchema.optional(),
  fontFamily: z.string().min(1).optional(),
  fontSizePt: z.number().finite().min(MIN_FONT_SIZE_PT).max(MAX_FONT_SIZE_PT).optional(),
  fontWeight: FontWeightSchema.optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strikethrough: z.boolean().optional(),
  color: ColorSchema.optional(),
});

export type TextRun = z.infer<typeof TextRunSchema>;

export const ParagraphSchema = z.object({
  id: IdSchema,
  styleId: IdSchema.optional(),
  align: z.enum(["left", "center", "right", "justify"]).optional(),
  lineHeight: z.number().finite().min(MIN_LINE_HEIGHT).max(MAX_LINE_HEIGHT).optional(),
  spaceBeforePt: NonNegativePt.optional(),
  spaceAfterPt: NonNegativePt.optional(),
  firstLineIndentPt: Pt.optional(),
  listType: z.enum(["none", "bullet", "numbered"]).optional(),
  /** Editorial drop cap on the paragraph's first visible character (#265). Absent means inherit. */
  dropCapLines: DropCapLinesSchema.optional(),
  runs: z.array(TextRunSchema),
});

export type Paragraph = z.infer<typeof ParagraphSchema>;

/** Text content, shared by every `TextFrameObject` in a chain (never duplicated per frame). */
export const StorySchema = z.object({
  id: IdSchema,
  paragraphs: z.array(ParagraphSchema),
});

export type Story = z.infer<typeof StorySchema>;

// ---------------------------------------------------------------------------------------------
// Page setup
// ---------------------------------------------------------------------------------------------

export const MarginsSchema = z.object({
  top: NonNegativePt,
  bottom: NonNegativePt,
  inside: NonNegativePt,
  outside: NonNegativePt,
});

export type Margins = z.infer<typeof MarginsSchema>;

export const PageSetupSchema = z
  .object({
    widthPt: z.number().finite().min(MIN_PAGE_DIMENSION_PT).max(MAX_PAGE_DIMENSION_PT),
    heightPt: z.number().finite().min(MIN_PAGE_DIMENSION_PT).max(MAX_PAGE_DIMENSION_PT),
    facingPages: z.boolean().default(false),
    margins: MarginsSchema,
    bleedPt: NonNegativePt.default(0),
    columns: z
      .object({
        count: z.number().int().min(1).max(MAX_COLUMNS).default(1),
        gutterPt: NonNegativePt.default(12),
      })
      .default({ count: 1, gutterPt: 12 }),
  })
  .superRefine((setup, ctx) => {
    // A margin that consumes the whole page leaves no printable area and makes every later
    // measurement meaningless; the structural schema can check it because it is a cross-field
    // rule inside one node (issue #147).
    if (setup.margins.top + setup.margins.bottom >= setup.heightPt) {
      ctx.addIssue({
        code: "custom",
        path: ["margins"],
        message: `vertical margins (${setup.margins.top} + ${setup.margins.bottom} pt) must leave room inside the ${setup.heightPt} pt page height`,
      });
    }
    if (setup.margins.inside + setup.margins.outside >= setup.widthPt) {
      ctx.addIssue({
        code: "custom",
        path: ["margins"],
        message: `horizontal margins (${setup.margins.inside} + ${setup.margins.outside} pt) must leave room inside the ${setup.widthPt} pt page width`,
      });
    }
  });

export type PageSetup = z.infer<typeof PageSetupSchema>;

export const GuideSchema = z.object({
  id: IdSchema,
  axis: z.enum(["x", "y"]),
  positionPt: Pt,
});

export type Guide = z.infer<typeof GuideSchema>;

// ---------------------------------------------------------------------------------------------
// Page objects
// ---------------------------------------------------------------------------------------------

export const WrapSchema = z.object({
  mode: z.enum(["none", "bounding-box", "top-and-bottom"]).default("none"),
  marginPt: NonNegativePt.default(6),
});

export type Wrap = z.infer<typeof WrapSchema>;

export const BaseObjectSchema = z.object({
  id: IdSchema,
  type: z.enum(["text", "image", "shape", "table", "group"]),
  name: z.string().min(1).optional(),
  x: Pt,
  y: Pt,
  width: NonNegativePt,
  height: NonNegativePt,
  rotationDeg: z.number().finite().default(0),
  opacity: z.number().finite().min(0).max(1).default(1),
  locked: z.boolean().default(false),
  visible: z.boolean().default(true),
  wrap: WrapSchema.default({ mode: "none", marginPt: 6 }),
});

export type BaseObject = z.infer<typeof BaseObjectSchema>;

export const PaddingSchema = z.object({
  top: NonNegativePt.default(0),
  right: NonNegativePt.default(0),
  bottom: NonNegativePt.default(0),
  left: NonNegativePt.default(0),
});

export type Padding = z.infer<typeof PaddingSchema>;

/**
 * How a text frame copes with more text than it can place (#264). `"none"` — the default, and what
 * an absent field means — lets the text overflow and the tail red badge appear; `"shrink-to-fit"`
 * asks the layout engine to lay the frame out again at a smaller uniform scale until it fits.
 */
export const AutoFitSchema = z.enum(["none", "shrink-to-fit"]);

export type AutoFitMode = z.infer<typeof AutoFitSchema>;

export const TextFrameObjectSchema = BaseObjectSchema.extend({
  type: z.literal("text"),
  width: PositiveDim,
  height: PositiveDim,
  storyId: IdSchema,
  prevFrameId: IdSchema.nullable().optional(),
  nextFrameId: IdSchema.nullable().optional(),
  /**
   * Automatic continuation notices (#261). When the frame's linked chain crosses a page, layout
   * emits an italic "Continued on page N" line at the frame's bottom and/or "Continued from page
   * M" at its top. They are style fields — `SetObjectStyle` whitelists every schema field that
   * is not structural — so toggling one is an undoable command, and an existing `.opub` without
   * them parses with the field absent (layout treats `undefined` as `false`).
   */
  showContinuedOn: z.boolean().optional(),
  showContinuedFrom: z.boolean().optional(),
  paddingPt: PaddingSchema.default({ top: 0, right: 0, bottom: 0, left: 0 }),
  columns: z.number().int().min(1).max(MAX_COLUMNS).default(1),
  columnGutterPt: NonNegativePt.default(12),
  verticalAlign: z.enum(["top", "middle", "bottom"]).default("top"),
  /**
   * Publisher's "shrink text on overflow" (#264). Deliberately optional rather than defaulted to
   * `"none"`: an absent field already means `"none"`, and keeping it absent from parsed documents
   * leaves every pre-#264 `.opub` serializing byte-identically. Read it through {@link autoFitOf}.
   */
  autoFit: AutoFitSchema.optional(),
  fillColor: ColorWithAlphaSchema.nullable().optional(),
  /** Optional linear gradient fill (#266); when set it takes precedence over `fillColor`. */
  gradientFill: GradientFillSchema.nullable().optional(),
  strokeColor: ColorWithAlphaSchema.nullable().optional(),
  strokeWidthPt: NonNegativePt.default(0),
  /** Optional soft drop shadow (issue #223); `null` means none, and is the parsed default. */
  shadow: ShadowSchema.nullable().default(null),
});

export type TextFrameObject = z.infer<typeof TextFrameObjectSchema>;

/**
 * The auto-fit mode a frame actually uses: an absent `autoFit` means `"none"` (#264). Layout, the
 * Inspector and any future reader go through this one function rather than re-deciding what an
 * absent field means.
 */
export function autoFitOf(frame: TextFrameObject): AutoFitMode {
  return frame.autoFit ?? "none";
}

/**
 * The shape mask an image frame may carry (issue #211). Declared here, next to the object that
 * stores it, so the document vocabulary has one owner; `mask.ts` owns the pure clip geometry.
 */
export const ImageMaskShapeSchema = z.enum(["none", "circle", "rounded"]);

export type ImageMaskShape = z.infer<typeof ImageMaskShapeSchema>;

export const ImageFrameObjectSchema = BaseObjectSchema.extend({
  type: z.literal("image"),
  width: PositiveDim,
  height: PositiveDim,
  assetId: IdSchema,
  fit: z.enum(["contain", "cover", "stretch"]).default("contain"),
  cropOffsetX: z.number().finite().min(-1).max(1).default(0),
  cropOffsetY: z.number().finite().min(-1).max(1).default(0),
  scale: z.number().finite().min(1).max(MAX_IMAGE_SCALE).default(1),
  cornerRadiusPt: NonNegativePt.default(0),
  /**
   * Shape mask (issue #211): `none` keeps the frame's rectangle, `circle` clips to the ellipse
   * inscribed in the frame, `rounded` clips to a rounded rectangle using `cornerRadiusPt` (clamped
   * to half the shorter side). Defaulted so every pre-#211 `.opub` still parses; the canvas and the
   * PDF exporter both paint `imageClipGeometry()` from `mask.ts`, never their own outline.
   */
  maskShape: ImageMaskShapeSchema.default("none"),
  strokeColor: ColorWithAlphaSchema.nullable().optional(),
  strokeWidthPt: NonNegativePt.default(0),
  /** Optional soft drop shadow (issue #223); `null` means none, and is the parsed default. */
  shadow: ShadowSchema.nullable().default(null),
});

export type ImageFrameObject = z.infer<typeof ImageFrameObjectSchema>;

/**
 * Shape geometry. `shapeKind: "star"` uses two additional fields, both rendered by whoever owns
 * painting (this package only describes them):
 *   - `starPoints` — number of outer points, integer 3..50.
 *   - `starInnerRadiusRatio` — inner radius / outer radius, strictly `0 < r < 1` (exclusive on
 *     both ends: 0 collapses the star to a point and 1 degenerates it into a polygon). The star
 *     is inscribed in the object's `width` × `height` box and centred in it, like `polygon`.
 * Both are optional at the schema layer so styles/animation can be authored before geometry;
 * `validateDocument` requires them when `shapeKind === "star"`.
 */
export const ShapeObjectSchema = BaseObjectSchema.extend({
  type: z.literal("shape"),
  shapeKind: z.enum(["rect", "ellipse", "line", "arrow", "polygon", "star"]),
  cornerRadiusPt: NonNegativePt.optional(),
  polygonSides: z.number().int().min(3).max(MAX_POLYGON_SIDES).optional(),
  starPoints: z.number().int().min(3).max(50).optional(),
  starInnerRadiusRatio: z.number().finite().gt(0).lt(1).optional(),
  fillColor: ColorWithAlphaSchema.nullable().optional(),
  /** Optional linear gradient fill (#266); when set it takes precedence over `fillColor`. */
  gradientFill: GradientFillSchema.nullable().optional(),
  strokeColor: ColorWithAlphaSchema.nullable().optional(),
  strokeWidthPt: NonNegativePt.default(0),
  strokeDash: z
    .array(NonNegativePt)
    .max(MAX_STROKE_DASH_ENTRIES, `strokeDash may hold at most ${MAX_STROKE_DASH_ENTRIES} entries`)
    .refine(
      (dash) => dash.length === 0 || dash.some((value) => value > 0),
      "strokeDash must contain at least one positive value",
    )
    .optional(),
  /** Optional soft drop shadow (issue #223); `null` means none, and is the parsed default. */
  shadow: ShadowSchema.nullable().default(null),
});

export type ShapeObject = z.infer<typeof ShapeObjectSchema>;

/**
 * The block a merged cell covers (issue #168): `rows` × `cols` cells starting at this cell, which
 * is the anchor (top-left) of the block. A single-cell span is not a merge, so the parser never
 * needs to invent one: the field is absent on every unmerged cell, and documents written before
 * merges existed stay valid (they simply have no `span` anywhere).
 *
 * `anchorText` is the anchor cell's own text before the merge. `MergeTableCells` folds the covered
 * runs into the anchor's visible text, and `SplitTableCell` puts the anchor's original text back
 * from here — the covered cells themselves are never rewritten, so splitting restores the grid.
 */
export const TableCellSpanSchema = z.object({
  rows: z.number().int().min(1).max(MAX_TABLE_DIMENSION),
  cols: z.number().int().min(1).max(MAX_TABLE_DIMENSION),
  anchorText: z.string().optional(),
});

export type TableCellSpan = z.infer<typeof TableCellSpanSchema>;

export const TableCellSchema = z.object({
  text: z.string(),
  style: CharacterStyleOverrideSchema.default({}),
  align: z.enum(["left", "center", "right"]).default("left"),
  fillColor: ColorWithAlphaSchema.nullable().optional(),
  span: TableCellSpanSchema.optional(),
});

export type TableCell = z.infer<typeof TableCellSchema>;

export const TableObjectSchema = BaseObjectSchema.extend({
  type: z.literal("table"),
  width: PositiveDim,
  height: PositiveDim,
  rows: z.number().int().min(1).max(MAX_TABLE_DIMENSION),
  cols: z.number().int().min(1).max(MAX_TABLE_DIMENSION),
  colWidthsPt: z.array(PositiveDim),
  rowHeightsPt: z.array(NonNegativePt),
  cells: z.array(z.array(TableCellSchema)),
  borderColor: ColorWithAlphaSchema,
  borderWidthPt: NonNegativePt.default(1),
  headerRowFill: ColorWithAlphaSchema.nullable().optional(),
  alternatingRowFill: ColorWithAlphaSchema.nullable().optional(),
});

export type TableObject = z.infer<typeof TableObjectSchema>;

/** Recursive object: children are page objects whose coordinates are relative to the group. */
export interface GroupObject extends BaseObject {
  type: "group";
  children: PageObject[];
}

export type PageObject =
  TextFrameObject | ImageFrameObject | ShapeObject | TableObject | GroupObject;

const GroupObjectSchema = z.lazy(() =>
  BaseObjectSchema.extend({
    type: z.literal("group"),
    children: z.array(PageObjectSchema),
  }),
) as unknown as z.ZodType<GroupObject>;

/**
 * `z.union` rather than `z.discriminatedUnion`: the group member is a `z.lazy` schema (the model is
 * recursive), and a discriminated union requires every member to be a plain `ZodObject`. Each member
 * still carries a literal `type`, so a mismatched object fails on its own field paths.
 *
 * Only structural rules live here (shape of the data, per-field ranges). Cross-field and
 * cross-object rules — a rectangle with no area, a table whose arrays disagree with its declared
 * size, link symmetry, dangling references — belong to `validateDocument` in `invariants.ts`, so the
 * schema stays a pure description of the format.
 */
export const PageObjectSchema: z.ZodType<PageObject> = z.lazy(() =>
  z.union([
    TextFrameObjectSchema,
    ImageFrameObjectSchema,
    ShapeObjectSchema,
    TableObjectSchema,
    GroupObjectSchema,
  ]),
) as unknown as z.ZodType<PageObject>;

// ---------------------------------------------------------------------------------------------
// Pages, master pages, assets, mail merge, document
// ---------------------------------------------------------------------------------------------

export const PageSchema = z.object({
  id: IdSchema,
  masterPageId: IdSchema.nullable().optional(),
  objects: z.array(PageObjectSchema),
  guides: z.array(GuideSchema).default([]),
  /**
   * Non-printing panel labels for a folded template (#224), one name per panel in reading order
   * across the page (e.g. `["Inside Flap", "Back Panel", "Front Cover"]`).
   *
   * The editor draws them above the page's top edge on the pasteboard, aligned to the panels the
   * page's vertical fold guides cut; nothing paints them. Deliberately only a list of names: how
   * many panels a page has, and where their edges fall, is a *relation* between these labels and
   * `guides`, and relational rules belong to the reader (`panelLabelPlacements` in `apps/web`), not
   * to this schema. Defaulted to `[]` so every document written before #224 parses unchanged.
   */
  panelLabels: z.array(z.string().min(1)).default([]),
});

export type Page = z.infer<typeof PageSchema>;

export const MasterPageSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  objects: z.array(PageObjectSchema),
  /**
   * Marks the master as a watermark layer (issue #34): a renderer paints its objects behind page
   * content, typically at reduced opacity. Core only validates the flag — the web canvas and PDF
   * exporter own how it is painted.
   */
  watermark: z.boolean().optional(),
});

export type MasterPage = z.infer<typeof MasterPageSchema>;

export const AssetEntrySchema = z.object({
  id: IdSchema.refine((value) => ASSET_ID.test(value), {
    message: "asset id must match /^[A-Za-z0-9_-]+$/ (it becomes a container file name)",
  }),
  filename: z.string().min(1),
  mimeType: z.enum([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/svg+xml",
    "font/ttf",
    "font/otf",
  ]),
  widthPx: z.number().int().positive().optional(),
  heightPx: z.number().int().positive().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase hex sha256"),
});

export type AssetEntry = z.infer<typeof AssetEntrySchema>;

export const MailMergeConfigSchema = z.object({
  headers: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.string())),
  activePreviewRowIndex: z.number().int().min(0).nullable().default(null),
});

export type MailMergeConfig = z.infer<typeof MailMergeConfigSchema>;

export const DocumentSchema = z.object({
  schemaVersion: z.literal(1, {
    error: "unsupported schemaVersion: this build reads .opub version 1 only",
  }),
  id: IdSchema,
  title: z.string(),
  displayUnit: DisplayUnitSchema.default("pt"),
  pageSetup: PageSetupSchema,
  styles: z
    .object({
      paragraph: z.record(z.string(), ParagraphStyleSchema).default({}),
      character: z.record(z.string(), CharacterStyleSchema).default({}),
    })
    .default({ paragraph: {}, character: {} }),
  stories: z.record(z.string(), StorySchema),
  masterPages: z.record(z.string(), MasterPageSchema).default({}),
  pages: z.array(PageSchema).min(1, "a document needs at least one page"),
  assets: z.record(z.string(), AssetEntrySchema).default({}),
  mailMerge: MailMergeConfigSchema.optional(),
});

export type Document = z.infer<typeof DocumentSchema>;

/**
 * The same document before defaults are applied — what fixtures, commands and `.opub` authors write.
 * `Document` is the parsed, fully-populated form; `DocumentInput` is what you hand to the schema.
 */
export type DocumentInput = z.input<typeof DocumentSchema>;

/** A page object as authored (optionally omitting defaulted fields such as `wrap` or `opacity`). */
export type PageObjectInput = z.input<typeof PageObjectSchema>;

/**
 * The shape of a Zod issue as far as error rendering is concerned (Zod 4 nests the per-branch
 * issues of a `z.union` under `errors`, which the message formatter below needs).
 */
interface IssueLike {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
  readonly code: string;
  readonly errors?: ReadonlyArray<ReadonlyArray<IssueLike>>;
}

/**
 * Zod reports a failed `z.union` (here: `PageObjectSchema`, which cannot be a discriminated union
 * because `group` is recursive) as one `invalid_union` issue at the object, hiding every branch's
 * real complaint. Pick the branch that got furthest — the one with the fewest complaints about the
 * `type` discriminant, then the fewest complaints overall — so a bad `starPoints` still reports
 * `pages.0.objects.0.starPoints` instead of a bare "Invalid input".
 */
function closestUnionBranch(
  branches: ReadonlyArray<ReadonlyArray<IssueLike>>,
): ReadonlyArray<IssueLike> {
  const score = (branch: ReadonlyArray<IssueLike>): number => {
    const discriminant = branch.filter(
      (issue) => issue.path[issue.path.length - 1] === "type",
    ).length;
    return discriminant * 1000 + branch.length;
  };
  let best = branches[0] ?? [];
  for (const branch of branches) {
    if (score(branch) < score(best)) best = branch;
  }
  return best;
}

/** Flattens issues (expanding union branches) into `path: message` strings. */
function describeIssues(issues: ReadonlyArray<IssueLike>, into: string[]): void {
  for (const issue of issues) {
    if (issue.code === "invalid_union" && issue.errors !== undefined && issue.errors.length > 0) {
      describeIssues(closestUnionBranch(issue.errors), into);
      continue;
    }
    into.push(`${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`);
  }
}

/**
 * Refuses a raw document whose `group` objects nest deeper than `MAX_GROUP_DEPTH` *before* Zod
 * recurses into them (issue #147): `PageObjectSchema` is a `z.lazy` union, so parsing a 100 000-deep
 * `children` chain would overflow the stack inside the schema rather than produce a readable error.
 * The walk is iterative for the same reason.
 */
function assertGroupDepthWithinLimit(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const root = value as { pages?: unknown; masterPages?: unknown };
  const stack: Array<{ node: unknown; depth: number }> = [];

  const pushObjects = (objects: unknown): void => {
    if (!Array.isArray(objects)) return;
    for (const object of objects) stack.push({ node: object, depth: 1 });
  };
  if (Array.isArray(root.pages)) {
    for (const page of root.pages) {
      if (typeof page === "object" && page !== null) {
        pushObjects((page as { objects?: unknown }).objects);
      }
    }
  }
  if (typeof root.masterPages === "object" && root.masterPages !== null) {
    for (const master of Object.values(root.masterPages)) {
      if (typeof master === "object" && master !== null) {
        pushObjects((master as { objects?: unknown }).objects);
      }
    }
  }

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (typeof node !== "object" || node === null) continue;
    const record = node as { type?: unknown; children?: unknown };
    if (record.type !== "group" || !Array.isArray(record.children)) continue;
    if (depth > MAX_GROUP_DEPTH) {
      throw new Error(
        `Invalid .opub document — group nesting depth exceeds MAX_GROUP_DEPTH (${MAX_GROUP_DEPTH}): a group is nested ${depth} levels deep`,
      );
    }
    for (const child of record.children) stack.push({ node: child, depth: depth + 1 });
  }
}

/** Parses untrusted JSON into a `Document`, or throws a readable error naming the offending path. */
export function parseDocument(value: unknown): Document {
  assertGroupDepthWithinLimit(value);
  const result = DocumentSchema.safeParse(value);
  if (result.success) return result.data;

  const lines: string[] = [];
  describeIssues(result.error.issues as unknown as ReadonlyArray<IssueLike>, lines);
  throw new Error(`Invalid .opub document — ${lines.join("; ")}`);
}
