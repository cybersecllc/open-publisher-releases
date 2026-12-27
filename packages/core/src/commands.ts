/**
 * The typed command engine (docs/ARCHITECTURE.md §5.1, docs/MILESTONES.md M1, issue #5).
 *
 * - `Command` is a discriminated union of plain-JSON commands: no DOM refs, no class instances,
 *   no functions — `JSON.parse(JSON.stringify(cmd))` always executes identically.
 * - Points are the canonical unit; no display unit ever appears in this module.
 * - `applyCommand` is pure: the input document is never mutated; it returns the new document
 *   together with Immer `patches` (redo) and `inversePatches` (undo).
 * - An invalid command (missing page/object/story, linking a frame to itself or to a frame
 *   already in the same chain, impossible geometry, …) throws a `CommandError` with a stable
 *   `code` and leaves the document untouched.
 * - `DocumentStore` coalesces consecutive commands of the same kind targeting the same object
 *   ids within a 300 ms window, so a drag is a single undo step. The clock is injectable
 *   (`options.now`); the engine logic never calls `Date.now()` itself (it is only the default).
 */
import { applyPatches, enablePatches, produceWithPatches } from "immer";
import type { Draft, Patch } from "immer";
import { z } from "zod";
import {
  type AssetEntry,
  type CharacterStyle,
  type Document,
  type DocumentMetadata,
  type DropCapLines,
  type GroupObject,
  type Guide,
  type ImageFrameObject,
  type Link,
  type MasterPage,
  type Page,
  type PageObject,
  type PageObjectInput,
  type PageSetup,
  type Paragraph,
  type Story,
  type TableCell,
  type TableObject,
  type TextFrameObject,
  type TextRun,
  AssetEntrySchema,
  GuideSchema,
  MAX_TABLE_DIMENSION,
  type ParagraphStyle,
  CharacterStyleSchema,
  ImageFrameObjectSchema,
  LinkSchema,
  MasterPageSchema,
  PageObjectSchema,
  PageSchema,
  PageSetupSchema,
  ParagraphSchema,
  ShapeObjectSchema,
  StorySchema,
  ParagraphStyleSchema,
  DropCapLinesSchema,
  DocumentMetadataSchema,
  TableObjectSchema,
  TextFrameObjectSchema,
} from "./schema.js";
import { IMAGE_SCALE_MIN, type ImageFit } from "./image.js";
import {
  BusinessInfoSchema,
  BUSINESS_INFO_KEYS,
  applyBusinessInfo,
  type BusinessInfo,
} from "./businessInfo.js";
import {
  PaletteColorsSchema,
  remapPaletteColor,
  walkPaletteColors,
  type PaletteColors,
} from "./palette.js";

// ---------------------------------------------------------------------------------------------
// Immer's patch plugin (idempotent) — `produceWithPatches`/`applyPatches` require it.
// ---------------------------------------------------------------------------------------------

enablePatches();

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export type CommandKind =
  | "AddPage"
  | "DuplicatePage"
  | "DeletePage"
  | "ReorderPage"
  | "SetPageSetup"
  | "SetDocumentTitle"
  | "SetDocumentMetadata"
  | "AddGuide"
  | "MoveGuide"
  | "RemoveGuide"
  | "AddObjects"
  | "CreateObject"
  | "DeleteObjects"
  | "MoveObjects"
  | "ResizeObject"
  | "SetObjectGeometry"
  | "SetObjectsZOrder"
  | "SetObjectLocked"
  | "GroupObjects"
  | "UngroupObjects"
  | "SetObjectStyle"
  | "SetObjectLink"
  | "SetRunLink"
  | "UpdateText"
  | "SetTableCellText"
  | "AddTableRow"
  | "RemoveTableRow"
  | "AddTableColumn"
  | "RemoveTableColumn"
  | "ResizeTableGrid"
  | "MoveTableRow"
  | "MoveTableColumn"
  | "MergeTableCells"
  | "SplitTableCell"
  | "SetTableAppearance"
  | "SetTableHeaderRows"
  | "SetImageFit"
  | "SetImageCrop"
  | "SetImageAltText"
  | "ReplaceImageAsset"
  | "AddFontAsset"
  | "RemoveFontAsset"
  | "SetParagraphStyleCharacterStyle"
  | "SetParagraphDropCapLines"
  | "UpdateNamedStyle"
  | "CreateStyle"
  | "DeleteStyle"
  | "ApplyNamedStyle"
  | "LinkFrames"
  | "UnlinkFrames"
  | "AssignMasterPage"
  | "CreateMasterPage"
  | "UpdateMasterPage"
  | "DeleteMasterPage"
  | "ApplyBusinessInfo"
  | "SwapPalette";

const COMMAND_KINDS: readonly string[] = [
  "AddPage",
  "DuplicatePage",
  "DeletePage",
  "ReorderPage",
  "SetPageSetup",
  "SetDocumentTitle",
  "SetDocumentMetadata",
  "AddGuide",
  "MoveGuide",
  "RemoveGuide",
  "AddObjects",
  "CreateObject",
  "DeleteObjects",
  "MoveObjects",
  "ResizeObject",
  "SetObjectGeometry",
  "SetObjectsZOrder",
  "SetObjectLocked",
  "GroupObjects",
  "UngroupObjects",
  "SetObjectStyle",
  "SetObjectLink",
  "SetRunLink",
  "UpdateText",
  "SetTableCellText",
  "AddTableRow",
  "RemoveTableRow",
  "AddTableColumn",
  "RemoveTableColumn",
  "ResizeTableGrid",
  "MoveTableRow",
  "MoveTableColumn",
  "MergeTableCells",
  "SplitTableCell",
  "SetTableAppearance",
  "SetTableHeaderRows",
  "SetImageFit",
  "SetImageCrop",
  "SetImageAltText",
  "ReplaceImageAsset",
  "AddFontAsset",
  "RemoveFontAsset",
  "SetParagraphStyleCharacterStyle",
  "SetParagraphDropCapLines",
  "UpdateNamedStyle",
  "CreateStyle",
  "DeleteStyle",
  "ApplyNamedStyle",
  "LinkFrames",
  "UnlinkFrames",
  "AssignMasterPage",
  "CreateMasterPage",
  "UpdateMasterPage",
  "DeleteMasterPage",
  "ApplyBusinessInfo",
  "SwapPalette",
];

/** The page JSON as provided: fields the schema defaults (e.g. `guides`) may be omitted. */
export type PageInput = z.input<typeof PageSchema>;

/** Adds a page, re-validated against the page schema, at `index` (default: appended). */
export interface AddPage {
  type: "AddPage";
  page: PageInput;
  /** Insertion position, `0..pages.length` inclusive; omitted means "append at the end". */
  index?: number;
}

/**
 * Removes a page. Text frames on the deleted page that belong to a linked-frame chain are
 * spliced out: surviving neighbours are re-linked straight across the gap.
 */
export interface DeletePage {
  type: "DeletePage";
  pageId: string;
}

/**
 * Copies a page and inserts the copy directly after it.
 *
 * The copy is fully independent: the page, every object (including nested group children) and every
 * guide get fresh ids, and each story referenced by a text frame is copied too (with fresh story and
 * paragraph ids), so editing text on the duplicate never touches the original. Frame links are
 * remapped inside the copy — a link to a frame that was copied points at the copy, a link to a frame
 * outside the page (another page, or a master page) becomes `null` so the duplicate cannot join the
 * original chain. `masterPageId` is kept: the duplicate still inherits the same master page.
 *
 * Ids are derived deterministically from the source ids (`<id>_copy`, then `<id>_copy2`, …) and
 * checked against every id in the document, so the same command applied to the same document always
 * produces the same result — a command stays plain JSON and patches stay reproducible.
 */
export interface DuplicatePage {
  type: "DuplicatePage";
  pageId: string;
}

/**
 * Moves the page at its current position to `toIndex` (the page's index after the move, counted in
 * the resulting array). Reordering changes page order only — page contents, links and the active
 * page's identity are untouched.
 */
export interface ReorderPage {
  type: "ReorderPage";
  pageId: string;
  /** Destination index in the resulting `pages` array, `0..pages.length - 1`. */
  toIndex: number;
}

/**
 * Shallow-merges a partial `PageSetup` onto `document.pageSetup` (e.g. toggling `facingPages`,
 * updating dimensions, margins, bleed or columns). The merged setup must satisfy `PageSetupSchema`.
 */
export interface SetPageSetup {
  type: "SetPageSetup";
  pageSetup: Partial<PageSetup>;
}

/**
 * Replaces the document title. The title is the document's own name: the toolbar shows it, the
 * window/tab title and the export file names derive from it (#193). It is a command like any other
 * edit, so retitling is one undo step and round-trips through the `.opub` file.
 */
export interface SetDocumentTitle {
  type: "SetDocumentTitle";
  /** The new title. The schema stores a plain string; an empty title is the UI's fallback case. */
  title: string;
}

/**
 * Merges authored document metadata (issue #494): the block the PDF Info dictionary and the
 * catalog's `/Lang` are written from.
 *
 * Only the fields present in `metadata` are written, so a panel that edits one field cannot clobber
 * another. The merged block — or the schema defaults, when the document carries no block yet — is
 * validated through `DocumentMetadataSchema`, which trims every string; an invalid value (a language
 * tag that is not BCP-47-ish, alt text over the cap) is refused with `invalid-command` and leaves
 * the document untouched. The whole block is written as one Immer patch set, so execute-then-undo is
 * the identity even when the block did not exist before.
 */
export interface SetDocumentMetadata {
  type: "SetDocumentMetadata";
  /** The fields to write; omitted fields keep their current (or default) value. */
  metadata: Partial<DocumentMetadata>;
}

/** Adds a ruler guide to a page. Guide ids must be non-empty and unique on that page. */
export interface AddGuide {
  type: "AddGuide";
  pageId: string;
  guide: Guide;
}

/** Moves an existing guide on a page to a new position along its axis, in points. */
export interface MoveGuide {
  type: "MoveGuide";
  pageId: string;
  guideId: string;
  positionPt: number;
}

/** Removes a ruler guide from a page. */
export interface RemoveGuide {
  type: "RemoveGuide";
  pageId: string;
  guideId: string;
}

/**
 * Inserts objects (with any stories or asset entries their frames need) onto a page as one atomic
 * step — the paste/duplicate primitive. Every id must be free on the page; `stories` and `assets`
 * are only added when the document does not already carry that id, so a paste from another document
 * cannot clobber existing content. The asset *bytes* live beside the document (`useAssetStore`).
 */
export interface AddObjects {
  type: "AddObjects";
  pageId: string;
  objects: PageObjectInput[];
  /** Stories referenced by the new text frames, keyed by id (optional for non-text objects). */
  stories?: Record<string, Story>;
  /** Asset metadata referenced by the new image frames, keyed by id. */
  assets?: Record<string, AssetEntry>;
  /** Insertion position, `0..page.objects.length` inclusive; omitted means "on top". */
  index?: number;
}

/** The object kinds `CreateObject` can author (issue #27). */
export type CreatableKind =
  "rect" | "ellipse" | "line" | "arrow" | "polygon" | "star" | "text" | "image" | "table";

/**
 * Creates one page object with sane defaults (issue #27) — the toolbar's shape tools.
 *
 * The caller supplies the id (commands stay plain JSON and therefore replay identically); the
 * engine fills in the kind-specific defaults:
 *
 * | kind    | defaults |
 * | ------- | -------- |
 * | `rect`  | 180 × 120 pt, slate fill, no stroke |
 * | `ellipse` | 180 × 120 pt, slate fill, no stroke |
 * | `line`  | 180 × 0 pt, dark 1 pt stroke, no fill (the schema allows a zero-height line) |
 * | `arrow` | 180 × 0 pt, dark 1 pt stroke, no fill (a line with a head at its end) |
 * | `polygon` | 180 × 120 pt, 6 sides, slate fill, no stroke |
 * | `star`  | 180 × 120 pt, 5 points at ratio 0.5, amber fill |
 * | `text`  | 180 × 120 pt, a fresh story with one paragraph holding `text` (default empty) |
 * | `image` | 180 × 120 pt, `contain` fit; `assetId` is required and must exist |
 * | `table` | 180 × 68 pt, 3 × 3 cells with a 24 pt header row, 1 pt dark border |
 *
 * `x`/`y` default to 0 and `width`/`height` to the kind defaults above. The result is
 * re-validated against the object schema before it is inserted, and a text frame's story is
 * created in the same atomic step (derived id `<objectId>_story`, made unique if necessary).
 */
export interface CreateObject {
  type: "CreateObject";
  pageId: string;
  /** Id for the new object; must be free on the page. */
  id: string;
  kind: CreatableKind;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Optional layer name; omitted means the schema's anonymous object. */
  name?: string;
  /** Initial text for a `text` frame (default: one empty paragraph). */
  text?: string;
  /** Existing asset an `image` frame displays — required for `image`. */
  assetId?: string;
  /**
   * Asset metadata to insert in the same atomic step as an `image` frame. The editor's insert-
   * image tool picks a file and has its `AssetEntry` before the document knows it; the bytes stay
   * in the side-car (`useAssetStore`). When the id is already declared the existing entry wins.
   */
  asset?: AssetEntry;
  /** Insertion position, `0..page.objects.length` inclusive; omitted means "on top". */
  index?: number;
}

/**
 * Removes top-level or group-child objects from a page. Text frames spliced out of a linked chain
 * are rejoined: surviving neighbours point straight at each other, exactly as `DeletePage` does.
 * A locked object (directly, or inside a locked group) is refused with `object-locked`.
 */
export interface DeleteObjects {
  type: "DeleteObjects";
  pageId: string;
  objectIds: string[];
}

export interface MoveObject {
  id: string;
  /** New absolute position in points (relative to the group for group children). */
  x: number;
  y: number;
}

/** Moves one or more objects on a page to new absolute positions in points. */
export interface MoveObjects {
  type: "MoveObjects";
  pageId: string;
  objects: MoveObject[];
}

/** Resizes one object. Text, image and table objects need positive dimensions (≥ 1 pt). */
export interface ResizeObject {
  type: "ResizeObject";
  pageId: string;
  objectId: string;
  width: number;
  height: number;
}

/**
 * One object's new geometry. Omitted fields keep their current value; at least one must be given.
 * `x`/`y`/`width`/`height` are points, `rotationDeg` is clockwise degrees about the box centre.
 */
export interface GeometryPatch {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotationDeg?: number;
}

/**
 * Sets the geometry (`x`, `y`, `width`, `height`, `rotationDeg`) of one or more objects on a page
 * *atomically*: the whole set is one undo step, which is what a resize or rotate gesture needs
 * (moving a corner changes both the origin and the size). Every merged object must still satisfy
 * the object schema.
 */
export interface SetObjectGeometry {
  type: "SetObjectGeometry";
  pageId: string;
  objects: GeometryPatch[];
}

/** Which end of the stacking order a selection moves to, or one step along it. */
export type ZOrderOperation = "front" | "back" | "forward" | "backward";

/**
 * Re-stacks top-level objects on a page (issue #27). `front`/`back` move the whole selection to
 * the end/start of the paint order preserving its own relative order; `forward`/`backward` move
 * each selected object one step past an unselected neighbour, so a selection passes through the
 * stack as a block. Ids inside a group are resolved to their top-level group. Locked objects are
 * refused (`object-locked`), and a request that changes nothing is a valid no-op.
 */
export interface SetObjectsZOrder {
  type: "SetObjectsZOrder";
  pageId: string;
  objectIds: string[];
  operation: ZOrderOperation;
}

/**
 * Locks or unlocks objects (issue #27). Any object, including a nested group child, may be
 * addressed — the Layers panel toggles one row at a time. Works on already-locked objects: this
 * command is how they are unlocked.
 */
export interface SetObjectLocked {
  type: "SetObjectLocked";
  pageId: string;
  objectIds: string[];
  locked: boolean;
}

/**
 * Groups sibling objects (issue #27). Every id must resolve to a sibling in the same object list
 * (top-level, or the children of one group); at least two are required, and a locked member is
 * refused.
 *
 * The group's box is the union of its members' rotated bounds and its children keep their
 * absolute page geometry: the engine subtracts the group's origin from each child, so grouping
 * never moves anything. The group is inserted where the topmost member sat, so stacking is
 * preserved. `groupId` may be supplied (deterministic ids for tests); otherwise `<firstId>_group`
 * is derived, made unique against every id on the page.
 */
export interface GroupObjects {
  type: "GroupObjects";
  pageId: string;
  objectIds: string[];
  groupId?: string;
  name?: string;
}

/**
 * Ungroups one or more groups (issue #27), nested ones included. Children are re-parented into the
 * group's own list at the group's index with absolute geometry restored: each child's centre is
 * transformed by the group's rotation, the group's origin is added back, and the group's rotation
 * is folded into the child. Group opacity/visibility propagate so the page looks unchanged.
 * Children stay in their original relative order; a locked group is refused.
 */
export interface UngroupObjects {
  type: "UngroupObjects";
  pageId: string;
  groupIds: string[];
}

/**
 * Shallow-merges a partial style (`opacity`, `visible`, `locked`, `rotationDeg`, fills, strokes,
 * `wrap`, `maskShape`, `flipX`/`flipY`, …) onto one object. The merged object must still satisfy
 * the object schema; `id` and `type` may not be set. `maskShape` and the flip flags need no extra
 * whitelist entry: the styleable set is derived from the Zod schema, so an image frame or a shape
 * accepts them the day the schema field exists. Flipping is therefore one undoable command per
 * axis, and the flip is a *style* field, not geometry: it never changes `x`/`y`/`width`/`height`
 * (see `placeObjectPoint` in `flip.ts`).
 */
export interface SetObjectStyle {
  type: "SetObjectStyle";
  pageId: string;
  objectId: string;
  style: Record<string, unknown>;
}

/**
 * Replaces the full content of a story. A story is shared by every text frame in its chain, so
 * this changes exactly one story object — frames are never touched.
 */
export interface UpdateText {
  type: "UpdateText";
  storyId: string;
  paragraphs: Paragraph[];
}

/**
 * Sets or clears the hyperlink on one object's frame (#487).
 *
 * A `{ kind: "page", pageId }` link is *not* checked against the page list here: whether that page
 * exists is a cross-object rule, so `validateDocument` reports a dangling target
 * (`dangling-link-target`) rather than the command refusing the write. `link: null` deletes the key
 * instead of writing `undefined`, so a cleared object serialises exactly like one that never had a
 * link and undo restores the previous link byte-for-byte.
 *
 * Like every appearance change, a locked object (or one inside a locked group) refuses the link.
 */
export interface SetObjectLink {
  type: "SetObjectLink";
  pageId: string;
  objectId: string;
  /** The new link, or `null` to clear it. */
  link: Link | null;
}

/**
 * Sets or clears the hyperlink over a character range of one story (#487).
 *
 * `start16`/`end16` are UTF-16 offsets into the story text (paragraphs joined by newlines) — the
 * same units a textarea selection and the inline editor report. Runs are split at the range's
 * boundaries, so a link over half a word leaves the characters before and after untouched; the
 * split is `applyRunLink`'s job, and it is the pure helper the UI's read-only display also uses.
 *
 * A collapsed range links nothing and is refused (`invalid-command`) rather than silently
 * widening: a caret has no characters to make clickable.
 */
export interface SetRunLink {
  type: "SetRunLink";
  storyId: string;
  /** Inclusive UTF-16 offset of the first linked character. */
  start16: number;
  /** Exclusive UTF-16 offset just past the last linked character; must be `> start16`. */
  end16: number;
  /** The new link, or `null` to clear it from every run the range covers. */
  link: Link | null;
}

/**
 * Edits one table cell's text (issue #168, slice 2). A cell is a single line: a line break is
 * rejected rather than silently dropped, because the layout engine measures a cell as one run.
 * Assigning the text a cell already holds changes nothing and yields no patches.
 */
export interface SetTableCellText {
  type: "SetTableCellText";
  pageId: string;
  objectId: string;
  /** 0-based row inside the table grid. */
  row: number;
  /** 0-based column inside the table grid. */
  column: number;
  /** The cell's new text; may be empty, must not contain `\n` or `\r`. */
  text: string;
}

/**
 * Inserts a row into a table (issue #168, slice 3).
 *
 * The row is a grid slot, so inserting it keeps the three descriptions of the grid in step: `rows`,
 * `rowHeightsPt` and one row of `cells`. The new cells are empty and the table's `height` becomes
 * the sum of the row tracks (a table's box follows its tracks — that is what the canvas paints and
 * the PDF exporter fills). `index` addresses the slot, `0..rows` inclusive, so `rows` appends; it
 * defaults to appending. `sizePt` defaults to the average of the existing row heights, the same
 * rule the Insert-table command uses for a fresh grid.
 */
export interface AddTableRow {
  type: "AddTableRow";
  pageId: string;
  objectId: string;
  /** Insertion slot, `0..rows` inclusive; omitted means "append". */
  index?: number;
  /** New row height in points; must be `> 0`. Omitted means the table's average row height. */
  sizePt?: number;
}

/** Removes one row (its track and its cells). A table always keeps at least one row. */
export interface RemoveTableRow {
  type: "RemoveTableRow";
  pageId: string;
  objectId: string;
  /** 0-based row to remove, `0..rows - 1`. */
  index: number;
}

/**
 * Inserts a column into a table (issue #168, slice 3): one new `colWidthsPt` entry plus one new
 * cell in every row, `cols` incremented and `width` recomputed from the tracks. Same index and
 * size rules as {@link AddTableRow}, on the other axis.
 */
export interface AddTableColumn {
  type: "AddTableColumn";
  pageId: string;
  objectId: string;
  /** Insertion slot, `0..cols` inclusive; omitted means "append". */
  index?: number;
  /** New column width in points; must be `> 0`. Omitted means the table's average column width. */
  sizePt?: number;
}

/** Removes one column (its track and its cell in every row). A table always keeps one column. */
export interface RemoveTableColumn {
  type: "RemoveTableColumn";
  pageId: string;
  objectId: string;
  /** 0-based column to remove, `0..cols - 1`. */
  index: number;
}

/**
 * Resizes a table's grid to `rows` × `cols` (issue #168, slice 4).
 *
 * The grid is described three times — the declared counts, the track arrays and the cell matrix —
 * so a resize rebuilds all three in one edit: kept cells stay in their top-left position, new
 * cells are blank, dropped tracks and cells go away, and the table's box becomes the track sums
 * again (`width`/`height` follow `colWidthsPt`/`rowHeightsPt`, which is what the canvas paints and
 * the exporter fills). New tracks take the average of the tracks being resized, the same default
 * rule {@link AddTableRow} uses. Shrinking therefore keeps the top-left block and discards the
 * bottom rows and right-hand columns; there is no per-edge control in v1.
 *
 * Resizing to the size the table already has is a no-op that yields no patches, so a spinner that
 * lands on its own value never records an empty undo step.
 */
export interface ResizeTableGrid {
  type: "ResizeTableGrid";
  pageId: string;
  objectId: string;
  /** New row count, `1..MAX_TABLE_DIMENSION`. */
  rows: number;
  /** New column count, `1..MAX_TABLE_DIMENSION`. */
  cols: number;
}

/**
 * Moves an existing row to a new position (issue #168), row and track together: the cell row at
 * `fromIndex` and its `rowHeightsPt` entry travel as one, so the declared counts, both track arrays
 * and the cell matrix never disagree, and `rows`/`cols`/the box do not change. `toIndex` is the
 * destination slot after the row is lifted out (the same convention as drag-and-drop reordering), so
 * moving the last row to `0` shifts the others down. Both indexes must address an existing row.
 * Moving a row onto itself is a no-op that yields no patches.
 */
export interface MoveTableRow {
  type: "MoveTableRow";
  pageId: string;
  objectId: string;
  /** 0-based row to move, `0..rows - 1`. */
  fromIndex: number;
  /** Destination row slot, `0..rows - 1`. */
  toIndex: number;
}

/** Moves an existing column to a new position: its `colWidthsPt` track and its cell in every row. */
export interface MoveTableColumn {
  type: "MoveTableColumn";
  pageId: string;
  objectId: string;
  /** 0-based column to move, `0..cols - 1`. */
  fromIndex: number;
  /** Destination column slot, `0..cols - 1`. */
  toIndex: number;
}

/**
 * Merges a rectangular block of cells into its top-left anchor (issue #168).
 *
 * The anchor cell's visible text becomes the runs of the covered cells, in reading order, joined by
 * a single space (empty runs contribute nothing); the block's extent is recorded on the anchor as
 * a `span`, and the anchor keeps its own pre-merge text in `span.anchorText` so {@link SplitTableCell}
 * can restore it. The covered cells keep their content untouched — they are simply not painted once
 * the anchor spans them — so merge-then-split is lossless. `span` must cover more than one cell and
 * fit inside the grid, and the block may not overlap another merged cell.
 */
export interface MergeTableCells {
  type: "MergeTableCells";
  pageId: string;
  objectId: string;
  /** Top-left cell of the block. */
  anchor: { row: number; column: number };
  /** Covered block size including the anchor cell, each `1..MAX_TABLE_DIMENSION`. */
  span: { rows: number; cols: number };
}

/**
 * Splits a merged cell (issue #168): clears its `span` and restores the anchor's own text. The
 * covered cells were never rewritten, so the grid returns to exactly what it was before the merge.
 * Fails with `invalid-cell` when the cell is not an anchor.
 */
export interface SplitTableCell {
  type: "SplitTableCell";
  pageId: string;
  objectId: string;
  /** 0-based row of the merged anchor cell. */
  row: number;
  /** 0-based column of the merged anchor cell. */
  column: number;
}

/**
 * Sets a table's appearance (issue #469): cell padding, border colour/width and the header /
 * alternating-row fills.
 *
 * Every field is optional and only the fields present are written, so a panel can send one control
 * at a time. The merged object is validated against `TableObjectSchema` and the *parsed* values are
 * what land in the document — the same discipline as `SetObjectStyle`, whose table whitelist would
 * accept these fields too; this command exists so the appearance edit is one intent-named, typed
 * step with its own doc comment rather than a bag of raw strings.
 *
 * `cellPaddingPt` defaults to `DEFAULT_TABLE_CELL_PADDING_PT` in the schema and is clamped by
 * `@opub/layout` to half a cell, so an inset can never push a cell's text outside its box. A value
 * that matches the current one yields no patches (apply-then-undo stays the identity). `borderColor`
 * is never `null`: turn the grid rules off with `borderWidthPt: 0`.
 */
export interface SetTableAppearance {
  type: "SetTableAppearance";
  pageId: string;
  objectId: string;
  /** Cell inset on all four sides, in points; `>= 0`. */
  cellPaddingPt?: number;
  /** Grid rule colour, `#RRGGBB` or `#RRGGBBAA`. */
  borderColor?: string;
  /** Grid rule width in points; `0` paints no rules. */
  borderWidthPt?: number;
  /** Fill for row 0; `null` clears it. */
  headerRowFill?: string | null;
  /** Fill for odd rows (`1`, `3`, …); `null` clears it. */
  alternatingRowFill?: string | null;
}

/**
 * Sets how many leading table rows are header rows (#637), `0..rows`. The count drives accessible
 * PDF tagging only: those rows emit `/TH` cells with `/Scope /Column` inside `/THead`, and the
 * remaining rows emit `/TD` inside `/TBody`; `0` keeps the historical `/Table` → `/TR` → `/TD`
 * shape. A value the table already holds yields no patches, so apply-then-undo is the identity.
 */
export interface SetTableHeaderRows {
  type: "SetTableHeaderRows";
  pageId: string;
  objectId: string;
  /** Leading rows to tag as header rows, a whole number in `0..rows`. */
  headerRows: number;
}

/**
 * Sets an image frame's fit mode and, optionally, its zoom. `scale` must be `>= 1` and only affects
 * a `cover` fit; `contain` and `stretch` render exactly as if it were `1`. The target object must
 * be an image frame.
 */
export interface SetImageFit {
  type: "SetImageFit";
  pageId: string;
  objectId: string;
  fit: ImageFit;
  /** Zoom on top of a cover fit, `>= 1`; omitted leaves the current scale unchanged. */
  scale?: number;
}

/** Sets the normalised crop pan of an image frame; both offsets must lie in `-1..1`. */
export interface SetImageCrop {
  type: "SetImageCrop";
  pageId: string;
  objectId: string;
  cropOffsetX: number;
  cropOffsetY: number;
}

/**
 * Sets the alternative text of an image frame (issue #494) — what a screen reader announces and
 * what the exporter writes as the figure's `/Alt`.
 *
 * `null` (or a string that is empty after trimming) removes the field entirely, which is the same
 * absence every pre-#494 frame has; a document is never left with `altText: ""`. Text over the
 * schema's 2000-character cap is refused with `invalid-image` rather than silently truncated.
 */
export interface SetImageAltText {
  type: "SetImageAltText";
  pageId: string;
  objectId: string;
  altText: string | null;
}

/**
 * Swaps an image frame onto a new asset without touching its geometry, fit or crop, and registers
 * the asset's metadata in `document.assets`. Asset bytes live outside the document (the asset
 * side-car, `.opub` `assets/` entry); this command only records the metadata and points the frame
 * at it.
 */
export interface ReplaceImageAsset {
  type: "ReplaceImageAsset";
  pageId: string;
  objectId: string;
  asset: AssetEntry;
  /**
   * Resets fit, crop and zoom for the new photo: `cover`, offsets centred, `scale: 1` (#273).
   *
   * A photo dropped onto an existing frame is a different picture with its own subject; carrying
   * the old photo's pan onto it frames the wrong part of the new image. Omitted (the Inspector's
   * replace, the context menu) keeps the current framing, which is what swapping a cropped asset
   * for its higher-resolution version needs. Everything the reset writes is in the same Immer
   * patch set, so one undo restores the previous asset *and* the crop it was framed with.
   */
  refit?: boolean;
}

/**
 * Declares an embedded font in `document.assets` (issue #477, M8.1 custom local font import).
 *
 * The document only ever carries the *metadata* — file name, mime type and the sha256 of the
 * binary — exactly like an image asset; the bytes live in the asset side-car and travel inside the
 * `.opub` under `assets/<id>.<ttf|otf>`. Nothing here measures or parses a font: the caller
 * (`apps/web/src/io/fontAsset.ts`) validated the bytes and registered the face in the
 * `FontRegistry` the layout engine measures with, so the canvas and the PDF exporter read the same
 * bytes this entry names.
 *
 * Only `font/ttf` and `font/otf` are accepted, so this path can never smuggle an image (or an
 * arbitrary file) into the document's font list. An id that is already declared is refused instead
 * of silently overwriting the existing entry's digest.
 */
export interface AddFontAsset {
  type: "AddFontAsset";
  asset: AssetEntry;
}

/**
 * Removes an embedded font's declaration from `document.assets` (issue #477).
 *
 * Only font assets can be removed here — an image asset referenced by a frame is `DeleteObjects`'
 * business — and a font that text still names must be un-assigned first: `applyCommand` cannot see
 * the bytes, so the *family* check lives with the caller that parsed them
 * (`fontFamilyInUse` in `apps/web/src/io/fontAsset.ts`). Undo restores the declaration, which is
 * enough for the bytes: the side-car keeps them and the next save writes them again.
 */
export interface RemoveFontAsset {
  type: "RemoveFontAsset";
  assetId: string;
}

/**
 * Points a paragraph style at a named character style (issue #51), or clears the association with
 * `null`. Both ids must exist; the character style may gain/lose fields later and every run using
 * the paragraph style re-resolves accordingly.
 */
export interface SetParagraphStyleCharacterStyle {
  type: "SetParagraphStyleCharacterStyle";
  paragraphStyleId: string;
  /** Character style id in `styles.character`, or `null` to clear the association. */
  characterStyleId: string | null;
}

/**
 * Sets or clears the editorial drop cap on one paragraph (#265).
 *
 * `lines` is the author's intent — how many line heights the opening glyph spans — and is
 * constrained to the schema's `0 | 2 | 3 | 4`. `0` deletes the key rather than writing a zero, so
 * the paragraph is byte-identical to one that never had a drop cap and undo restores it exactly.
 * Nothing here measures: `packages/layout` turns `lines` into glyph size, indent and box height.
 */
export interface SetParagraphDropCapLines {
  type: "SetParagraphDropCapLines";
  storyId: string;
  paragraphId: string;
  /** `0` clears the drop cap; `2`, `3` or `4` span that many line heights. */
  lines: DropCapLines;
}

/** Which named-style map `UpdateNamedStyle` targets (mirrors `Document.styles`). */
export type NamedStyleKind = "paragraph" | "character";

/**
 * Shallow-merges a partial style onto a named paragraph or character style. `id` may not be
 * changed (it is the map key) and unknown fields are rejected; the merged style is re-validated
 * against its schema before the document is touched. Editing a style changes how every
 * paragraph/run referencing it resolves — no run objects are rewritten.
 */
export interface UpdateNamedStyle {
  type: "UpdateNamedStyle";
  styleKind: NamedStyleKind;
  styleId: string;
  /** Fields to merge; `name`, character formatting, `characterStyleId`, … */
  style: Record<string, unknown>;
}

/**
 * Creates a named paragraph or character style (issue #51). `style` is the complete style,
 * including `id` and `name`; it is re-validated against the matching schema like
 * `UpdateNamedStyle`. The id must be free, and a paragraph style's `characterStyleId` must resolve
 * — creating a style never introduces a dangling reference.
 */
export interface CreateStyle {
  type: "CreateStyle";
  styleKind: NamedStyleKind;
  style: Record<string, unknown>;
}

/**
 * Deletes a named style (issue #51). Deleting a style that is still referenced — by a run's
 * `styleId`, a paragraph's `styleId`, or a paragraph style's `characterStyleId` — is refused with
 * `style-in-use`, so deletion can never leave the document with a dangling reference.
 */
export interface DeleteStyle {
  type: "DeleteStyle";
  styleKind: NamedStyleKind;
  styleId: string;
}

/**
 * Applies a named style to existing paragraphs or runs (issue #51) — the third leg of the
 * create/update/delete triad. A paragraph style is assigned to `paragraph.styleId`; a character
 * style is assigned to `run.styleId` for the selected runs. Nothing is copied into the paragraph:
 * `resolveRunStyle` re-derives formatting from the style, so editing the style later updates
 * every dependent paragraph.
 *
 * `styleId: null` clears the reference (the delete-not-set-undefined dance below keeps undo
 * byte-exact for documents that never had the key).
 *
 * Selections are all-or-nothing: an empty or duplicate selection refuses the whole command,
 * leaving the document and history untouched. Paragraphs are named by their stable `id` (never a
 * position, which shifts as text is edited); runs have no ids, so they are named by their index
 * inside each selected paragraph, and such an index must exist in *every* selected paragraph so a
 * caller cannot half-apply a run selection.
 */
export interface ApplyNamedStyle {
  type: "ApplyNamedStyle";
  styleKind: NamedStyleKind;
  storyId: string;
  /** Paragraph ids in `storyId`; non-empty, unique, each must exist. */
  paragraphIds: string[];
  /**
   * Character styles only: 0-based run indices inside each selected paragraph. Omitted means
   * every run of each paragraph. Refused (`invalid-command`) for paragraph styles.
   */
  runIndices?: number[];
  /** Style id in the matching `styles` map, or `null` to clear the reference. */
  styleId: string | null;
}

/**
 * Links `fromFrameId` to `toFrameId` so text flows from the former into the latter.
 * `fromFrameId` must be the end of its chain (no next frame) and `toFrameId` the start of its
 * chain (no previous frame); linking to the same frame or to a frame already in the same chain
 * is rejected.
 */
export interface LinkFrames {
  type: "LinkFrames";
  fromFrameId: string;
  toFrameId: string;
}

/** Severs the link from `frameId` to its next frame (both pointers are reset to `null`). */
export interface UnlinkFrames {
  type: "UnlinkFrames";
  frameId: string;
}

/**
 * Assigns a master page to one page (issue #34), or clears the assignment with `null`.
 *
 * The master must exist in `document.masterPages`; an unknown id is refused with a
 * `missing-master-page` error and the document is left untouched. The command never edits the
 * master's objects — every page that names it is painted from the same master, so an edit there is
 * visible on each of them at layout time.
 */
export interface AssignMasterPage {
  type: "AssignMasterPage";
  pageId: string;
  /** Master page id in `document.masterPages`, or `null` to remove the page's master. */
  masterPageId: string | null;
}

/** The master page JSON as provided: `watermark` may be omitted (it defaults to absent). */
export type MasterPageInput = z.input<typeof MasterPageSchema>;

/**
 * Creates a master page (issue #197). The JSON is re-validated against `MasterPageSchema`, so a
 * nameless master, a bad watermark flag or a malformed object is refused before anything is
 * written.
 *
 * The id must be free: an existing master page id is refused with `master-page-exists`, and the
 * master's objects (group children included) must not reuse an object id that already exists on
 * any page or master — linked-frame lookup is by id across the whole document, so a shared id would
 * make two objects indistinguishable (`object-exists`). Text frames must name an existing story and
 * image frames an existing asset (`missing-story` / `missing-asset`), so the resulting document
 * satisfies `validateDocument`.
 *
 * Creating a master page is one undo step of its own (it never coalesces).
 */
export interface CreateMasterPage {
  type: "CreateMasterPage";
  masterPage: MasterPageInput;
}

/**
 * Renames a master page and/or toggles its watermark flag (issue #197).
 *
 * `patch` carries only `{ name, watermark }`: the id is the map key and the objects are edited by
 * the object commands, so neither is writable here. The partial patch is merged onto the stored
 * master and the result must satisfy `MasterPageSchema`, mirroring `UpdateNamedStyle`. Renaming one
 * master page coalesces with a following rename of the same master within the coalescing window, so
 * a renaming burst stays one undo step; switching masters starts a new one.
 */
export interface UpdateMasterPage {
  type: "UpdateMasterPage";
  masterPageId: string;
  patch: { name?: string; watermark?: boolean };
}

/**
 * Deletes a master page (issue #197).
 *
 * Refuses with `master-page-in-use` while any page still assigns it, naming those pages, exactly
 * like `DeleteStyle` refuses a referenced style: removing the master would leave a dangling
 * `masterPageId`, which `validateDocument` reports as `missing-master-page`. Callers clear the
 * assignments first (`AssignMasterPage` with `null`), which keeps every intermediate document
 * valid and each step independently undoable. The key is deleted rather than set to `undefined`,
 * so the inverse patch is an `add` and undo restores the document byte-exactly.
 *
 * Deleting a master page is one undo step of its own (it never coalesces).
 */
export interface DeleteMasterPage {
  type: "DeleteMasterPage";
  masterPageId: string;
}

/**
 * Fills a document's Business Information placeholders (issue #260): `{{organization}}`,
 * `{{tagline}}`, `{{address}}`, `{{phone}}`, `{{email}}` and `{{website}}`.
 *
 * The command is the undoable half of `applyBusinessInfo` (see `businessInfo.ts`); it reuses that
 * function rather than re-implementing substitution, so the pure API and the history agree on what
 * a placeholder is and what "resolved" means.
 *
 * All-or-nothing: when at least one placeholder has no value the command fails with
 * `unresolved-placeholders` — `details` lists the keys in profile (settings-form) order, and the message names
 * them so a panel can say exactly which fields to fill in. A profile with no values at all is a
 * no-op rather than a failure: nothing is saved, so a template keeps its authored sample text.
 * The document's mail-merge fields that are not business keys are left untouched.
 *
 * Applying a profile is one undo step of its own (it never coalesces).
 */
export interface ApplyBusinessInfoCommand {
  type: "ApplyBusinessInfo";
  info: BusinessInfo;
}

/**
 * Remaps a document's colours from one palette to another (issue #208, one-click Color Theme swap).
 *
 * The matching rule and the exact set of fields it owns live in `palette.ts` (module comment); in
 * short: a colour is rewritten only when it is exactly one of `source`'s five role colours
 * (`#RRGGBB`, case-insensitive, alpha suffix preserved), and everything else — geometry, text,
 * structure, non-palette colours, white paper — is untouched. Named-style colour fields are the
 * same fields `resolveRunStyle` reads, so the cascade order never changes.
 *
 * The whole document is remapped in one command, so the swap is exactly one undo step. The command
 * carries its palette pair rather than a palette id: palettes are UI-side data
 * (`apps/web/src/styles/palettes.ts`) and the engine stays free of them.
 */
export interface SwapPalette {
  type: "SwapPalette";
  source: PaletteColors;
  target: PaletteColors;
}

export type Command =
  | AddPage
  | DuplicatePage
  | DeletePage
  | ReorderPage
  | SetPageSetup
  | SetDocumentTitle
  | SetDocumentMetadata
  | AddGuide
  | MoveGuide
  | RemoveGuide
  | AddObjects
  | CreateObject
  | DeleteObjects
  | MoveObjects
  | ResizeObject
  | SetObjectGeometry
  | SetObjectsZOrder
  | SetObjectLocked
  | GroupObjects
  | UngroupObjects
  | SetObjectStyle
  | SetObjectLink
  | SetRunLink
  | UpdateText
  | SetImageFit
  | SetImageCrop
  | SetImageAltText
  | ReplaceImageAsset
  | AddFontAsset
  | RemoveFontAsset
  | SetParagraphStyleCharacterStyle
  | SetParagraphDropCapLines
  | UpdateNamedStyle
  | CreateStyle
  | DeleteStyle
  | ApplyNamedStyle
  | LinkFrames
  | UnlinkFrames
  | AssignMasterPage
  | CreateMasterPage
  | UpdateMasterPage
  | DeleteMasterPage
  | ApplyBusinessInfoCommand
  | SwapPalette
  | SetTableCellText
  | AddTableRow
  | RemoveTableRow
  | AddTableColumn
  | RemoveTableColumn
  | ResizeTableGrid
  | MoveTableRow
  | MoveTableColumn
  | MergeTableCells
  | SplitTableCell
  | SetTableAppearance
  | SetTableHeaderRows;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type CommandErrorCode =
  | "unknown-command"
  | "invalid-command"
  | "invalid-page"
  | "invalid-object"
  | "invalid-story"
  | "invalid-asset"
  | "object-exists"
  | "invalid-paragraphs"
  | "invalid-geometry"
  | "invalid-style"
  | "missing-page"
  | "missing-object"
  | "object-locked"
  | "invalid-group"
  | "missing-story"
  | "missing-paragraph"
  | "missing-asset"
  | "asset-exists"
  | "not-image-frame"
  | "invalid-image"
  | "invalid-table"
  | "invalid-cell"
  | "missing-style"
  | "style-exists"
  | "style-in-use"
  | "page-exists"
  | "last-page"
  | "not-text-frame"
  | "not-chain-tail"
  | "not-chain-head"
  | "self-link"
  | "same-chain"
  | "no-link-to-unlink"
  | "missing-master-page"
  | "invalid-master-page"
  | "master-page-exists"
  | "master-page-in-use"
  | "unresolved-placeholders";

/** Thrown for any command that cannot be applied; the document is left untouched. */
export class CommandError extends Error {
  readonly code: CommandErrorCode;
  /** Structured detail the UI can act on — the unresolved placeholder keys, when there are any. */
  readonly details: readonly string[] | undefined;

  constructor(code: CommandErrorCode, message: string, details?: readonly string[]) {
    super(message);
    this.name = "CommandError";
    this.code = code;
    this.details = details;
  }
}

function fail(code: CommandErrorCode, message: string, details?: readonly string[]): never {
  throw new CommandError(code, message, details);
}

// ---------------------------------------------------------------------------------------------
// Guards and lookups
// ---------------------------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True when `value` is one of the discriminated `Command` kinds (runtime JSON guard). */
function isCommand(value: unknown): value is Command {
  return (
    isPlainObject(value) && typeof value.type === "string" && COMMAND_KINDS.includes(value.type)
  );
}

/** Finds an object by id, descending into groups (children keep their own coordinates). */
function findObject(objects: PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id) return object;
    if (object.type === "group") {
      const child = findObject(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

function collectTextFrames(objects: PageObject[], into: Map<string, TextFrameObject>): void {
  for (const object of objects) {
    if (object.type === "text") into.set(object.id, object);
    else if (object.type === "group") collectTextFrames(object.children, into);
  }
}

/** Collects the id of every object in `objects` and, recursively, of every group child. */
function collectObjectIds(objects: readonly PageObject[], into: Set<string>): void {
  for (const object of objects) {
    into.add(object.id);
    if (object.type === "group") collectObjectIds(object.children, into);
  }
}

/** Collects the asset id of every image frame in `objects`, descending into groups. */
function collectAssetIds(objects: readonly PageObject[], into: Set<string>): void {
  for (const object of objects) {
    if (object.type === "image") into.add(object.assetId);
    else if (object.type === "group") collectAssetIds(object.children, into);
  }
}

/** Collects the text frames inside one object (itself, or a group's children). */
function collectFramesIn(object: PageObject, into: Map<string, TextFrameObject>): void {
  if (object.type === "text") into.set(object.id, object);
  else if (object.type === "group") collectTextFrames(object.children, into);
}

/**
 * The group ancestors of `id` in `objects`, outermost first, or `null` when `id` is absent.
 * Only groups can contain objects, so this is the chain a lock check has to walk.
 */
function ancestorGroups(
  objects: readonly PageObject[],
  id: string,
  trail: GroupObject[] = [],
): GroupObject[] | null {
  for (const object of objects) {
    if (object.id === id) return trail;
    if (object.type === "group") {
      const found = ancestorGroups(object.children, id, [...trail, object]);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Fails with `object-locked` when `object` may not be modified (issue #27).
 *
 * A lock applies to the whole subtree: an unlocked child inside a locked group is refused exactly
 * like a directly locked object, for every command that changes it (delete, move, resize,
 * geometry, style, z-order, group and ungroup).
 */
function assertUnlocked(
  objects: readonly PageObject[],
  object: PageObject,
  commandName: string,
  action: string,
): void {
  if (object.locked) {
    fail(
      "object-locked",
      `${commandName}: object "${object.id}" is locked and cannot ${action} (unlock it first)`,
    );
  }
  const lockedGroup = ancestorGroups(objects, object.id)?.find((group) => group.locked);
  if (lockedGroup !== undefined) {
    fail(
      "object-locked",
      `${commandName}: object "${object.id}" is inside locked group "${lockedGroup.id}" and cannot ${action} (unlock the group first)`,
    );
  }
}

/** The axis-aligned page bounds of an object, accounting for its rotation about its centre. */
function objectAabb(object: PageObject): { x: number; y: number; width: number; height: number } {
  if (object.rotationDeg === 0) {
    return { x: object.x, y: object.y, width: object.width, height: object.height };
  }
  const radians = (object.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const centreX = object.x + object.width / 2;
  const centreY = object.y + object.height / 2;
  const corners: readonly (readonly [number, number])[] = [
    [object.x, object.y],
    [object.x + object.width, object.y],
    [object.x + object.width, object.y + object.height],
    [object.x, object.y + object.height],
  ];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of corners) {
    const dx = x - centreX;
    const dy = y - centreY;
    const rotatedX = centreX + dx * cos - dy * sin;
    const rotatedY = centreY + dx * sin + dy * cos;
    minX = Math.min(minX, rotatedX);
    minY = Math.min(minY, rotatedY);
    maxX = Math.max(maxX, rotatedX);
    maxY = Math.max(maxY, rotatedY);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** The array that directly holds the object with `id` (the page's list or a group's children). */
function containerOf(objects: PageObject[], id: string): PageObject[] | null {
  if (objects.some((object) => object.id === id)) return objects;
  for (const object of objects) {
    if (object.type !== "group") continue;
    const found = containerOf(object.children, id);
    if (found !== null) return found;
  }
  return null;
}

/** The top-level object that owns `id` (itself, or the outermost group it lives in). */
function topLevelObject(objects: PageObject[], id: string): PageObject | undefined {
  const contains = (object: PageObject): boolean =>
    object.id === id ||
    (object.type === "group" && object.children.some((child) => contains(child)));
  return objects.find((object) => contains(object));
}

/** `<base>`, then `<base>2`, `<base>3`, … — the first id not already in `used`. */
function uniqueId(used: Set<string>, base: string): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let counter = 2;
  let candidate = `${base}${counter}`;
  while (used.has(candidate)) {
    counter += 1;
    candidate = `${base}${counter}`;
  }
  used.add(candidate);
  return candidate;
}

/** Removes the object with `id` from `objects` or any nested group; true when it was found. */
function removeObjectById(objects: PageObject[], id: string): boolean {
  const index = objects.findIndex((object) => object.id === id);
  if (index !== -1) {
    objects.splice(index, 1);
    return true;
  }
  for (const object of objects) {
    if (object.type === "group" && removeObjectById(object.children, id)) return true;
  }
  return false;
}

/** Every text frame in `objects`, groups descended, as live references to the objects themselves. */
function collectFrames(objects: PageObject[]): TextFrameObject[] {
  const frames: TextFrameObject[] = [];
  for (const object of objects) {
    if (object.type === "text") frames.push(object);
    else if (object.type === "group") frames.push(...collectFrames(object.children));
  }
  return frames;
}

/** Every text frame in the document, keyed by id. Works on the document or an Immer draft. */
function allTextFrames(doc: Document): Map<string, TextFrameObject> {
  const frames = new Map<string, TextFrameObject>();
  for (const page of doc.pages) collectTextFrames(page.objects, frames);
  return frames;
}

/**
 * True when `candidateId` is somewhere in the chain that `fromId` belongs to (the chain is walked
 * backwards to its start, then forwards through every `nextFrameId` pointer).
 */
function chainContains(
  fromId: string,
  candidateId: string,
  frames: Map<string, TextFrameObject>,
): boolean {
  let cursor = fromId;
  for (;;) {
    const previous = frames.get(cursor)?.prevFrameId ?? null;
    if (previous === null) break;
    cursor = previous;
  }
  const seen = new Set<string>();
  let current: string | null = cursor;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    current = frames.get(current)?.nextFrameId ?? null;
  }
  return seen.has(candidateId);
}

// ---------------------------------------------------------------------------------------------
// Page duplication helpers
// ---------------------------------------------------------------------------------------------

/** Every id in the document that a copy must not collide with (pages, objects, guides, stories). */
function collectDocumentIds(doc: Document): Set<string> {
  const ids = new Set<string>(Object.keys(doc.stories));
  const addObjects = (objects: PageObject[]): void => {
    for (const object of objects) {
      ids.add(object.id);
      if (object.type === "group") addObjects(object.children);
    }
  };
  for (const page of doc.pages) {
    ids.add(page.id);
    for (const guide of page.guides) ids.add(guide.id);
    addObjects(page.objects);
  }
  for (const master of Object.values(doc.masterPages)) {
    ids.add(master.id);
    addObjects(master.objects);
  }
  for (const story of Object.values(doc.stories)) {
    for (const paragraph of story.paragraphs) ids.add(paragraph.id);
  }
  for (const styleId of Object.keys(doc.styles.paragraph)) ids.add(styleId);
  for (const styleId of Object.keys(doc.styles.character)) ids.add(styleId);
  return ids;
}

/** Deterministic fresh id: `<base>_copy`, then `<base>_copy2`, … skipping ids already in use. */
function copyId(used: Set<string>, base: string): string {
  let candidate = `${base}_copy`;
  let counter = 2;
  while (used.has(candidate)) {
    candidate = `${base}_copy${counter}`;
    counter += 1;
  }
  used.add(candidate);
  return candidate;
}

/** Gives every object in `clone` a fresh id, recording old → new in `idMap` (pre-order walk). */
function assignCopyIds(
  original: readonly PageObject[],
  clone: PageObject[],
  idMap: Map<string, string>,
  used: Set<string>,
): void {
  original.forEach((source, index) => {
    const target = clone[index];
    if (target === undefined) return;
    const freshId = copyId(used, source.id);
    idMap.set(source.id, freshId);
    target.id = freshId;
    if (source.type === "group" && target.type === "group") {
      assignCopyIds(source.children, target.children, idMap, used);
    }
  });
}

/**
 * Remaps every frame pointer inside the copied objects. A pointer to a frame that was copied points
 * at its copy; a pointer to anything else becomes `null`, so the duplicate never joins the original
 * chain (and never dangles).
 */
function remapCopyFrameLinks(objects: PageObject[], idMap: Map<string, string>): void {
  const remap = (pointer: string | null | undefined): string | null => {
    if (pointer === null || pointer === undefined) return null;
    return idMap.get(pointer) ?? null;
  };
  for (const object of objects) {
    if (object.type === "text") {
      object.prevFrameId = remap(object.prevFrameId);
      object.nextFrameId = remap(object.nextFrameId);
    } else if (object.type === "group") {
      remapCopyFrameLinks(object.children, idMap);
    }
  }
}

function copyStoryForDuplicate(story: Story, used: Set<string>): Story {
  const id = copyId(used, story.id);
  return {
    id,
    paragraphs: story.paragraphs.map((paragraph) => ({
      ...paragraph,
      id: copyId(used, paragraph.id),
      runs: paragraph.runs.map((run) => ({ ...run })),
    })),
  };
}

interface DuplicatedPage {
  page: Page;
  /** Stories created for the copy, keyed by their new id. */
  stories: Record<string, Story>;
}

/**
 * Builds a fully independent copy of `source` from `doc`: fresh ids for the page, every object
 * (nested group children included), every guide, and every referenced story and paragraph.
 */
function duplicatePage(doc: Document, source: Page): DuplicatedPage {
  const used = collectDocumentIds(doc);
  const page = structuredClone(source);
  page.id = copyId(used, source.id);

  const idMap = new Map<string, string>();
  assignCopyIds(source.objects, page.objects, idMap, used);
  remapCopyFrameLinks(page.objects, idMap);

  for (const guide of page.guides) guide.id = copyId(used, guide.id);

  // Story ids are remapped after the object walk, so the map covers frames inside groups too.
  const storyMap = new Map<string, string>();
  const stories: Record<string, Story> = {};
  for (const frame of collectFrames(page.objects)) {
    const original = doc.stories[frame.storyId];
    if (original === undefined) continue; // broken reference: leave it for the validator to report
    let newStoryId = storyMap.get(frame.storyId);
    if (newStoryId === undefined) {
      const copy = copyStoryForDuplicate(original, used);
      newStoryId = copy.id;
      storyMap.set(frame.storyId, newStoryId);
      stories[copy.id] = copy;
    }
    frame.storyId = newStoryId;
  }

  return { page, stories };
}

function applyDuplicatePage(doc: Document, command: DuplicatePage): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "DuplicatePage: pageId is missing");
  const index = doc.pages.findIndex((page) => page.id === command.pageId);
  if (index === -1) {
    fail("missing-page", `DuplicatePage: no page with id "${command.pageId}"`);
  }
  const source = doc.pages[index]!;
  const { page, stories } = duplicatePage(doc, source);
  return run(doc, (draft) => {
    draft.pages.splice(index + 1, 0, page);
    for (const [id, story] of Object.entries(stories)) draft.stories[id] = story;
  });
}

function applyReorderPage(doc: Document, command: ReorderPage): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "ReorderPage: pageId is missing");
  const fromIndex = doc.pages.findIndex((page) => page.id === command.pageId);
  if (fromIndex === -1) {
    fail("missing-page", `ReorderPage: no page with id "${command.pageId}"`);
  }
  const count = doc.pages.length;
  const toIndex = command.toIndex;
  if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= count) {
    fail(
      "invalid-command",
      `ReorderPage: toIndex ${String(toIndex)} is out of range 0..${count - 1}`,
    );
  }
  if (fromIndex === toIndex) return run(doc, () => {});
  return run(doc, (draft) => {
    const [moved] = draft.pages.splice(fromIndex, 1);
    if (moved !== undefined) draft.pages.splice(toIndex, 0, moved);
  });
}

/**
 * Follows a pointer through deleted frames until it reaches a surviving frame (or runs out of
 * chain). Used when a deleted page splices text frames out of a chain.
 */
function followThrough(
  startId: string,
  deleted: Map<string, TextFrameObject>,
  pointer: (frame: TextFrameObject) => string | null | undefined,
): string | null {
  let id: string | null = startId;
  while (id !== null && deleted.has(id)) {
    id = pointer(deleted.get(id)!) ?? null;
  }
  return id;
}

// ---------------------------------------------------------------------------------------------
// applyCommand — pure application with patches
// ---------------------------------------------------------------------------------------------

export interface ApplyResult {
  document: Document;
  patches: Patch[];
  inversePatches: Patch[];
}

function run(doc: Document, recipe: (draft: Draft<Document>) => void): ApplyResult {
  const [document, patches, inversePatches] = produceWithPatches(doc, recipe);
  return { document, patches, inversePatches };
}

/**
 * Purely applies `command` to `doc`. The input document is never mutated. Invalid commands
 * throw a `CommandError` and return nothing (the document is left exactly as it was).
 */
export function applyCommand(doc: Document, command: Command): ApplyResult {
  if (!isCommand(command)) {
    fail("unknown-command", `applyCommand: unknown command (got ${JSON.stringify(command)})`);
  }
  switch (command.type) {
    case "AddPage":
      return applyAddPage(doc, command);
    case "DuplicatePage":
      return applyDuplicatePage(doc, command);
    case "DeletePage":
      return applyDeletePage(doc, command);
    case "ReorderPage":
      return applyReorderPage(doc, command);
    case "SetPageSetup":
      return applySetPageSetup(doc, command);
    case "SetDocumentTitle":
      return applySetDocumentTitle(doc, command);
    case "SetDocumentMetadata":
      return applySetDocumentMetadata(doc, command);
    case "AddGuide":
      return applyAddGuide(doc, command);
    case "MoveGuide":
      return applyMoveGuide(doc, command);
    case "RemoveGuide":
      return applyRemoveGuide(doc, command);
    case "AddObjects":
      return applyAddObjects(doc, command);
    case "CreateObject":
      return applyCreateObject(doc, command);
    case "DeleteObjects":
      return applyDeleteObjects(doc, command);
    case "MoveObjects":
      return applyMoveObjects(doc, command);
    case "ResizeObject":
      return applyResizeObject(doc, command);
    case "SetObjectGeometry":
      return applySetObjectGeometry(doc, command);
    case "SetObjectsZOrder":
      return applySetObjectsZOrder(doc, command);
    case "SetObjectLocked":
      return applySetObjectLocked(doc, command);
    case "GroupObjects":
      return applyGroupObjects(doc, command);
    case "UngroupObjects":
      return applyUngroupObjects(doc, command);
    case "SetObjectStyle":
      return applySetObjectStyle(doc, command);
    case "SetObjectLink":
      return applySetObjectLink(doc, command);
    case "SetRunLink":
      return applySetRunLink(doc, command);
    case "UpdateText":
      return applyUpdateText(doc, command);
    case "ApplyBusinessInfo":
      return applyApplyBusinessInfo(doc, command);
    case "SwapPalette":
      return applySwapPalette(doc, command);
    case "SetTableCellText":
      return applySetTableCellText(doc, command);
    case "AddTableRow":
      return applyAddTableRow(doc, command);
    case "RemoveTableRow":
      return applyRemoveTableRow(doc, command);
    case "AddTableColumn":
      return applyAddTableColumn(doc, command);
    case "RemoveTableColumn":
      return applyRemoveTableColumn(doc, command);
    case "ResizeTableGrid":
      return applyResizeTableGrid(doc, command);
    case "MoveTableRow":
      return applyMoveTableRow(doc, command);
    case "MoveTableColumn":
      return applyMoveTableColumn(doc, command);
    case "MergeTableCells":
      return applyMergeTableCells(doc, command);
    case "SplitTableCell":
      return applySplitTableCell(doc, command);
    case "SetTableAppearance":
      return applySetTableAppearance(doc, command);
    case "SetTableHeaderRows":
      return applySetTableHeaderRows(doc, command);
    case "SetImageFit":
      return applySetImageFit(doc, command);
    case "SetImageCrop":
      return applySetImageCrop(doc, command);
    case "SetImageAltText":
      return applySetImageAltText(doc, command);
    case "ReplaceImageAsset":
      return applyReplaceImageAsset(doc, command);
    case "AddFontAsset":
      return applyAddFontAsset(doc, command);
    case "RemoveFontAsset":
      return applyRemoveFontAsset(doc, command);
    case "SetParagraphStyleCharacterStyle":
      return applySetParagraphStyleCharacterStyle(doc, command);
    case "SetParagraphDropCapLines":
      return applySetParagraphDropCapLines(doc, command);
    case "UpdateNamedStyle":
      return applyUpdateNamedStyle(doc, command);
    case "CreateStyle":
      return applyCreateStyle(doc, command);
    case "DeleteStyle":
      return applyDeleteStyle(doc, command);
    case "ApplyNamedStyle":
      return applyNamedStyle(doc, command);
    case "LinkFrames":
      return applyLinkFrames(doc, command);
    case "UnlinkFrames":
      return applyUnlinkFrames(doc, command);
    case "AssignMasterPage":
      return applyAssignMasterPage(doc, command);
    case "CreateMasterPage":
      return applyCreateMasterPage(doc, command);
    case "UpdateMasterPage":
      return applyUpdateMasterPage(doc, command);
    case "DeleteMasterPage":
      return applyDeleteMasterPage(doc, command);
  }
}

const PAGE_SETUP_KEYS: readonly string[] = [
  "widthPt",
  "heightPt",
  "facingPages",
  "margins",
  "bleedPt",
  "columns",
];

function applySetPageSetup(doc: Document, command: SetPageSetup): ApplyResult {
  if (!isPlainObject(command.pageSetup) || Object.keys(command.pageSetup).length === 0) {
    fail("invalid-command", "SetPageSetup: pageSetup must be a non-empty plain object");
  }
  if (Object.keys(command.pageSetup).some((key) => !PAGE_SETUP_KEYS.includes(key))) {
    fail("invalid-command", "SetPageSetup: pageSetup contains an unknown field");
  }
  const merged = { ...doc.pageSetup, ...command.pageSetup };
  const parsed = PageSetupSchema.safeParse(merged);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-command",
      `SetPageSetup: merged pageSetup is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const next = parsed.data;
  return run(doc, (draft) => {
    draft.pageSetup = next;
  });
}

/** Validates the title field and replaces `document.title` as one atomic patch. */
function applySetDocumentTitle(doc: Document, command: SetDocumentTitle): ApplyResult {
  if (typeof command.title !== "string") {
    fail("invalid-command", "SetDocumentTitle: title must be a string");
  }
  return run(doc, (draft) => {
    draft.title = command.title;
  });
}

/**
 * Merges a partial metadata block and writes the validated result as one patch (#494).
 *
 * The merge starts from the document's block, or from the schema defaults when it carries none, so
 * a first edit produces a complete block rather than a half-populated one. Every string (and every
 * keyword) is trimmed by the schema, which is why the command writes `parsed.data` rather than the
 * raw merge.
 */
function applySetDocumentMetadata(doc: Document, command: SetDocumentMetadata): ApplyResult {
  if (!isPlainObject(command.metadata)) {
    fail("invalid-command", "SetDocumentMetadata: metadata must be an object");
  }
  const base: Record<string, unknown> = { ...(doc.metadata ?? DocumentMetadataSchema.parse({})) };
  for (const [field, value] of Object.entries(command.metadata)) {
    if (value !== undefined) base[field] = value;
  }
  const parsed = DocumentMetadataSchema.safeParse(base);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-command",
      `SetDocumentMetadata: metadata is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const metadata = parsed.data;
  return run(doc, (draft) => {
    draft.metadata = metadata;
  });
}

function applyAddGuide(doc: Document, command: AddGuide): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "AddGuide: pageId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `AddGuide: no page with id "${command.pageId}"`);
  }
  const parsed = GuideSchema.safeParse(command.guide);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-command",
      `AddGuide: guide is not valid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const guide = parsed.data;
  if (page.guides.some((existing) => existing.id === guide.id)) {
    fail("invalid-command", `AddGuide: guide id "${guide.id}" already exists on page "${page.id}"`);
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    draftPage?.guides.push(guide);
  });
}

function applyMoveGuide(doc: Document, command: MoveGuide): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "MoveGuide: pageId is missing");
  if (!isNonEmptyString(command.guideId)) fail("missing-object", "MoveGuide: guideId is missing");
  if (!isFiniteNumber(command.positionPt)) {
    fail("invalid-geometry", "MoveGuide: positionPt must be a finite number in points");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `MoveGuide: no page with id "${command.pageId}"`);
  }
  if (!page.guides.some((guide) => guide.id === command.guideId)) {
    fail(
      "missing-object",
      `MoveGuide: page "${page.id}" has no guide with id "${command.guideId}"`,
    );
  }
  const positionPt = command.positionPt;
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    const draftGuide = draftPage?.guides.find((guide) => guide.id === command.guideId);
    if (draftGuide !== undefined) draftGuide.positionPt = positionPt;
  });
}

function applyRemoveGuide(doc: Document, command: RemoveGuide): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "RemoveGuide: pageId is missing");
  if (!isNonEmptyString(command.guideId)) fail("missing-object", "RemoveGuide: guideId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `RemoveGuide: no page with id "${command.pageId}"`);
  }
  if (!page.guides.some((guide) => guide.id === command.guideId)) {
    fail(
      "missing-object",
      `RemoveGuide: page "${page.id}" has no guide with id "${command.guideId}"`,
    );
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const index = draftPage.guides.findIndex((guide) => guide.id === command.guideId);
    if (index !== -1) draftPage.guides.splice(index, 1);
  });
}

function applyAddPage(doc: Document, command: AddPage): ApplyResult {
  const parsed = PageSchema.safeParse(command.page);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-page",
      `AddPage: page is not a valid page — ${first ? first.message : "unknown issue"}`,
    );
  }
  const page = parsed.data;
  if (doc.pages.some((existing) => existing.id === page.id)) {
    fail("page-exists", `AddPage: a page with id "${page.id}" already exists`);
  }
  const count = doc.pages.length;
  const index = command.index ?? count;
  if (!Number.isInteger(index) || index < 0 || index > count) {
    fail("invalid-command", `AddPage: index ${String(index)} is out of range 0..${count}`);
  }
  return run(doc, (draft) => {
    draft.pages.splice(index, 0, page);
  });
}

function applyDeletePage(doc: Document, command: DeletePage): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "DeletePage: pageId is missing");
  const pageIndex = doc.pages.findIndex((page) => page.id === command.pageId);
  if (pageIndex === -1) {
    fail("missing-page", `DeletePage: no page with id "${command.pageId}"`);
  }
  if (doc.pages.length === 1) {
    fail("last-page", "DeletePage: a document must keep at least one page");
  }
  const deleted = new Map<string, TextFrameObject>();
  collectTextFrames(doc.pages[pageIndex]!.objects, deleted);
  return run(doc, (draft) => {
    draft.pages.splice(pageIndex, 1);
    for (const frame of allTextFrames(draft).values()) {
      const nextId = frame.nextFrameId ?? null;
      if (nextId !== null && deleted.has(nextId)) {
        frame.nextFrameId = followThrough(nextId, deleted, (f) => f.nextFrameId);
      }
      const prevId = frame.prevFrameId ?? null;
      if (prevId !== null && deleted.has(prevId)) {
        frame.prevFrameId = followThrough(prevId, deleted, (f) => f.prevFrameId);
      }
    }
  });
}

function applyAddObjects(doc: Document, command: AddObjects): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "AddObjects: pageId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `AddObjects: no page with id "${command.pageId}"`);
  }
  if (!Array.isArray(command.objects) || command.objects.length === 0) {
    fail("invalid-command", "AddObjects: objects must be a non-empty array");
  }
  if (command.stories !== undefined && !isPlainObject(command.stories)) {
    fail("invalid-story", "AddObjects: stories must be a plain object keyed by story id");
  }

  const objects: PageObject[] = [];
  for (const input of command.objects) {
    const parsed = PageObjectSchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      fail(
        "invalid-object",
        `AddObjects: object is not valid — ${first ? first.message : "unknown issue"}`,
      );
    }
    objects.push(parsed.data);
  }

  const taken = new Set<string>();
  collectObjectIds(page.objects, taken);
  const added = new Set<string>();
  for (const object of objects) {
    const ids = new Set<string>();
    collectObjectIds([object], ids);
    for (const id of ids) {
      if (taken.has(id) || added.has(id)) {
        fail("object-exists", `AddObjects: object id "${id}" already exists on page "${page.id}"`);
      }
      added.add(id);
    }
  }

  const stories: Record<string, Story> = {};
  for (const [key, input] of Object.entries(command.stories ?? {})) {
    const parsed = StorySchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      fail(
        "invalid-story",
        `AddObjects: story "${key}" is not valid — ${first ? first.message : "unknown issue"}`,
      );
    }
    stories[key] = parsed.data;
  }
  const assets: Record<string, AssetEntry> = {};
  for (const [key, input] of Object.entries(command.assets ?? {})) {
    const parsed = AssetEntrySchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      fail(
        "invalid-asset",
        `AddObjects: asset "${key}" is not valid — ${first ? first.message : "unknown issue"}`,
      );
    }
    assets[key] = parsed.data;
  }

  const frames = new Map<string, TextFrameObject>();
  for (const object of objects) collectFramesIn(object, frames);
  for (const frame of frames.values()) {
    if (!(frame.storyId in doc.stories) && !(frame.storyId in stories)) {
      fail(
        "missing-story",
        `AddObjects: text frame "${frame.id}" references missing story "${frame.storyId}"`,
      );
    }
  }
  const assetIds = new Set<string>();
  collectAssetIds(objects, assetIds);
  for (const id of assetIds) {
    if (!(id in doc.assets) && !(id in assets)) {
      fail("missing-asset", `AddObjects: image frame references missing asset "${id}"`);
    }
  }

  const index = command.index ?? page.objects.length;
  if (!Number.isInteger(index) || index < 0 || index > page.objects.length) {
    fail(
      "invalid-command",
      `AddObjects: index ${String(index)} is out of range 0..${page.objects.length}`,
    );
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    draftPage.objects.splice(index, 0, ...objects);
    for (const [id, story] of Object.entries(stories)) {
      if (draft.stories[id] === undefined) draft.stories[id] = story;
    }
    for (const [id, asset] of Object.entries(assets)) {
      if (draft.assets[id] === undefined) draft.assets[id] = asset;
    }
  });
}

function applyDeleteObjects(doc: Document, command: DeleteObjects): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "DeleteObjects: pageId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `DeleteObjects: no page with id "${command.pageId}"`);
  }
  if (!Array.isArray(command.objectIds) || command.objectIds.length === 0) {
    fail("invalid-command", "DeleteObjects: objectIds must be a non-empty array");
  }
  const deleted = new Map<string, TextFrameObject>();
  for (const id of command.objectIds) {
    if (!isNonEmptyString(id)) fail("missing-object", "DeleteObjects: objectIds must be ids");
    const object = findObject(page.objects, id);
    if (object === undefined) {
      fail("missing-object", `DeleteObjects: page "${page.id}" has no object with id "${id}"`);
    }
    assertUnlocked(page.objects, object, "DeleteObjects", "be deleted");
    collectFramesIn(object, deleted);
  }
  const ids = [...command.objectIds];
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    for (const id of ids) removeObjectById(draftPage.objects, id);
    // Rejoin any chain a removed frame used to sit in.
    for (const frame of allTextFrames(draft).values()) {
      const nextId = frame.nextFrameId ?? null;
      if (nextId !== null && deleted.has(nextId)) {
        frame.nextFrameId = followThrough(nextId, deleted, (f) => f.nextFrameId);
      }
      const prevId = frame.prevFrameId ?? null;
      if (prevId !== null && deleted.has(prevId)) {
        frame.prevFrameId = followThrough(prevId, deleted, (f) => f.prevFrameId);
      }
    }
  });
}

function applyMoveObjects(doc: Document, command: MoveObjects): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "MoveObjects: pageId is missing");
  if (!Array.isArray(command.objects) || command.objects.length === 0) {
    fail("invalid-command", "MoveObjects: objects must be a non-empty array");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `MoveObjects: no page with id "${command.pageId}"`);
  }
  for (const entry of command.objects) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.id)) {
      fail("missing-object", "MoveObjects: every entry needs a non-empty object id");
    }
    if (!isFiniteNumber(entry.x) || !isFiniteNumber(entry.y)) {
      fail(
        "invalid-geometry",
        `MoveObjects: position of "${entry.id}" must be finite numbers in points`,
      );
    }
    const object = findObject(page.objects, entry.id);
    if (object === undefined) {
      fail(
        "missing-object",
        `MoveObjects: page "${command.pageId}" has no object with id "${entry.id}"`,
      );
    }
    assertUnlocked(page.objects, object, "MoveObjects", "be moved");
  }
  const moves: readonly { id: string; x: number; y: number }[] = command.objects;
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    for (const move of moves) {
      const object = findObject(draftPage.objects, move.id);
      if (object === undefined) continue;
      object.x = move.x;
      object.y = move.y;
    }
  });
}

/**
 * Scales one object's offset and size inside its parent group's local space (issue #27).
 *
 * A group's children are stored relative to the group's top-left and inherit the group's rotation,
 * so resizing the group box scales both the child offsets and the child dimensions by the same
 * factors. Rotation is local to each object and is deliberately left untouched: a child does not
 * spin when its parent's box changes. A table scales its column and row tracks with the box so its
 * declared arrays keep matching the visible grid.
 */
function scaleChildGeometry(object: PageObject, factorX: number, factorY: number): PageObject {
  if (object.type === "group") {
    const group: GroupObject = {
      ...object,
      x: object.x * factorX,
      y: object.y * factorY,
      width: object.width * factorX,
      height: object.height * factorY,
      children: object.children.map((child) => scaleChildGeometry(child, factorX, factorY)),
    };
    return group;
  }
  if (object.type === "table") {
    const table: TableObject = {
      ...object,
      x: object.x * factorX,
      y: object.y * factorY,
      width: object.width * factorX,
      height: object.height * factorY,
      colWidthsPt: object.colWidthsPt.map((width) => width * factorX),
      rowHeightsPt: object.rowHeightsPt.map((height) => height * factorY),
    };
    return table;
  }
  return {
    ...object,
    x: object.x * factorX,
    y: object.y * factorY,
    width: object.width * factorX,
    height: object.height * factorY,
  };
}

/** The scaled child list for a resized group, or `null` when the object is not a group. */
function scaledGroupChildren(
  object: PageObject,
  factorX: number,
  factorY: number,
): PageObject[] | null {
  if (object.type !== "group") return null;
  return object.children.map((child) => scaleChildGeometry(child, factorX, factorY));
}

/** A resize factor that leaves an axis unchanged when its current size is zero. */
function scaleFactor(current: number, next: number | undefined): number {
  if (next === undefined || current === 0) return 1;
  return next / current;
}

function applyResizeObject(doc: Document, command: ResizeObject): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "ResizeObject: pageId is missing");
  if (!isNonEmptyString(command.objectId))
    fail("missing-object", "ResizeObject: objectId is missing");
  const { width, height } = command;
  if (!isFiniteNumber(width) || !isFiniteNumber(height)) {
    fail("invalid-geometry", "ResizeObject: width and height must be finite numbers in points");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `ResizeObject: no page with id "${command.pageId}"`);
  }
  const object = findObject(page.objects, command.objectId);
  if (object === undefined) {
    fail(
      "missing-object",
      `ResizeObject: page "${command.pageId}" has no object with id "${command.objectId}"`,
    );
  }
  assertUnlocked(page.objects, object, "ResizeObject", "be resized");
  // Text, image and table objects use PositiveDim (>= 1 pt); shapes may collapse an axis.
  const minimum =
    object.type === "text" || object.type === "image" || object.type === "table" ? 1 : 0;
  if (width < minimum || height < minimum) {
    fail(
      "invalid-geometry",
      `ResizeObject: ${object.type} object "${command.objectId}" needs width/height >= ${minimum} pt`,
    );
  }
  // A group carries its children in local coordinates: scale their offsets and sizes by the same
  // factors so the group grows or shrinks as one picture (issue #27).
  const children = scaledGroupChildren(
    object,
    scaleFactor(object.width, width),
    scaleFactor(object.height, height),
  );
  if (children !== null) {
    const parsed = PageObjectSchema.safeParse({ ...object, width, height, children });
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      fail(
        "invalid-geometry",
        `ResizeObject: resizing group "${command.objectId}" would make a child invalid — ${first ? first.message : "unknown issue"}`,
      );
    }
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const draftObject = findObject(draftPage.objects, command.objectId);
    if (draftObject === undefined) return;
    draftObject.width = width;
    draftObject.height = height;
    if (children !== null && draftObject.type === "group") draftObject.children = children;
  });
}

const GEOMETRY_KEYS: readonly string[] = ["id", "x", "y", "width", "height", "rotationDeg"];

function applySetObjectGeometry(doc: Document, command: SetObjectGeometry): ApplyResult {
  if (!isNonEmptyString(command.pageId))
    fail("missing-page", "SetObjectGeometry: pageId is missing");
  if (!Array.isArray(command.objects) || command.objects.length === 0) {
    fail("invalid-command", "SetObjectGeometry: objects must be a non-empty array");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `SetObjectGeometry: no page with id "${command.pageId}"`);
  }
  const prepared: { patch: GeometryPatch; children: PageObject[] | null }[] = [];
  for (const patch of command.objects) {
    if (!isPlainObject(patch) || !isNonEmptyString(patch.id)) {
      fail("missing-object", "SetObjectGeometry: every patch needs a non-empty object id");
    }
    if (Object.keys(patch).some((key) => !GEOMETRY_KEYS.includes(key))) {
      fail("invalid-command", `SetObjectGeometry: "${patch.id}" has a non-geometry field`);
    }
    const values = [patch.x, patch.y, patch.width, patch.height, patch.rotationDeg];
    if (values.every((value) => value === undefined)) {
      fail("invalid-command", `SetObjectGeometry: "${patch.id}" sets no geometry field`);
    }
    for (const value of values) {
      if (value !== undefined && !isFiniteNumber(value)) {
        fail("invalid-geometry", `SetObjectGeometry: "${patch.id}" needs finite numbers in points`);
      }
    }
    if (
      (patch.width !== undefined && patch.width < 0) ||
      (patch.height !== undefined && patch.height < 0)
    ) {
      fail("invalid-geometry", `SetObjectGeometry: "${patch.id}" needs non-negative dimensions`);
    }
    const object = findObject(page.objects, patch.id);
    if (object === undefined) {
      fail(
        "missing-object",
        `SetObjectGeometry: page "${command.pageId}" has no object with id "${patch.id}"`,
      );
    }
    assertUnlocked(page.objects, object, "SetObjectGeometry", "be changed");
    const merged: Record<string, unknown> = { ...object };
    for (const key of GEOMETRY_KEYS) {
      if (key !== "id" && patch[key as keyof GeometryPatch] !== undefined) {
        merged[key] = patch[key as keyof GeometryPatch];
      }
    }
    // Resizing a group box scales its children inside that box (issue #27). Translation and
    // rotation leave the local child geometry alone.
    const factorX = scaleFactor(object.width, patch.width);
    const factorY = scaleFactor(object.height, patch.height);
    const children =
      object.type === "group" && (factorX !== 1 || factorY !== 1)
        ? scaledGroupChildren(object, factorX, factorY)
        : null;
    if (children !== null) merged.children = children;
    const parsed = PageObjectSchema.safeParse(merged);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      fail(
        "invalid-geometry",
        `SetObjectGeometry: merged object "${patch.id}" is invalid — ${first ? first.message : "unknown issue"}`,
      );
    }
    prepared.push({ patch, children });
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    for (const { patch, children } of prepared) {
      const object = findObject(draftPage.objects, patch.id);
      if (object === undefined) continue;
      if (patch.x !== undefined) object.x = patch.x;
      if (patch.y !== undefined) object.y = patch.y;
      if (patch.width !== undefined) object.width = patch.width;
      if (patch.height !== undefined) object.height = patch.height;
      if (patch.rotationDeg !== undefined) object.rotationDeg = patch.rotationDeg;
      if (children !== null && object.type === "group") object.children = children;
    }
  });
}

/**
 * Fields a style command may never set, whatever the object type: identity, geometry (owned by
 * `SetObjectGeometry`/`ResizeObject`), the lock flag (owned by `SetObjectLocked`) and every field
 * that rewires the document graph (story/asset references, frame links, table structure, group
 * children). Zod would otherwise *strip* unknown keys silently, which is exactly how a raw
 * `command.style` used to smuggle a structural field past validation.
 */
const NON_STYLEABLE_OBJECT_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "type",
  "x",
  "y",
  "width",
  "height",
  "rotationDeg",
  "storyId",
  "prevFrameId",
  "nextFrameId",
  "assetId",
  "rows",
  "cols",
  "colWidthsPt",
  "rowHeightsPt",
  "cells",
  "children",
  "locked",
]);

/** The writable style fields of one object schema: every schema field except the blocked ones. */
function styleableFields(shape: Record<string, unknown>): ReadonlySet<string> {
  return new Set(Object.keys(shape).filter((field) => !NON_STYLEABLE_OBJECT_FIELDS.has(field)));
}

/**
 * Writable style fields per object type, derived from the Zod schemas (the single source of truth,
 * so a new schema field is styleable the day it lands and a typo is always rejected). Groups have
 * a recursive `z.lazy` schema, so their set is listed explicitly.
 */
const STYLEABLE_FIELDS_BY_TYPE: Readonly<Record<PageObject["type"], ReadonlySet<string>>> = {
  text: styleableFields(TextFrameObjectSchema.shape),
  image: styleableFields(ImageFrameObjectSchema.shape),
  shape: styleableFields(ShapeObjectSchema.shape),
  table: styleableFields(TableObjectSchema.shape),
  group: new Set(["name", "opacity", "visible", "wrap"]),
};

function applySetObjectStyle(doc: Document, command: SetObjectStyle): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "SetObjectStyle: pageId is missing");
  if (!isNonEmptyString(command.objectId))
    fail("missing-object", "SetObjectStyle: objectId is missing");
  if (!isPlainObject(command.style)) {
    fail("invalid-style", "SetObjectStyle: style must be a plain object");
  }
  if (Object.hasOwn(command.style, "id") || Object.hasOwn(command.style, "type")) {
    fail("invalid-style", "SetObjectStyle: style must not set id or type");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `SetObjectStyle: no page with id "${command.pageId}"`);
  }
  const object = findObject(page.objects, command.objectId);
  if (object === undefined) {
    fail(
      "missing-object",
      `SetObjectStyle: page "${command.pageId}" has no object with id "${command.objectId}"`,
    );
  }
  const allowed = STYLEABLE_FIELDS_BY_TYPE[object.type];
  const fields = Object.keys(command.style);
  for (const field of fields) {
    if (!allowed.has(field)) {
      fail(
        "invalid-style",
        `SetObjectStyle: "${field}" is not a styleable ${object.type} field (allowed: ${[
          ...allowed,
        ].join(", ")})`,
      );
    }
  }
  // A locked object keeps its appearance; only visibility may still be toggled (the Layers eye).
  // A lock covers the whole subtree, so a child of a locked group is refused the same way.
  if (fields.some((field) => field !== "visible")) {
    assertUnlocked(page.objects, object, "SetObjectStyle", "be restyled");
  }
  const merged = { ...object, ...command.style };
  const parsed = PageObjectSchema.safeParse(merged);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-style",
      `SetObjectStyle: merged object is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  // Apply the *validated* values of the whitelisted fields only — never the raw command payload.
  const validated = parsed.data as unknown as Record<string, unknown>;
  const style: Record<string, unknown> = {};
  for (const field of fields) style[field] = validated[field];
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const draftObject = findObject(draftPage.objects, command.objectId);
    if (draftObject === undefined) return;
    Object.assign(draftObject, style);
  });
}

function applyUpdateText(doc: Document, command: UpdateText): ApplyResult {
  if (!isNonEmptyString(command.storyId)) fail("missing-story", "UpdateText: storyId is missing");
  if (doc.stories[command.storyId] === undefined) {
    fail("missing-story", `UpdateText: no story with id "${command.storyId}"`);
  }
  const parsed = z.array(ParagraphSchema).safeParse(command.paragraphs);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-paragraphs",
      `UpdateText: paragraphs are invalid — ${first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"}`,
    );
  }
  const storyId = command.storyId;
  const paragraphs = parsed.data;
  return run(doc, (draft) => {
    draft.stories[storyId] = { id: storyId, paragraphs };
  });
}

// ---------------------------------------------------------------------------------------------
// Links (#487) — the pure character-range helpers and the two typed commands
// ---------------------------------------------------------------------------------------------

/** True when `link` is what both `a` and `b` hold; `undefined` on both counts as equal. */
function sameLink(a: Link | undefined, b: Link | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** `run` with `link` written onto it, or with the key deleted when clearing. */
function withRunLink(run: TextRun, link: Link | null): TextRun {
  const next: TextRun = { ...run };
  if (link === null) delete next.link;
  else next.link = link;
  return next;
}

/** The text a story's paragraphs hold, newlines between them — the space `start16`/`end16` address. */
export function paragraphsText(paragraphs: readonly Paragraph[]): string {
  return paragraphs.map((paragraph) => paragraph.runs.map((run) => run.text).join("")).join("\n");
}

/**
 * Copies `paragraphs` with `link` written over the characters `[start16, end16)`, splitting the
 * runs the range cuts through. `link === null` clears the link from those runs by deleting the key.
 *
 * Pure and lossless: text, paragraph ids, styles and every other run field are preserved, so the
 * only change is the `link` field — which is exactly what makes the command's patches a one-field
 * undo step. An empty or out-of-story range changes nothing and returns an identical copy.
 */
export function applyRunLink(
  paragraphs: readonly Paragraph[],
  start16: number,
  end16: number,
  link: Link | null,
): Paragraph[] {
  const text = paragraphsText(paragraphs);
  const start = Math.max(0, Math.min(start16, end16));
  const end = Math.min(text.length, Math.max(start16, end16));

  let cursor = 0;
  return paragraphs.map((paragraph) => {
    const paragraphText = paragraph.runs.map((run) => run.text).join("");
    const paragraphStart = cursor;
    cursor += paragraphText.length + 1; // the joining newline

    const from = Math.max(0, start - paragraphStart);
    const to = Math.min(paragraphText.length, end - paragraphStart);
    if (from >= to) return structuredClone(paragraph);

    const pieces: TextRun[] = [];
    let runCursor = 0;
    for (const run of paragraph.runs) {
      const runEnd = runCursor + run.text.length;
      const pieceFrom = Math.max(from, runCursor);
      const pieceTo = Math.min(to, runEnd);
      if (pieceFrom >= pieceTo) {
        pieces.push({ ...run });
        runCursor = runEnd;
        continue;
      }
      const localFrom = pieceFrom - runCursor;
      const localTo = pieceTo - runCursor;
      if (localFrom > 0) pieces.push({ ...run, text: run.text.slice(0, localFrom) });
      pieces.push(withRunLink({ ...run, text: run.text.slice(localFrom, localTo) }, link));
      if (localTo < run.text.length) pieces.push({ ...run, text: run.text.slice(localTo) });
      runCursor = runEnd;
    }
    return { ...structuredClone(paragraph), runs: mergeRunPieces(pieces) };
  });
}

/**
 * Re-joins adjacent runs that ended up with identical formatting.
 *
 * Splitting is how a range gets its link, but a split must not outlive the difference that caused
 * it: setting then clearing a link over "world" has to leave ONE run behind, not two, or a cleared
 * story would serialise differently from one that never had a link. Neighbours whose formatting
 * still differs — the linked piece next to an unlinked one — are never merged.
 */
function mergeRunPieces(pieces: readonly TextRun[]): TextRun[] {
  const merged: TextRun[] = [];
  for (const piece of pieces) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && sameRunFormatting(previous, piece)) {
      merged[merged.length - 1] = { ...previous, text: previous.text + piece.text };
    } else {
      merged.push(piece);
    }
  }
  return merged;
}

/** True when two runs differ only in their text. */
function sameRunFormatting(a: TextRun, b: TextRun): boolean {
  const { text: _aText, ...aFormatting } = a;
  const { text: _bText, ...bFormatting } = b;
  return JSON.stringify(aFormatting) === JSON.stringify(bFormatting);
}

/** What the runs a range covers currently link to, as the read-only display reports it. */
export type RunLinkState =
  | { readonly kind: "none" }
  | { readonly kind: "link"; readonly link: Link }
  | { readonly kind: "mixed" };

/**
 * Reads the link over `[start16, end16)`: `none` when no covered run has one, `mixed` when the
 * covered runs disagree (or some carry one and some do not), and `link` when they all agree.
 */
export function runLinkAt(
  paragraphs: readonly Paragraph[],
  start16: number,
  end16: number,
): RunLinkState {
  const text = paragraphsText(paragraphs);
  const start = Math.max(0, Math.min(start16, end16));
  const end = Math.min(text.length, Math.max(start16, end16));

  let first: Link | undefined;
  let covered = 0;
  let mixed = false;
  let cursor = 0;
  for (const paragraph of paragraphs) {
    const paragraphText = paragraph.runs.map((run) => run.text).join("");
    const paragraphStart = cursor;
    cursor += paragraphText.length + 1;
    const from = Math.max(0, start - paragraphStart);
    const to = Math.min(paragraphText.length, end - paragraphStart);
    if (from >= to) continue;

    let runCursor = 0;
    for (const run of paragraph.runs) {
      const runEnd = runCursor + run.text.length;
      if (Math.max(from, runCursor) < Math.min(to, runEnd)) {
        if (covered === 0) first = run.link;
        else if (!sameLink(first, run.link)) mixed = true;
        covered += 1;
      }
      runCursor = runEnd;
    }
  }
  if (covered === 0) return { kind: "none" };
  if (mixed) return { kind: "mixed" };
  return first === undefined ? { kind: "none" } : { kind: "link", link: first };
}

/** Validates a link payload against the schema, failing the command when it is not a `Link`. */
function validatedLink(link: Link): Link {
  const parsed = LinkSchema.safeParse(link);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-command",
      `link is invalid — ${first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"}`,
    );
  }
  return parsed.data;
}

function applySetObjectLink(doc: Document, command: SetObjectLink): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "SetObjectLink: pageId is missing");
  if (!isNonEmptyString(command.objectId))
    fail("missing-object", "SetObjectLink: objectId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `SetObjectLink: no page with id "${command.pageId}"`);
  }
  const object = findObject(page.objects, command.objectId);
  if (object === undefined) {
    fail(
      "missing-object",
      `SetObjectLink: page "${command.pageId}" has no object with id "${command.objectId}"`,
    );
  }
  const link = command.link === null ? null : validatedLink(command.link);
  assertUnlocked(page.objects, object, "SetObjectLink", "be linked");
  if (sameLink(object.link, link ?? undefined)) {
    return { document: doc, patches: [], inversePatches: [] };
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const draftObject = findObject(draftPage.objects, command.objectId);
    if (draftObject === undefined) return;
    if (link === null) delete draftObject.link;
    else draftObject.link = link;
  });
}

function applySetRunLink(doc: Document, command: SetRunLink): ApplyResult {
  if (!isNonEmptyString(command.storyId)) fail("missing-story", "SetRunLink: storyId is missing");
  const story = doc.stories[command.storyId];
  if (story === undefined) {
    fail("missing-story", `SetRunLink: no story with id "${command.storyId}"`);
  }
  if (!Number.isInteger(command.start16) || !Number.isInteger(command.end16)) {
    fail("invalid-command", "SetRunLink: start16 and end16 must be integers");
  }
  if (command.start16 < 0 || command.end16 <= command.start16) {
    fail(
      "invalid-command",
      `SetRunLink: needs a non-empty character range (got ${command.start16}..${command.end16})`,
    );
  }
  const link = command.link === null ? null : validatedLink(command.link);
  const paragraphs = applyRunLink(story.paragraphs, command.start16, command.end16, link);
  if (JSON.stringify(paragraphs) === JSON.stringify(story.paragraphs)) {
    return { document: doc, patches: [], inversePatches: [] };
  }
  const storyId = command.storyId;
  return run(doc, (draft) => {
    const target = draft.stories[storyId];
    if (target === undefined) return;
    target.paragraphs = paragraphs;
  });
}

/**
 * Applies a Business Information profile (issue #260). See {@link ApplyBusinessInfoCommand}.
 *
 * Validation and substitution both live in `businessInfo.ts`; this wrapper turns its rejection into
 * a `CommandError` (with the keys in `details`) and its resolved document into the story patches
 * the undo engine records.
 */
function applyApplyBusinessInfo(doc: Document, command: ApplyBusinessInfoCommand): ApplyResult {
  const parsed = BusinessInfoSchema.safeParse(command.info);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-command",
      `ApplyBusinessInfo: info is not a business-info record — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }
  const result = applyBusinessInfo(doc, parsed.data);
  if (!result.ok) {
    // The rejection list reads as the settings form's checklist, so it follows the profile key
    // order rather than the order the template happens to use the fields in.
    const missing = BUSINESS_INFO_KEYS.filter((key) => result.unresolved.includes(key));
    fail(
      "unresolved-placeholders",
      `ApplyBusinessInfo: the profile has no value for ${missing
        .map((key) => `{{${key}}}`)
        .join(", ")}`,
      missing,
    );
  }
  if (result.applied.length === 0) {
    return { document: doc, patches: [], inversePatches: [] };
  }
  const stories = result.document.stories;
  return run(doc, (draft) => {
    for (const [storyId, story] of Object.entries(stories)) {
      const target = draft.stories[storyId];
      if (target === undefined) continue;
      target.paragraphs = story.paragraphs.map((paragraph) => structuredClone(paragraph));
    }
  });
}

/**
 * Applies a Color Theme swap (issue #208). See {@link SwapPalette} and `palette.ts` for the
 * matching rule.
 *
 * Both palettes are validated against `PaletteColorsSchema` before anything is written: a
 * malformed hex would otherwise reach the document and fail the schema at save time, long after
 * the undo step was recorded. A document with no source-palette colour produces no patches (Immer
 * returns the input document), so the UI can safely dispatch a previewed zero-change swap.
 */
function applySwapPalette(doc: Document, command: SwapPalette): ApplyResult {
  const source = PaletteColorsSchema.safeParse(command.source);
  if (!source.success) {
    const first = source.error.issues[0];
    fail(
      "invalid-command",
      `SwapPalette: source is not a palette — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }
  const target = PaletteColorsSchema.safeParse(command.target);
  if (!target.success) {
    const first = target.error.issues[0];
    fail(
      "invalid-command",
      `SwapPalette: target is not a palette — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }
  return run(doc, (draft) => {
    walkPaletteColors(draft as Document, (slot) => {
      const next = remapPaletteColor(slot.value, source.data, target.data);
      if (next !== undefined) slot.assign(next);
    });
  });
}

function applySetTableCellText(doc: Document, command: SetTableCellText): ApplyResult {
  if (!isNonEmptyString(command.pageId)) {
    fail("missing-page", "SetTableCellText: pageId is missing");
  }
  if (!isNonEmptyString(command.objectId)) {
    fail("missing-object", "SetTableCellText: objectId is missing");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `SetTableCellText: no page with id "${command.pageId}"`);
  }
  const object = findObject(page.objects, command.objectId);
  if (object === undefined) {
    fail(
      "missing-object",
      `SetTableCellText: page "${command.pageId}" has no object with id "${command.objectId}"`,
    );
  }
  if (object.type !== "table") {
    fail(
      "invalid-table",
      `SetTableCellText: object "${command.objectId}" is a ${object.type}, not a table`,
    );
  }
  if (!Number.isInteger(command.row) || command.row < 0 || command.row >= object.rows) {
    fail(
      "invalid-cell",
      `SetTableCellText: row ${String(command.row)} is outside the table's 0..${object.rows - 1} rows`,
    );
  }
  if (!Number.isInteger(command.column) || command.column < 0 || command.column >= object.cols) {
    fail(
      "invalid-cell",
      `SetTableCellText: column ${String(command.column)} is outside the table's 0..${object.cols - 1} columns`,
    );
  }
  if (typeof command.text !== "string") {
    fail("invalid-cell", "SetTableCellText: text must be a string");
  }
  if (/[\r\n]/.test(command.text)) {
    fail(
      "invalid-cell",
      "SetTableCellText: a cell is a single line; text must not contain a line break",
    );
  }
  assertUnlocked(page.objects, object, "SetTableCellText", "have its cells edited");
  const row = command.row;
  const column = command.column;
  const text = command.text;
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const draftObject = findObject(draftPage.objects, command.objectId);
    if (draftObject === undefined || draftObject.type !== "table") return;
    const cell = draftObject.cells[row]?.[column];
    if (cell === undefined) return;
    cell.text = text;
  });
}

// ---------------------------------------------------------------------------------------------
// Table structure (issue #168, slice 3)
// ---------------------------------------------------------------------------------------------

/**
 * Resolves the table a structural/sizing command targets. Structural table commands share the same
 * target contract, so the page/object/type failures and their codes live here once.
 */
function requireTableObject(
  doc: Document,
  pageId: string,
  objectId: string,
  commandName: string,
): { page: Page; object: TableObject } {
  if (!isNonEmptyString(pageId)) fail("missing-page", `${commandName}: pageId is missing`);
  if (!isNonEmptyString(objectId)) fail("missing-object", `${commandName}: objectId is missing`);
  const page = doc.pages.find((candidate) => candidate.id === pageId);
  if (page === undefined) fail("missing-page", `${commandName}: no page with id "${pageId}"`);
  const object = findObject(page.objects, objectId);
  if (object === undefined) {
    fail("missing-object", `${commandName}: page "${pageId}" has no object with id "${objectId}"`);
  }
  if (object.type !== "table") {
    fail("invalid-table", `${commandName}: object "${objectId}" is a ${object.type}, not a table`);
  }
  return { page, object };
}

/**
 * Validates a track index. Row/column indexes are grid addresses, so an index outside the grid is
 * the same kind of error a cell address raises (`invalid-cell`). Insertion may address the slot
 * after the last track (`0..count`); removal only an existing one (`0..count - 1`).
 */
function assertTrackIndex(
  commandName: string,
  axis: "row" | "column",
  index: number,
  count: number,
  allowEnd: boolean,
): void {
  const upper = allowEnd ? count : count - 1;
  if (!Number.isInteger(index) || index < 0 || index > upper) {
    fail(
      "invalid-cell",
      `${commandName}: ${axis} index ${String(index)} is outside 0..${String(upper)}`,
    );
  }
}

/** A new track's size: the average of the existing ones, or 1 pt for a table with no tracks. */
function averageTrack(tracks: readonly number[]): number {
  if (tracks.length === 0) return 1;
  return tracks.reduce((sum, value) => sum + value, 0) / tracks.length;
}

/** The box an axis of tracks describes; never below the schema's 1 pt `PositiveDim` floor. */
function boxFromTracks(tracks: readonly number[]): number {
  return Math.max(
    1,
    tracks.reduce((sum, value) => sum + value, 0),
  );
}

/** A blank cell: an inserted row/column never inherits a neighbour's text. */
function emptyTableCell(): TableCell {
  return { text: "", style: {}, align: "left" };
}

/** The insert-size contract shared by both axes: a new track is a positive finite length. */
function assertNewTrackSize(commandName: string, sizePt: number): void {
  if (!Number.isFinite(sizePt) || sizePt <= 0) {
    fail(
      "invalid-geometry",
      `${commandName}: a new track needs a positive size in points (got ${String(sizePt)})`,
    );
  }
}

function applyAddTableRow(doc: Document, command: AddTableRow): ApplyResult {
  const { page, object } = requireTableObject(doc, command.pageId, command.objectId, "AddTableRow");
  const index = command.index ?? object.rows;
  assertTrackIndex("AddTableRow", "row", index, object.rows, true);
  if (object.rows >= MAX_TABLE_DIMENSION) {
    fail(
      "invalid-table",
      `AddTableRow: table "${object.id}" already has ${String(object.rows)} rows (max ${String(MAX_TABLE_DIMENSION)})`,
    );
  }
  const sizePt = command.sizePt ?? averageTrack(object.rowHeightsPt);
  assertNewTrackSize("AddTableRow", sizePt);
  assertUnlocked(page.objects, object, "AddTableRow", "be restructured");

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    target.cells.splice(
      index,
      0,
      Array.from({ length: target.cols }, () => emptyTableCell()),
    );
    target.rowHeightsPt.splice(index, 0, sizePt);
    target.rows += 1;
    // #637: an inserted row inside the header block keeps the existing header rows as headers, so
    // the header count grows with the grid; inserting at or after the boundary leaves it alone.
    if (index < target.headerRows) target.headerRows += 1;
    target.height = boxFromTracks(target.rowHeightsPt);
  });
}

function applyRemoveTableRow(doc: Document, command: RemoveTableRow): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "RemoveTableRow",
  );
  assertTrackIndex("RemoveTableRow", "row", command.index, object.rows, false);
  if (object.rows <= 1) {
    fail("invalid-table", `RemoveTableRow: table "${object.id}" needs at least one row`);
  }
  assertUnlocked(page.objects, object, "RemoveTableRow", "be restructured");

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    const removedHeader = command.index < target.headerRows;
    target.cells.splice(command.index, 1);
    target.rowHeightsPt.splice(command.index, 1);
    target.rows -= 1;
    // #637: removing a header row shrinks the header count, and the count can never outrun the
    // remaining rows — the invariant `0 <= headerRows <= rows` holds after every structural edit.
    target.headerRows = Math.min(
      target.rows,
      Math.max(0, target.headerRows - (removedHeader ? 1 : 0)),
    );
    target.height = boxFromTracks(target.rowHeightsPt);
  });
}

function applyAddTableColumn(doc: Document, command: AddTableColumn): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "AddTableColumn",
  );
  const index = command.index ?? object.cols;
  assertTrackIndex("AddTableColumn", "column", index, object.cols, true);
  if (object.cols >= MAX_TABLE_DIMENSION) {
    fail(
      "invalid-table",
      `AddTableColumn: table "${object.id}" already has ${String(object.cols)} columns (max ${String(MAX_TABLE_DIMENSION)})`,
    );
  }
  const sizePt = command.sizePt ?? averageTrack(object.colWidthsPt);
  assertNewTrackSize("AddTableColumn", sizePt);
  assertUnlocked(page.objects, object, "AddTableColumn", "be restructured");

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    for (const row of target.cells) row.splice(index, 0, emptyTableCell());
    target.colWidthsPt.splice(index, 0, sizePt);
    target.cols += 1;
    target.width = boxFromTracks(target.colWidthsPt);
  });
}

function applyRemoveTableColumn(doc: Document, command: RemoveTableColumn): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "RemoveTableColumn",
  );
  assertTrackIndex("RemoveTableColumn", "column", command.index, object.cols, false);
  if (object.cols <= 1) {
    fail("invalid-table", `RemoveTableColumn: table "${object.id}" needs at least one column`);
  }
  assertUnlocked(page.objects, object, "RemoveTableColumn", "be restructured");

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    for (const row of target.cells) row.splice(command.index, 1);
    target.colWidthsPt.splice(command.index, 1);
    target.cols -= 1;
    target.width = boxFromTracks(target.colWidthsPt);
  });
}

/** The new grid counts a `ResizeTableGrid` may ask for: `1..MAX_TABLE_DIMENSION`, whole numbers. */
function assertGridSize(
  commandName: string,
  axis: "row" | "column",
  count: number,
  current: number,
): void {
  if (!Number.isInteger(count) || count < 1 || count > MAX_TABLE_DIMENSION) {
    fail(
      "invalid-geometry",
      `${commandName}: ${axis} count ${String(count)} is outside 1..${String(MAX_TABLE_DIMENSION)} (table has ${String(current)})`,
    );
  }
}

/** Keeps the first `count` tracks, padding new ones with `fillPt`; the box follows the sum. */
function resizeTracks(tracks: readonly number[], count: number, fillPt: number): number[] {
  const next = tracks.slice(0, count);
  while (next.length < count) next.push(fillPt);
  return next;
}

/**
 * Rebuilds the cell matrix to `rows` × `cols`: the top-left block is kept, added positions are
 * blank and dropped ones are gone. Every row is independent, so a ragged input (an invalid
 * document) still comes out rectangular rather than failing halfway.
 */
function resizeCells(
  cells: readonly (readonly TableCell[])[],
  rows: number,
  cols: number,
): TableCell[][] {
  const next: TableCell[][] = [];
  for (let row = 0; row < rows; row += 1) {
    const source = cells[row] ?? [];
    const nextRow = source.slice(0, cols).map((cell) => ({ ...cell }));
    while (nextRow.length < cols) nextRow.push(emptyTableCell());
    next.push(nextRow);
  }
  return next;
}

function applyResizeTableGrid(doc: Document, command: ResizeTableGrid): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "ResizeTableGrid",
  );
  assertGridSize("ResizeTableGrid", "row", command.rows, object.rows);
  assertGridSize("ResizeTableGrid", "column", command.cols, object.cols);
  // A lock is refused even for a resize that lands on the current size: a locked table is not an
  // edit target at all, and the same holds for a geometry command asked for its own geometry.
  assertUnlocked(page.objects, object, "ResizeTableGrid", "have its grid resized");
  if (command.rows === object.rows && command.cols === object.cols) return run(doc, () => {});

  // New tracks take the average of the tracks as they stand *before* the resize, so growing a
  // table twice does not drift the computed size (the same rule the insert commands use).
  const fillRow = averageTrack(object.rowHeightsPt);
  const fillColumn = averageTrack(object.colWidthsPt);
  const rows = command.rows;
  const cols = command.cols;

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    // All five descriptions of the grid are written in one recipe, so they cannot disagree even
    // for a moment: one Immer patch set, one undo step.
    target.rowHeightsPt = resizeTracks(target.rowHeightsPt, rows, fillRow);
    target.colWidthsPt = resizeTracks(target.colWidthsPt, cols, fillColumn);
    target.cells = resizeCells(target.cells, rows, cols);
    target.rows = rows;
    target.cols = cols;
    // #637: shrinking past the header block clamps the header count to the new row count.
    target.headerRows = Math.min(target.headerRows, rows);
    target.width = boxFromTracks(target.colWidthsPt);
    target.height = boxFromTracks(target.rowHeightsPt);
  });
}

/** Moves one element of `items` from `from` to `to`, shifting the elements in between. */
function moveTrack(items: number[], from: number, to: number): void {
  const track = items[from];
  if (track === undefined) return;
  items.splice(from, 1);
  items.splice(to, 0, track);
}

/**
 * A reorder index: an existing row/column, `0..count - 1`. Reordering is a geometry edit on the
 * grid, so an index outside it fails with `invalid-geometry` (the insert/remove commands keep
 * `invalid-cell` for their slot indexes).
 */
function assertMoveIndex(
  commandName: string,
  axis: "row" | "column",
  index: number,
  count: number,
): void {
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    fail(
      "invalid-geometry",
      `${commandName}: ${axis} index ${String(index)} is outside the grid's 0..${String(count - 1)} ${axis}s`,
    );
  }
}

/** A cell address on a table, the same contract `SetTableCellText` uses. */
function assertCellAddress(
  commandName: string,
  row: number,
  column: number,
  rows: number,
  cols: number,
): void {
  if (!Number.isInteger(row) || row < 0 || row >= rows) {
    fail(
      "invalid-cell",
      `${commandName}: row ${String(row)} is outside the table's 0..${String(rows - 1)} rows`,
    );
  }
  if (!Number.isInteger(column) || column < 0 || column >= cols) {
    fail(
      "invalid-cell",
      `${commandName}: column ${String(column)} is outside the table's 0..${String(cols - 1)} columns`,
    );
  }
}

function applyMoveTableRow(doc: Document, command: MoveTableRow): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "MoveTableRow",
  );
  assertMoveIndex("MoveTableRow", "row", command.fromIndex, object.rows);
  assertMoveIndex("MoveTableRow", "row", command.toIndex, object.rows);
  assertUnlocked(page.objects, object, "MoveTableRow", "be restructured");
  if (command.fromIndex === command.toIndex) return run(doc, () => {});
  const from = command.fromIndex;
  const to = command.toIndex;

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    // The cell row and its height track travel together, in one recipe: the counts stay put.
    const row = target.cells[from];
    if (row !== undefined) {
      target.cells.splice(from, 1);
      target.cells.splice(to, 0, row);
    }
    moveTrack(target.rowHeightsPt, from, to);
  });
}

function applyMoveTableColumn(doc: Document, command: MoveTableColumn): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "MoveTableColumn",
  );
  assertMoveIndex("MoveTableColumn", "column", command.fromIndex, object.cols);
  assertMoveIndex("MoveTableColumn", "column", command.toIndex, object.cols);
  assertUnlocked(page.objects, object, "MoveTableColumn", "be restructured");
  if (command.fromIndex === command.toIndex) return run(doc, () => {});
  const from = command.fromIndex;
  const to = command.toIndex;

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    // The column's cell in every row moves with its width track: the matrix stays rectangular.
    for (const row of target.cells) {
      const cell = row[from];
      if (cell === undefined) continue;
      row.splice(from, 1);
      row.splice(to, 0, cell);
    }
    moveTrack(target.colWidthsPt, from, to);
  });
}

/**
 * Refuses a merge whose block overlaps a cell that is already a merged anchor. Covered cells carry
 * no marker of their own, so the block is compared against every existing span rectangle rather
 * than against the cells it happens to start on.
 */
function assertBlockUnmerged(
  object: TableObject,
  row: number,
  column: number,
  spanRows: number,
  spanCols: number,
  commandName: string,
): void {
  object.cells.forEach((cells, rowIndex) => {
    cells.forEach((cell, colIndex) => {
      const span = cell.span;
      if (span === undefined || (span.rows === 1 && span.cols === 1)) return;
      const overlaps =
        rowIndex < row + spanRows &&
        row < rowIndex + span.rows &&
        colIndex < column + spanCols &&
        column < colIndex + span.cols;
      if (overlaps) {
        fail(
          "invalid-cell",
          `${commandName}: the block at row ${String(row)}, column ${String(column)} overlaps the merged cell at row ${String(rowIndex)}, column ${String(colIndex)}`,
        );
      }
    });
  });
}

function applyMergeTableCells(doc: Document, command: MergeTableCells): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "MergeTableCells",
  );
  const row = command.anchor.row;
  const column = command.anchor.column;
  assertCellAddress("MergeTableCells", row, column, object.rows, object.cols);
  const spanRows = command.span.rows;
  const spanCols = command.span.cols;
  if (!Number.isInteger(spanRows) || !Number.isInteger(spanCols) || spanRows < 1 || spanCols < 1) {
    fail(
      "invalid-geometry",
      `MergeTableCells: span must be a whole number of rows and columns (got ${String(spanRows)}x${String(spanCols)})`,
    );
  }
  if (spanRows === 1 && spanCols === 1) {
    fail("invalid-geometry", "MergeTableCells: a merge must cover at least two cells");
  }
  if (row + spanRows > object.rows || column + spanCols > object.cols) {
    fail(
      "invalid-geometry",
      `MergeTableCells: a ${String(spanRows)}x${String(spanCols)} block at row ${String(row)}, column ${String(column)} runs past the ${String(object.rows)}x${String(object.cols)} grid`,
    );
  }
  assertUnlocked(page.objects, object, "MergeTableCells", "have its cells merged");
  assertBlockUnmerged(object, row, column, spanRows, spanCols, "MergeTableCells");

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    const anchorCell = target.cells[row]?.[column];
    if (anchorCell === undefined) return;
    // Reading order, one single space between runs; empty runs add nothing to the visible text.
    const runs: string[] = [];
    for (let cellRow = row; cellRow < row + spanRows; cellRow += 1) {
      for (let cellColumn = column; cellColumn < column + spanCols; cellColumn += 1) {
        const text = target.cells[cellRow]?.[cellColumn]?.text;
        if (text !== undefined && text !== "") runs.push(text);
      }
    }
    const anchorText = anchorCell.text;
    anchorCell.text = runs.join(" ");
    anchorCell.span = { rows: spanRows, cols: spanCols, anchorText };
  });
}

function applySplitTableCell(doc: Document, command: SplitTableCell): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "SplitTableCell",
  );
  const row = command.row;
  const column = command.column;
  assertCellAddress("SplitTableCell", row, column, object.rows, object.cols);
  const cell = object.cells[row]?.[column];
  if (cell === undefined || cell.span === undefined) {
    fail(
      "invalid-cell",
      `SplitTableCell: the cell at row ${String(row)}, column ${String(column)} is not merged`,
    );
  }
  assertUnlocked(page.objects, object, "SplitTableCell", "have its cells split");

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = findObject(draftPage.objects, command.objectId);
    if (target === undefined || target.type !== "table") return;
    const targetCell = target.cells[row]?.[column];
    if (targetCell === undefined || targetCell.span === undefined) return;
    // The covered cells were never rewritten, so clearing the span is all a split needs; the anchor
    // gets its pre-merge text back from the span.
    targetCell.text = targetCell.span.anchorText ?? targetCell.text;
    delete targetCell.span;
  });
}

/**
 * Applies {@link SetTableAppearance} (#469).
 *
 * Only the fields the command sets are read; the merged table is validated through
 * `TableObjectSchema` and the parsed values are assigned, so a hostile/typo'd colour or a negative
 * width is refused by the same schema that describes the format instead of being painted. Assigning
 * a value the table already holds produces no patch, which keeps apply-then-undo the identity.
 */
function applySetTableAppearance(doc: Document, command: SetTableAppearance): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "SetTableAppearance",
  );
  const style: Record<string, unknown> = {};
  if (command.cellPaddingPt !== undefined) style.cellPaddingPt = command.cellPaddingPt;
  if (command.borderColor !== undefined) style.borderColor = command.borderColor;
  if (command.borderWidthPt !== undefined) style.borderWidthPt = command.borderWidthPt;
  if (command.headerRowFill !== undefined) style.headerRowFill = command.headerRowFill;
  if (command.alternatingRowFill !== undefined) {
    style.alternatingRowFill = command.alternatingRowFill;
  }
  const fields = Object.keys(style);
  if (fields.length === 0) {
    fail("invalid-style", "SetTableAppearance: no appearance field was given");
  }
  const merged = { ...object, ...style };
  const parsed = TableObjectSchema.safeParse(merged);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-style",
      `SetTableAppearance: merged table is invalid — ${first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"}`,
    );
  }
  const validated = parsed.data as unknown as Record<string, unknown>;
  const appearance: Record<string, unknown> = {};
  for (const field of fields) appearance[field] = validated[field];
  // Appearance is style, so a locked table (or a child of a locked group) refuses it, exactly like
  // `SetObjectStyle`.
  assertUnlocked(page.objects, object, "SetTableAppearance", "be restyled");
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const draftObject = findObject(draftPage.objects, command.objectId);
    if (draftObject === undefined || draftObject.type !== "table") return;
    Object.assign(draftObject, appearance);
  });
}

/**
 * Applies {@link SetTableHeaderRows} (#637). The count is validated through the schema's field and
 * the relational bound (`0 <= headerRows <= rows`) before a patch exists; assigning the current
 * value produces no patch, which keeps apply-then-undo the identity.
 */
function applySetTableHeaderRows(doc: Document, command: SetTableHeaderRows): ApplyResult {
  const { page, object } = requireTableObject(
    doc,
    command.pageId,
    command.objectId,
    "SetTableHeaderRows",
  );
  const parsed = TableObjectSchema.safeParse({ ...object, headerRows: command.headerRows });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-table",
      `SetTableHeaderRows: headerRows is invalid — ${first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"}`,
    );
  }
  if (command.headerRows > object.rows) {
    fail(
      "invalid-table",
      `SetTableHeaderRows: table "${object.id}" has ${String(object.rows)} rows, so headerRows cannot be ${String(command.headerRows)}`,
    );
  }
  assertUnlocked(page.objects, object, "SetTableHeaderRows", "be restructured");
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const draftObject = findObject(draftPage.objects, command.objectId);
    if (draftObject === undefined || draftObject.type !== "table") return;
    draftObject.headerRows = command.headerRows;
  });
}

/** Finds an image frame by id on `pageId`, failing with a typed error when it is missing or not an image. */
function requireImageObject(doc: Document, pageId: string, objectId: string): ImageFrameObject {
  if (!isNonEmptyString(pageId)) fail("missing-page", "image command: pageId is missing");
  if (!isNonEmptyString(objectId)) fail("missing-object", "image command: objectId is missing");
  const page = doc.pages.find((candidate) => candidate.id === pageId);
  if (page === undefined) fail("missing-page", `image command: no page with id "${pageId}"`);
  const object = findObject(page.objects, objectId);
  if (object === undefined) {
    fail("missing-object", `image command: page "${pageId}" has no object with id "${objectId}"`);
  }
  if (object.type !== "image") {
    fail(
      "not-image-frame",
      `image command: object "${objectId}" is a ${object.type}, not an image`,
    );
  }
  return object;
}

function applySetImageFit(doc: Document, command: SetImageFit): ApplyResult {
  const object = requireImageObject(doc, command.pageId, command.objectId);
  if (command.fit !== "contain" && command.fit !== "cover" && command.fit !== "stretch") {
    fail("invalid-image", `SetImageFit: unknown fit mode ${JSON.stringify(command.fit)}`);
  }
  const scale = command.scale ?? object.scale;
  if (!isFiniteNumber(scale) || scale < IMAGE_SCALE_MIN) {
    fail(
      "invalid-image",
      `SetImageFit: scale must be a finite number >= ${IMAGE_SCALE_MIN} (got ${String(command.scale)})`,
    );
  }
  return run(doc, (draft) => {
    const draftObject = findObject(
      draft.pages.find((page) => page.id === command.pageId)?.objects ?? [],
      command.objectId,
    );
    if (draftObject === undefined || draftObject.type !== "image") return;
    draftObject.fit = command.fit;
    if (command.scale !== undefined) draftObject.scale = command.scale;
  });
}

function applySetImageCrop(doc: Document, command: SetImageCrop): ApplyResult {
  requireImageObject(doc, command.pageId, command.objectId);
  for (const [name, value] of [
    ["cropOffsetX", command.cropOffsetX],
    ["cropOffsetY", command.cropOffsetY],
  ] as const) {
    if (!isFiniteNumber(value) || value < -1 || value > 1) {
      fail("invalid-image", `SetImageCrop: ${name} must be a finite number in -1..1`);
    }
  }
  return run(doc, (draft) => {
    const draftObject = findObject(
      draft.pages.find((page) => page.id === command.pageId)?.objects ?? [],
      command.objectId,
    );
    if (draftObject === undefined || draftObject.type !== "image") return;
    draftObject.cropOffsetX = command.cropOffsetX;
    draftObject.cropOffsetY = command.cropOffsetY;
  });
}

/**
 * The schema's own alt-text rule — trimmed, capped at 2000 — so the cap lives in exactly one place
 * and the command cannot accept text the document would then fail to parse.
 */
const ALT_TEXT_FIELD_SCHEMA = ImageFrameObjectSchema.shape.altText;

/**
 * Writes (or clears) one image frame's alt text (#494). Clearing is a `delete` of an optional field,
 * so undo restores the frame exactly — including the pre-#494 state where the field never existed.
 */
function applySetImageAltText(doc: Document, command: SetImageAltText): ApplyResult {
  requireImageObject(doc, command.pageId, command.objectId);
  if (command.altText !== null && typeof command.altText !== "string") {
    fail("invalid-image", "SetImageAltText: altText must be a string or null");
  }
  const parsed = ALT_TEXT_FIELD_SCHEMA.safeParse(command.altText ?? "");
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-image",
      `SetImageAltText: altText is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const altText = parsed.data === undefined || parsed.data.length === 0 ? null : parsed.data;
  return run(doc, (draft) => {
    const draftObject = findObject(
      draft.pages.find((page) => page.id === command.pageId)?.objects ?? [],
      command.objectId,
    );
    if (draftObject === undefined || draftObject.type !== "image") return;
    if (altText === null) delete draftObject.altText;
    else draftObject.altText = altText;
  });
}

function applyReplaceImageAsset(doc: Document, command: ReplaceImageAsset): ApplyResult {
  requireImageObject(doc, command.pageId, command.objectId);
  const parsed = AssetEntrySchema.safeParse(command.asset);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-image",
      `ReplaceImageAsset: asset is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const asset = parsed.data;
  return run(doc, (draft) => {
    draft.assets[asset.id] = asset;
    const draftObject = findObject(
      draft.pages.find((page) => page.id === command.pageId)?.objects ?? [],
      command.objectId,
    );
    if (draftObject === undefined || draftObject.type !== "image") return;
    draftObject.assetId = asset.id;
    if (command.refit === true) {
      // The old photo's framing means nothing for the new one; `cover` fills the frame without
      // distorting it, and centred/1:1 is the state the crop tool starts from.
      draftObject.fit = "cover";
      draftObject.cropOffsetX = 0;
      draftObject.cropOffsetY = 0;
      draftObject.scale = 1;
    }
  });
}

/**
 * True for the two asset kinds that carry a font binary. `document.assets` holds images and fonts
 * in one map, and the two font commands may only touch the font half — an image asset is removed by
 * deleting the frame that shows it, and an image can never become a font by declaring it here.
 */
function isFontAsset(asset: AssetEntry): boolean {
  return asset.mimeType === "font/ttf" || asset.mimeType === "font/otf";
}

/**
 * Adds a font asset to `document.assets` (issue #477). Refuses anything that is not a font, and an
 * id that is already declared — a second import of the same bytes reuses the existing entry (the
 * editor derives the id from the content hash), so reaching here with a taken id means a different
 * file claimed the same id.
 */
function applyAddFontAsset(doc: Document, command: AddFontAsset): ApplyResult {
  const parsed = AssetEntrySchema.safeParse(command.asset);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-asset",
      `AddFontAsset: asset is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const asset = parsed.data;
  if (!isFontAsset(asset)) {
    fail(
      "invalid-asset",
      `AddFontAsset: asset "${asset.id}" is ${asset.mimeType}, not a .ttf or .otf font`,
    );
  }
  if (Object.hasOwn(doc.assets, asset.id)) {
    fail("asset-exists", `AddFontAsset: asset "${asset.id}" is already declared`);
  }
  return run(doc, (draft) => {
    draft.assets[asset.id] = asset;
  });
}

/** Drops a font asset declaration. Missing ids and non-font assets are refused. */
function applyRemoveFontAsset(doc: Document, command: RemoveFontAsset): ApplyResult {
  const asset = Object.hasOwn(doc.assets, command.assetId)
    ? doc.assets[command.assetId]
    : undefined;
  if (asset === undefined) {
    fail("missing-asset", `RemoveFontAsset: asset "${command.assetId}" is not declared`);
  }
  if (!isFontAsset(asset)) {
    fail(
      "invalid-asset",
      `RemoveFontAsset: asset "${command.assetId}" is ${asset.mimeType}, not a .ttf or .otf font`,
    );
  }
  return run(doc, (draft) => {
    delete draft.assets[command.assetId];
  });
}

/**
 * The writable field names of each named style. `UpdateNamedStyle` rejects anything else rather
 * than letting Zod silently strip a typo, and `id` is excluded because it is the map key.
 */
const PARAGRAPH_STYLE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(ParagraphStyleSchema.shape).filter((field) => field !== "id"),
);
const CHARACTER_STYLE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(CharacterStyleSchema.shape).filter((field) => field !== "id"),
);

function applySetParagraphStyleCharacterStyle(
  doc: Document,
  command: SetParagraphStyleCharacterStyle,
): ApplyResult {
  const { paragraphStyleId, characterStyleId } = command;
  if (!isNonEmptyString(paragraphStyleId)) {
    fail("missing-style", "SetParagraphStyleCharacterStyle: paragraphStyleId is missing");
  }
  if (doc.styles.paragraph[paragraphStyleId] === undefined) {
    fail(
      "missing-style",
      `SetParagraphStyleCharacterStyle: no paragraph style with id "${paragraphStyleId}"`,
    );
  }
  if (characterStyleId !== null) {
    if (!isNonEmptyString(characterStyleId)) {
      fail(
        "invalid-style",
        "SetParagraphStyleCharacterStyle: characterStyleId must be a non-empty string or null",
      );
    }
    if (doc.styles.character[characterStyleId] === undefined) {
      fail(
        "missing-style",
        `SetParagraphStyleCharacterStyle: no character style with id "${characterStyleId}"`,
      );
    }
  }
  const target = characterStyleId;
  return run(doc, (draft) => {
    const style = draft.styles.paragraph[paragraphStyleId];
    if (style === undefined) return;
    if (target === null) {
      // Delete rather than set `undefined`: the inverse patch becomes an `add`, so undo restores
      // the document byte-for-byte (an old document has no key at all).
      if (style.characterStyleId !== undefined) delete style.characterStyleId;
    } else {
      style.characterStyleId = target;
    }
  });
}

function applyUpdateNamedStyle(doc: Document, command: UpdateNamedStyle): ApplyResult {
  const { styleKind, styleId, style } = command;
  assertStyleKind(styleKind, "UpdateNamedStyle");
  if (!isNonEmptyString(styleId)) fail("missing-style", "UpdateNamedStyle: styleId is missing");
  const existing =
    styleKind === "paragraph" ? doc.styles.paragraph[styleId] : doc.styles.character[styleId];
  if (existing === undefined) {
    fail("missing-style", `UpdateNamedStyle: no ${styleKind} style with id "${styleId}"`);
  }
  if (!isPlainObject(style)) {
    fail("invalid-style", "UpdateNamedStyle: style must be a plain object");
  }
  const allowed = styleKind === "paragraph" ? PARAGRAPH_STYLE_FIELDS : CHARACTER_STYLE_FIELDS;
  for (const [field, value] of Object.entries(style)) {
    if (field === "id") {
      fail("invalid-style", "UpdateNamedStyle: style must not set id (it is the map key)");
    }
    if (!allowed.has(field)) {
      fail(
        "invalid-style",
        `UpdateNamedStyle: unknown ${styleKind} style field "${field}" (allowed: ${[...allowed].join(", ")})`,
      );
    }
    if (value === undefined) {
      fail("invalid-style", `UpdateNamedStyle: field "${field}" may not be undefined`);
    }
  }

  const merged: Record<string, unknown> = { ...existing, ...style };
  const parsed =
    styleKind === "paragraph"
      ? ParagraphStyleSchema.safeParse(merged)
      : CharacterStyleSchema.safeParse(merged);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-style",
      `UpdateNamedStyle: merged style is invalid — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }

  if (styleKind === "paragraph") {
    const paragraphStyle = parsed.data as ParagraphStyle;
    const characterStyleId = paragraphStyle.characterStyleId;
    if (characterStyleId !== undefined && doc.styles.character[characterStyleId] === undefined) {
      fail(
        "invalid-style",
        `UpdateNamedStyle: paragraph style references missing character style "${characterStyleId}"`,
      );
    }
    return run(doc, (draft) => {
      draft.styles.paragraph[styleId] = paragraphStyle;
    });
  }

  const characterStyle = parsed.data as CharacterStyle;
  return run(doc, (draft) => {
    draft.styles.character[styleId] = characterStyle;
  });
}

/** The values `dropCapLines` accepts; mirrors `DropCapLinesSchema` (kept explicit for the error). */
const DROP_CAP_LINE_VALUES: readonly DropCapLines[] = [0, 2, 3, 4];

/**
 * Applies {@link SetParagraphDropCapLines}: validate, then one Immer assignment or deletion.
 *
 * Every check runs before the recipe, so a bad request never touches the document. Setting `0`
 * deletes the key instead of writing a zero: an older file has no key at all, so a cleared
 * paragraph must serialize to the same bytes it started with and its inverse patch is an `add`.
 */
function applySetParagraphDropCapLines(
  doc: Document,
  command: SetParagraphDropCapLines,
): ApplyResult {
  const { storyId, paragraphId, lines } = command;
  if (!isNonEmptyString(storyId)) {
    fail("missing-story", "SetParagraphDropCapLines: storyId is missing");
  }
  const story = doc.stories[storyId];
  if (story === undefined) {
    fail("missing-story", `SetParagraphDropCapLines: no story with id "${storyId}"`);
  }
  if (!isNonEmptyString(paragraphId)) {
    fail("invalid-command", "SetParagraphDropCapLines: paragraphId is missing");
  }
  const index = story.paragraphs.findIndex((candidate) => candidate.id === paragraphId);
  if (index === -1) {
    fail(
      "missing-paragraph",
      `SetParagraphDropCapLines: story "${storyId}" has no paragraph with id "${paragraphId}"`,
    );
  }
  if (!DROP_CAP_LINE_VALUES.includes(lines)) {
    fail(
      "invalid-command",
      `SetParagraphDropCapLines: lines must be 0, 2, 3 or 4 (got ${JSON.stringify(lines)})`,
    );
  }
  // Belt and braces: the literal union is a compile-time constraint, but a command can arrive
  // from JSON (open file, macro, undo log), so the schema value set is re-checked here.
  if (!DropCapLinesSchema.safeParse(lines).success) {
    fail("invalid-command", "SetParagraphDropCapLines: lines failed the schema check");
  }

  return run(doc, (draft) => {
    const paragraph = draft.stories[storyId]?.paragraphs[index];
    if (paragraph === undefined) return;
    if (lines === 0) {
      if (paragraph.dropCapLines !== undefined) delete paragraph.dropCapLines;
    } else {
      paragraph.dropCapLines = lines;
    }
  });
}

/**
 * Applies a named style to the selected paragraphs (or runs). Every check runs before the Immer
 * recipe, so a bad selection never touches the document; the selection is canonicalised
 * (ascending, de-duplicated) so patch order does not depend on the caller's array order.
 */
function applyNamedStyle(doc: Document, command: ApplyNamedStyle): ApplyResult {
  const { styleKind, storyId, paragraphIds, runIndices } = command;
  assertStyleKind(styleKind, "ApplyNamedStyle");

  if (!isNonEmptyString(storyId)) fail("missing-story", "ApplyNamedStyle: storyId is missing");
  const story = doc.stories[storyId];
  if (story === undefined) {
    fail("missing-story", `ApplyNamedStyle: no story with id "${storyId}"`);
  }

  const target = command.styleId;
  if (target !== null) {
    if (!isNonEmptyString(target)) {
      fail("invalid-style", "ApplyNamedStyle: styleId must be a non-empty string or null");
    }
    const styles = styleKind === "paragraph" ? doc.styles.paragraph : doc.styles.character;
    if (styles[target] === undefined) {
      fail("missing-style", `ApplyNamedStyle: no ${styleKind} style with id "${target}"`);
    }
  }

  if (!Array.isArray(paragraphIds) || paragraphIds.length === 0) {
    fail("invalid-command", "ApplyNamedStyle: paragraphIds must be a non-empty array");
  }
  /** Selected paragraphs as `[position, id]`, in document order, so patches are deterministic. */
  const selectedParagraphs: { index: number; id: string }[] = [];
  for (const paragraphId of paragraphIds) {
    if (!isNonEmptyString(paragraphId)) {
      fail(
        "invalid-command",
        `ApplyNamedStyle: paragraph id ${JSON.stringify(paragraphId)} is not a non-empty string`,
      );
    }
    if (selectedParagraphs.some((entry) => entry.id === paragraphId)) {
      fail("invalid-command", `ApplyNamedStyle: paragraph '${paragraphId}' is listed twice`);
    }
    const index = story.paragraphs.findIndex((candidate) => candidate.id === paragraphId);
    if (index === -1) {
      fail(
        "missing-paragraph",
        `ApplyNamedStyle: story '${storyId}' has no paragraph with id '${paragraphId}'`,
      );
    }
    selectedParagraphs.push({ index, id: paragraphId });
  }
  selectedParagraphs.sort((a, b) => a.index - b.index);
  const positions = selectedParagraphs.map((entry) => entry.index);

  let selectedRuns: number[] | null = null;
  if (runIndices !== undefined) {
    if (styleKind !== "character") {
      fail("invalid-command", "ApplyNamedStyle: runIndices only applies to character styles");
    }
    if (!Array.isArray(runIndices) || runIndices.length === 0) {
      fail("invalid-command", "ApplyNamedStyle: runIndices must be a non-empty array when given");
    }
    const runs: number[] = [];
    for (const index of runIndices) {
      if (!Number.isInteger(index) || index < 0) {
        fail(
          "invalid-command",
          `ApplyNamedStyle: run index ${JSON.stringify(index)} is not a non-negative integer`,
        );
      }
      if (runs.includes(index)) {
        fail("invalid-command", `ApplyNamedStyle: run index ${index} is listed twice`);
      }
      runs.push(index);
    }
    for (const paragraphIndex of positions) {
      const count = story.paragraphs[paragraphIndex]!.runs.length;
      for (const runIndex of runs) {
        if (runIndex >= count) {
          fail(
            "invalid-command",
            `ApplyNamedStyle: paragraph ${paragraphIndex} has ${count} run(s); run index ${runIndex} is out of range`,
          );
        }
      }
    }
    selectedRuns = runs.sort((a, b) => a - b);
  }

  return run(doc, (draft) => {
    const draftStory = draft.stories[storyId];
    if (draftStory === undefined) return;
    for (const paragraphIndex of positions) {
      const paragraph = draftStory.paragraphs[paragraphIndex];
      if (paragraph === undefined) continue;
      if (styleKind === "paragraph") {
        if (target === null) {
          // Delete rather than assign `undefined`: the inverse patch becomes an `add`, so undo
          // restores a document that never had the key byte-for-byte.
          if (paragraph.styleId !== undefined) delete paragraph.styleId;
        } else {
          paragraph.styleId = target;
        }
        continue;
      }
      const runTargets = selectedRuns ?? paragraph.runs.map((_, index) => index);
      for (const runIndex of runTargets) {
        const runToStyle = paragraph.runs[runIndex];
        if (runToStyle === undefined) continue;
        if (target === null) {
          if (runToStyle.styleId !== undefined) delete runToStyle.styleId;
        } else {
          runToStyle.styleId = target;
        }
      }
    }
  });
}

/** Rejects a style kind that is neither map in `Document.styles`. */
function assertStyleKind(
  styleKind: unknown,
  commandName: string,
): asserts styleKind is NamedStyleKind {
  if (styleKind !== "paragraph" && styleKind !== "character") {
    fail(
      "invalid-command",
      `${commandName}: styleKind must be "paragraph" or "character" (got ${String(styleKind)})`,
    );
  }
}

function applyCreateStyle(doc: Document, command: CreateStyle): ApplyResult {
  const { styleKind, style } = command;
  assertStyleKind(styleKind, "CreateStyle");
  if (!isPlainObject(style)) {
    fail("invalid-style", "CreateStyle: style must be a plain object");
  }
  const allowed = styleKind === "paragraph" ? PARAGRAPH_STYLE_FIELDS : CHARACTER_STYLE_FIELDS;
  for (const field of Object.keys(style)) {
    if (field !== "id" && !allowed.has(field)) {
      fail(
        "invalid-style",
        `CreateStyle: unknown ${styleKind} style field "${field}" (allowed: id, ${[...allowed].join(", ")})`,
      );
    }
  }
  const parsed =
    styleKind === "paragraph"
      ? ParagraphStyleSchema.safeParse(style)
      : CharacterStyleSchema.safeParse(style);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-style",
      `CreateStyle: style is invalid — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }
  const created = parsed.data as ParagraphStyle | CharacterStyle;
  const map = styleKind === "paragraph" ? doc.styles.paragraph : doc.styles.character;
  if (map[created.id] !== undefined) {
    fail(
      "style-exists",
      `CreateStyle: a ${styleKind} style with id "${created.id}" already exists`,
    );
  }
  if (styleKind === "paragraph") {
    const characterStyleId = (created as ParagraphStyle).characterStyleId;
    if (characterStyleId !== undefined && doc.styles.character[characterStyleId] === undefined) {
      fail(
        "invalid-style",
        `CreateStyle: paragraph style references missing character style "${characterStyleId}"`,
      );
    }
    const paragraphStyle = created as ParagraphStyle;
    return run(doc, (draft) => {
      draft.styles.paragraph[paragraphStyle.id] = paragraphStyle;
    });
  }
  const characterStyle = created as CharacterStyle;
  return run(doc, (draft) => {
    draft.styles.character[characterStyle.id] = characterStyle;
  });
}

/**
 * Every place that references a named style, rendered as a human-readable locator. Empty means the
 * style is unreferenced and therefore safe to delete.
 */
function styleReferences(
  doc: Document,
  styleKind: NamedStyleKind,
  styleId: string,
): readonly string[] {
  const references: string[] = [];
  if (styleKind === "character") {
    for (const [paragraphStyleId, paragraphStyle] of Object.entries(doc.styles.paragraph)) {
      if (paragraphStyle.characterStyleId === styleId) {
        references.push(`paragraph style "${paragraphStyleId}"`);
      }
    }
  }
  for (const story of Object.values(doc.stories)) {
    story.paragraphs.forEach((paragraph, paragraphIndex) => {
      if (styleKind === "paragraph") {
        if (paragraph.styleId === styleId) {
          references.push(`story "${story.id}" paragraph ${paragraphIndex}`);
        }
        return;
      }
      paragraph.runs.forEach((textRun, runIndex) => {
        if (textRun.styleId === styleId) {
          references.push(`story "${story.id}" paragraph ${paragraphIndex} run ${runIndex}`);
        }
      });
    });
  }
  return references;
}

function applyDeleteStyle(doc: Document, command: DeleteStyle): ApplyResult {
  const { styleKind, styleId } = command;
  assertStyleKind(styleKind, "DeleteStyle");
  if (!isNonEmptyString(styleId)) fail("missing-style", "DeleteStyle: styleId is missing");
  const map = styleKind === "paragraph" ? doc.styles.paragraph : doc.styles.character;
  if (map[styleId] === undefined) {
    fail("missing-style", `DeleteStyle: no ${styleKind} style with id "${styleId}"`);
  }
  const references = styleReferences(doc, styleKind, styleId);
  if (references.length > 0) {
    fail(
      "style-in-use",
      `DeleteStyle: ${styleKind} style "${styleId}" is still referenced by ${references.join(", ")}`,
    );
  }
  const target = styleId;
  return run(doc, (draft) => {
    // Delete the key rather than set `undefined`: the inverse patch becomes an `add`, so undo
    // restores the document exactly, key-presence included.
    if (styleKind === "paragraph") delete draft.styles.paragraph[target];
    else delete draft.styles.character[target];
  });
}

function applyLinkFrames(doc: Document, command: LinkFrames): ApplyResult {
  const { fromFrameId, toFrameId } = command;
  if (!isNonEmptyString(fromFrameId)) fail("missing-object", "LinkFrames: fromFrameId is missing");
  if (!isNonEmptyString(toFrameId)) fail("missing-object", "LinkFrames: toFrameId is missing");
  if (fromFrameId === toFrameId) {
    fail("self-link", `LinkFrames: frame "${fromFrameId}" cannot be linked to itself`);
  }
  const frames = allTextFrames(doc);
  const from = frames.get(fromFrameId);
  const to = frames.get(toFrameId);
  if (from === undefined) {
    fail("missing-object", `LinkFrames: no text frame with id "${fromFrameId}"`);
  }
  if (to === undefined) {
    fail("missing-object", `LinkFrames: no text frame with id "${toFrameId}"`);
  }
  if (chainContains(fromFrameId, toFrameId, frames)) {
    fail(
      "same-chain",
      `LinkFrames: frame "${toFrameId}" is already in the chain of "${fromFrameId}"`,
    );
  }
  if ((from.nextFrameId ?? null) !== null) {
    fail("not-chain-tail", `LinkFrames: frame "${fromFrameId}" is not the end of its chain`);
  }
  if ((to.prevFrameId ?? null) !== null) {
    fail("not-chain-head", `LinkFrames: frame "${toFrameId}" is not the start of its chain`);
  }
  return run(doc, (draft) => {
    const draftFrames = allTextFrames(draft);
    const draftFrom = draftFrames.get(fromFrameId);
    const draftTo = draftFrames.get(toFrameId);
    if (draftFrom !== undefined && draftTo !== undefined) {
      draftFrom.nextFrameId = toFrameId;
      draftTo.prevFrameId = fromFrameId;
    }
  });
}

function applyUnlinkFrames(doc: Document, command: UnlinkFrames): ApplyResult {
  if (!isNonEmptyString(command.frameId))
    fail("missing-object", "UnlinkFrames: frameId is missing");
  const frame = allTextFrames(doc).get(command.frameId);
  if (frame === undefined) {
    fail("missing-object", `UnlinkFrames: no text frame with id "${command.frameId}"`);
  }
  const nextId = frame.nextFrameId ?? null;
  if (nextId === null) {
    fail(
      "no-link-to-unlink",
      `UnlinkFrames: frame "${command.frameId}" has no next frame to unlink from`,
    );
  }
  return run(doc, (draft) => {
    const draftFrames = allTextFrames(draft);
    const draftFrame = draftFrames.get(command.frameId);
    if (draftFrame !== undefined) draftFrame.nextFrameId = null;
    const draftNext = draftFrames.get(nextId);
    if (draftNext !== undefined) draftNext.prevFrameId = null;
  });
}

/**
 * Assigns (or clears) one page's master page.
 *
 * The page must exist and a non-null master must exist in `document.masterPages`; both failures are
 * named `CommandError`s raised before the recipe runs, so the document is untouched. Clearing uses
 * `null` rather than deleting the key: the page schema already models "no master" as
 * `null | undefined`, and an undo restores the exact previous value (or removes the key) through
 * Immer's inverse patch.
 */
function applyAssignMasterPage(doc: Document, command: AssignMasterPage): ApplyResult {
  const { pageId, masterPageId } = command;
  if (!isNonEmptyString(pageId)) fail("missing-page", "AssignMasterPage: pageId is missing");
  if (!doc.pages.some((page) => page.id === pageId)) {
    fail("missing-page", `AssignMasterPage: no page with id "${pageId}"`);
  }
  if (masterPageId !== null) {
    if (!isNonEmptyString(masterPageId)) {
      fail("invalid-command", "AssignMasterPage: masterPageId must be a non-empty string or null");
    }
    if (!Object.prototype.hasOwnProperty.call(doc.masterPages, masterPageId)) {
      fail("missing-master-page", `AssignMasterPage: no master page with id "${masterPageId}"`);
    }
  }
  return run(doc, (draft) => {
    const page = draft.pages.find((candidate) => candidate.id === pageId);
    if (page === undefined) return;
    page.masterPageId = masterPageId;
  });
}

// ---------------------------------------------------------------------------------------------
// Master page lifecycle: create, update, delete (issue #197)
// ---------------------------------------------------------------------------------------------

/** Every object id in the document, pages and master pages alike, groups descended. */
function documentObjectIds(doc: Document): Set<string> {
  const ids = new Set<string>();
  for (const page of doc.pages) collectObjectIds(page.objects, ids);
  for (const master of Object.values(doc.masterPages)) collectObjectIds(master.objects, ids);
  return ids;
}

/** The first object id used twice in `objects` (groups descended), or `null` when all are unique. */
function findDuplicateObjectId(objects: readonly PageObject[]): string | null {
  const seen = new Set<string>();
  const walk = (list: readonly PageObject[]): string | null => {
    for (const object of list) {
      if (seen.has(object.id)) return object.id;
      seen.add(object.id);
      if (object.type === "group") {
        const duplicate = walk(object.children);
        if (duplicate !== null) return duplicate;
      }
    }
    return null;
  };
  return walk(objects);
}

/**
 * Refuses a new master page whose objects would break a cross-object invariant: a text frame must
 * name an existing story, an image frame an existing asset, and a frame link must point at a real
 * frame and be mirrored by that frame's opposite pointer with the same story — the same rules
 * `validateDocument` checks, raised here so the document never reaches an invalid state.
 */
function assertMasterObjectsSound(doc: Document, objects: readonly PageObject[]): void {
  const frames = new Map<string, TextFrameObject>();
  collectTextFrames(objects as PageObject[], frames);
  for (const frame of frames.values()) {
    if (!Object.hasOwn(doc.stories, frame.storyId)) {
      fail(
        "missing-story",
        `CreateMasterPage: text frame "${frame.id}" references missing story "${frame.storyId}"`,
      );
    }
  }
  const assetIds = new Set<string>();
  collectAssetIds(objects, assetIds);
  for (const assetId of assetIds) {
    if (!Object.hasOwn(doc.assets, assetId)) {
      fail("missing-asset", `CreateMasterPage: image frame references missing asset "${assetId}"`);
    }
  }

  const known = allTextFrames(doc);
  for (const frame of frames.values()) known.set(frame.id, frame);
  for (const frame of frames.values()) {
    for (const [field, id] of [
      ["nextFrameId", frame.nextFrameId],
      ["prevFrameId", frame.prevFrameId],
    ] as const) {
      if (id === undefined || id === null) continue;
      const target = known.get(id);
      if (target === undefined) {
        fail(
          "missing-object",
          `CreateMasterPage: frame "${frame.id}" points to missing frame "${id}" via ${field}`,
        );
      }
      const mirror = field === "nextFrameId" ? target.prevFrameId : target.nextFrameId;
      if ((mirror ?? null) !== frame.id) {
        fail(
          "invalid-command",
          `CreateMasterPage: frame "${frame.id}" points to "${id}" via ${field} but "${id}" does not point back`,
        );
      }
      if (target.storyId !== frame.storyId) {
        fail(
          "invalid-command",
          `CreateMasterPage: linked frames "${frame.id}" and "${id}" must share one story`,
        );
      }
    }
  }
}

/**
 * Creates a master page. Every check runs before the Immer recipe, so a refused command leaves the
 * document untouched; undo deletes the key through the inverse patch.
 */
function applyCreateMasterPage(doc: Document, command: CreateMasterPage): ApplyResult {
  const parsed = MasterPageSchema.safeParse(command.masterPage);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-master-page",
      `CreateMasterPage: master page is not valid — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }
  const master = parsed.data as MasterPage;
  if (Object.prototype.hasOwnProperty.call(doc.masterPages, master.id)) {
    fail(
      "master-page-exists",
      `CreateMasterPage: a master page with id "${master.id}" already exists`,
    );
  }
  const duplicate = findDuplicateObjectId(master.objects);
  if (duplicate !== null) {
    fail(
      "object-exists",
      `CreateMasterPage: object id "${duplicate}" is used more than once in the master page`,
    );
  }
  const taken = documentObjectIds(doc);
  const created = new Set<string>();
  collectObjectIds(master.objects, created);
  for (const id of created) {
    if (taken.has(id)) {
      fail("object-exists", `CreateMasterPage: object id "${id}" already exists in the document`);
    }
  }
  assertMasterObjectsSound(doc, master.objects);

  return run(doc, (draft) => {
    draft.masterPages[master.id] = master;
  });
}

/**
 * Renames a master page and/or toggles its watermark flag. `patch` is partial and merged onto the
 * stored master; the merged value is re-validated, so a blank name or a non-boolean watermark is
 * refused before anything is written. Only the fields present in `patch` are assigned, so the
 * patches (and their inverses) stay minimal.
 */
function applyUpdateMasterPage(doc: Document, command: UpdateMasterPage): ApplyResult {
  const { masterPageId, patch } = command;
  if (!isNonEmptyString(masterPageId)) {
    fail("missing-master-page", "UpdateMasterPage: masterPageId is missing");
  }
  const existing = doc.masterPages[masterPageId];
  if (existing === undefined) {
    fail("missing-master-page", `UpdateMasterPage: no master page with id "${masterPageId}"`);
  }
  if (!isPlainObject(patch)) {
    fail("invalid-command", "UpdateMasterPage: patch must be a plain object");
  }
  if (Object.keys(patch).length === 0) {
    fail("invalid-command", "UpdateMasterPage: patch must set name or watermark");
  }
  for (const [field, value] of Object.entries(patch)) {
    if (field !== "name" && field !== "watermark") {
      fail(
        "invalid-master-page",
        `UpdateMasterPage: unknown master page field "${field}" (allowed: name, watermark)`,
      );
    }
    if (value === undefined) {
      fail("invalid-master-page", `UpdateMasterPage: field "${field}" may not be undefined`);
    }
  }
  const parsed = MasterPageSchema.safeParse({ ...existing, ...patch });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-master-page",
      `UpdateMasterPage: merged master page is invalid — ${
        first ? `${first.path.join(".") || "<root>"}: ${first.message}` : "unknown issue"
      }`,
    );
  }
  const name = patch.name;
  const watermark = patch.watermark;
  return run(doc, (draft) => {
    const target = draft.masterPages[masterPageId];
    if (target === undefined) return;
    if (name !== undefined) target.name = name;
    if (watermark !== undefined) target.watermark = watermark;
  });
}

/**
 * Deletes a master page. Refused while any page still assigns it, naming those pages: a dangling
 * `masterPageId` is an invariant error, so the caller clears the assignments first and each of those
 * steps stays individually undoable. The key is removed (never set to `undefined`) so undo restores
 * the exact prior document, key-presence included.
 */
function applyDeleteMasterPage(doc: Document, command: DeleteMasterPage): ApplyResult {
  const { masterPageId } = command;
  if (!isNonEmptyString(masterPageId)) {
    fail("missing-master-page", "DeleteMasterPage: masterPageId is missing");
  }
  if (!Object.prototype.hasOwnProperty.call(doc.masterPages, masterPageId)) {
    fail("missing-master-page", `DeleteMasterPage: no master page with id "${masterPageId}"`);
  }
  const assignees = doc.pages
    .filter((page) => page.masterPageId === masterPageId)
    .map((page) => `page "${page.id}"`);
  if (assignees.length > 0) {
    fail(
      "master-page-in-use",
      `DeleteMasterPage: master page "${masterPageId}" is still assigned to ${assignees.join(
        ", ",
      )} (clear those assignments first)`,
    );
  }
  return run(doc, (draft) => {
    delete draft.masterPages[masterPageId];
  });
}

// ---------------------------------------------------------------------------------------------
// Object creation, stacking, locking and grouping (issue #27)
// ---------------------------------------------------------------------------------------------

/** Kinds `CreateObject` accepts, in the order the toolbar offers them. */
const CREATABLE_KINDS: readonly CreatableKind[] = [
  "text",
  "image",
  "rect",
  "ellipse",
  "line",
  "arrow",
  "polygon",
  "star",
  "table",
];

/** Default box size per creatable kind, in points. */
const CREATE_SIZE: Readonly<Record<CreatableKind, { width: number; height: number }>> = {
  rect: { width: 180, height: 120 },
  ellipse: { width: 180, height: 120 },
  line: { width: 180, height: 0 },
  arrow: { width: 180, height: 0 },
  polygon: { width: 180, height: 120 },
  star: { width: 180, height: 120 },
  text: { width: 180, height: 120 },
  image: { width: 180, height: 120 },
  table: { width: 180, height: 68 },
};

/**
 * The default width/height `CreateObject` uses for `kind`, in points. The editor's insert tools
 * centre a new object using these numbers, so the placement and the command cannot drift apart.
 */
export function createObjectSize(kind: CreatableKind): { width: number; height: number } {
  const size = CREATE_SIZE[kind];
  return { width: size.width, height: size.height };
}

/** The basic table `CreateObject` authors: 3 × 3 cells, a header row, 60 pt columns. */
const CREATE_TABLE_ROWS = 3;
const CREATE_TABLE_COLS = 3;
const CREATE_TABLE_HEADER_HEIGHT_PT = 24;
/** Sides of the default `polygon` (a hexagon). */
const CREATE_POLYGON_SIDES = 6;

/** Colours and strokes the toolbar objects are created with (a sane, visible default). */
const CREATE_FILL = "#cbd5e1";
const CREATE_STROKE = "#111827";
const CREATE_TABLE_BORDER = "#111827";
const CREATE_TABLE_HEADER_FILL = "#e2e8f0";

function applyCreateObject(doc: Document, command: CreateObject): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "CreateObject: pageId is missing");
  if (!isNonEmptyString(command.id)) fail("invalid-command", "CreateObject: id is missing");
  if (!CREATABLE_KINDS.includes(command.kind)) {
    fail("invalid-command", `CreateObject: unknown kind ${JSON.stringify(command.kind)}`);
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `CreateObject: no page with id "${command.pageId}"`);
  }
  const used = new Set<string>();
  collectObjectIds(page.objects, used);
  if (used.has(command.id)) {
    fail("object-exists", `CreateObject: object id "${command.id}" already exists on the page`);
  }
  for (const [name, value] of [
    ["x", command.x],
    ["y", command.y],
    ["width", command.width],
    ["height", command.height],
  ] as const) {
    if (value !== undefined && !isFiniteNumber(value)) {
      fail("invalid-geometry", `CreateObject: ${name} must be a finite number in points`);
    }
  }
  const defaults = CREATE_SIZE[command.kind];
  const width = command.width ?? defaults.width;
  const height = command.height ?? defaults.height;
  if (width < 0 || height < 0) {
    fail("invalid-geometry", "CreateObject: width and height must be non-negative");
  }
  // Lines and arrows may collapse one axis (the schema/invariants allow exactly that); every other
  // kind needs two real dimensions. A table also needs a whole point per column.
  const zeroHeight = command.kind === "line" || command.kind === "arrow";
  if (width < 1 || height < (zeroHeight ? 0 : 1)) {
    fail(
      "invalid-geometry",
      `CreateObject: a ${command.kind} needs a width >= 1 pt and a height >= ${zeroHeight ? 0 : 1} pt (got ${width} × ${height})`,
    );
  }
  if (command.kind === "table" && width < CREATE_TABLE_COLS) {
    fail(
      "invalid-geometry",
      `CreateObject: a table needs at least ${CREATE_TABLE_COLS} pt of width so every column keeps 1 pt (got ${width})`,
    );
  }
  if (command.text !== undefined && typeof command.text !== "string") {
    fail("invalid-command", "CreateObject: text must be a string");
  }

  const common = {
    id: command.id,
    x: command.x ?? 0,
    y: command.y ?? 0,
    width,
    height,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none" as const, marginPt: 6 },
    ...(command.name === undefined ? {} : { name: command.name }),
  };

  let record: Record<string, unknown>;
  let story: Story | undefined;
  let newAsset: AssetEntry | undefined;
  switch (command.kind) {
    case "rect":
    case "ellipse": {
      record = {
        ...common,
        type: "shape",
        shapeKind: command.kind,
        fillColor: CREATE_FILL,
        strokeColor: null,
        strokeWidthPt: 0,
      };
      break;
    }
    case "line":
    case "arrow": {
      record = {
        ...common,
        type: "shape",
        shapeKind: command.kind,
        fillColor: null,
        strokeColor: CREATE_STROKE,
        strokeWidthPt: 1,
      };
      break;
    }
    case "polygon": {
      record = {
        ...common,
        type: "shape",
        shapeKind: "polygon",
        polygonSides: CREATE_POLYGON_SIDES,
        fillColor: CREATE_FILL,
        strokeColor: null,
        strokeWidthPt: 0,
      };
      break;
    }
    case "table": {
      // Every column and row keeps its own size; the header row is taller and tinted so a fresh
      // table reads as a table rather than a grid of equal boxes.
      const headerHeight = Math.min(CREATE_TABLE_HEADER_HEIGHT_PT, height);
      const rowHeight = (height - headerHeight) / (CREATE_TABLE_ROWS - 1);
      record = {
        ...common,
        type: "table",
        rows: CREATE_TABLE_ROWS,
        cols: CREATE_TABLE_COLS,
        colWidthsPt: Array.from({ length: CREATE_TABLE_COLS }, () => width / CREATE_TABLE_COLS),
        rowHeightsPt: Array.from({ length: CREATE_TABLE_ROWS }, (_, row) =>
          row === 0 ? headerHeight : rowHeight,
        ),
        cells: Array.from({ length: CREATE_TABLE_ROWS }, () =>
          Array.from({ length: CREATE_TABLE_COLS }, () => ({
            text: "",
            style: {},
            align: "left" as const,
          })),
        ),
        borderColor: CREATE_TABLE_BORDER,
        borderWidthPt: 1,
        headerRowFill: CREATE_TABLE_HEADER_FILL,
      };
      break;
    }
    case "star": {
      record = {
        ...common,
        type: "shape",
        shapeKind: "star",
        starPoints: 5,
        starInnerRadiusRatio: 0.5,
        fillColor: "#fbbf24",
        strokeColor: null,
        strokeWidthPt: 0,
      };
      break;
    }
    case "text": {
      // Story and paragraph ids derive from the object id, so the same command always produces
      // the same document; `collectDocumentIds` keeps them clear of every existing id.
      const allUsed = collectDocumentIds(doc);
      for (const id of used) allUsed.add(id);
      const storyId = uniqueId(allUsed, `${command.id}_story`);
      const paragraphId = uniqueId(allUsed, `${storyId}_p1`);
      story = {
        id: storyId,
        paragraphs: [{ id: paragraphId, runs: [{ text: command.text ?? "" }] }],
      };
      record = {
        ...common,
        type: "text",
        storyId,
        paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
        columns: 1,
        columnGutterPt: 12,
        verticalAlign: "top",
        strokeWidthPt: 0,
      };
      break;
    }
    case "image": {
      if (command.asset !== undefined) {
        const parsedAsset = AssetEntrySchema.safeParse(command.asset);
        if (!parsedAsset.success) {
          fail(
            "invalid-image",
            `CreateObject: asset is invalid — ${parsedAsset.error.issues[0]?.message ?? "unknown issue"}`,
          );
        }
        newAsset = parsedAsset.data;
      }
      const assetId = command.assetId ?? newAsset?.id;
      const assetKnown =
        assetId !== undefined &&
        (assetId in doc.assets || (newAsset !== undefined && newAsset.id === assetId));
      if (!isNonEmptyString(assetId) || !assetKnown) {
        fail(
          "missing-asset",
          `CreateObject: an image frame needs an existing assetId or asset metadata (got ${String(assetId)})`,
        );
      }
      record = {
        ...common,
        type: "image",
        assetId,
        fit: "contain",
        cropOffsetX: 0,
        cropOffsetY: 0,
        scale: 1,
        cornerRadiusPt: 0,
        strokeWidthPt: 0,
      };
      break;
    }
  }

  const parsed = PageObjectSchema.safeParse(record);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-object",
      `CreateObject: object is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const object = parsed.data;
  const index = command.index ?? page.objects.length;
  if (!Number.isInteger(index) || index < 0 || index > page.objects.length) {
    fail(
      "invalid-command",
      `CreateObject: index ${String(index)} is out of range 0..${page.objects.length}`,
    );
  }
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    draftPage.objects.splice(index, 0, object);
    if (story !== undefined) draft.stories[story.id] = story;
    // The editor's insert-image flow declares the asset in the same atomic step; an entry the
    // document already carries is never overwritten by a fresh pick of the same bytes.
    if (newAsset !== undefined && draft.assets[newAsset.id] === undefined) {
      draft.assets[newAsset.id] = newAsset;
    }
  });
}

/**
 * Reorders `current` for `operation`. `front`/`back` move the whole selection as a block; a step
 * operation swaps each selected slot with an unselected neighbour, walking in the direction the
 * selection is moving so it passes through its neighbours rather than past them one at a time.
 */
function reordered(
  current: readonly string[],
  selected: ReadonlySet<string>,
  operation: ZOrderOperation,
): string[] {
  const next = [...current];
  if (operation === "front" || operation === "back") {
    const moving = current.filter((id) => selected.has(id));
    const rest = current.filter((id) => !selected.has(id));
    return operation === "front" ? [...rest, ...moving] : [...moving, ...rest];
  }
  if (operation === "forward") {
    for (let index = next.length - 2; index >= 0; index -= 1) {
      const here = next[index]!;
      const above = next[index + 1]!;
      if (selected.has(here) && !selected.has(above)) {
        next[index] = above;
        next[index + 1] = here;
      }
    }
    return next;
  }
  for (let index = 1; index < next.length; index += 1) {
    const here = next[index]!;
    const below = next[index - 1]!;
    if (selected.has(here) && !selected.has(below)) {
      next[index] = below;
      next[index - 1] = here;
    }
  }
  return next;
}

function applySetObjectsZOrder(doc: Document, command: SetObjectsZOrder): ApplyResult {
  if (!isNonEmptyString(command.pageId))
    fail("missing-page", "SetObjectsZOrder: pageId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `SetObjectsZOrder: no page with id "${command.pageId}"`);
  }
  if (!Array.isArray(command.objectIds) || command.objectIds.length === 0) {
    fail("invalid-command", "SetObjectsZOrder: objectIds must be a non-empty array");
  }
  if (
    command.operation !== "front" &&
    command.operation !== "back" &&
    command.operation !== "forward" &&
    command.operation !== "backward"
  ) {
    fail(
      "invalid-command",
      `SetObjectsZOrder: unknown operation ${JSON.stringify(command.operation)}`,
    );
  }
  // Resolve every id to the top-level object that owns it: z-order is a page-level property and
  // a group's children move with their group.
  const selected = new Set<string>();
  for (const id of command.objectIds) {
    if (!isNonEmptyString(id)) fail("invalid-command", "SetObjectsZOrder: objectIds must be ids");
    const owner = topLevelObject(page.objects, id);
    if (owner === undefined) {
      fail(
        "missing-object",
        `SetObjectsZOrder: page "${command.pageId}" has no object with id "${id}"`,
      );
    }
    assertUnlocked(page.objects, owner, "SetObjectsZOrder", "be re-stacked");
    selected.add(owner.id);
  }
  const current = page.objects.map((object) => object.id);
  const next = reordered(current, selected, command.operation);
  if (next.every((id, index) => id === current[index])) return run(doc, () => {});
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const ordered: PageObject[] = [];
    for (const id of next) {
      const object = draftPage.objects.find((candidate) => candidate.id === id);
      if (object !== undefined) ordered.push(object);
    }
    if (ordered.length !== draftPage.objects.length) return;
    draftPage.objects.splice(0, draftPage.objects.length, ...ordered);
  });
}

function applySetObjectLocked(doc: Document, command: SetObjectLocked): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "SetObjectLocked: pageId is missing");
  if (typeof command.locked !== "boolean") {
    fail("invalid-command", "SetObjectLocked: locked must be a boolean");
  }
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `SetObjectLocked: no page with id "${command.pageId}"`);
  }
  if (!Array.isArray(command.objectIds) || command.objectIds.length === 0) {
    fail("invalid-command", "SetObjectLocked: objectIds must be a non-empty array");
  }
  const ids = new Set<string>();
  for (const id of command.objectIds) {
    if (!isNonEmptyString(id)) fail("invalid-command", "SetObjectLocked: objectIds must be ids");
    if (findObject(page.objects, id) === undefined) {
      fail("missing-object", `SetObjectLocked: page "${command.pageId}" has no object "${id}"`);
    }
    ids.add(id);
  }
  const locked = command.locked;
  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    for (const id of ids) {
      const object = findObject(draftPage.objects, id);
      if (object !== undefined) object.locked = locked;
    }
  });
}

function applyGroupObjects(doc: Document, command: GroupObjects): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "GroupObjects: pageId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `GroupObjects: no page with id "${command.pageId}"`);
  }
  if (!Array.isArray(command.objectIds) || command.objectIds.length < 2) {
    fail("invalid-group", "GroupObjects: grouping needs at least two objects");
  }
  const ids: string[] = [];
  for (const id of command.objectIds) {
    if (!isNonEmptyString(id)) fail("invalid-group", "GroupObjects: objectIds must be ids");
    if (ids.includes(id)) fail("invalid-group", `GroupObjects: duplicate id "${id}"`);
    ids.push(id);
  }
  const container = containerOf(page.objects, ids[0]!);
  const members: PageObject[] = [];
  for (const id of ids) {
    const object = findObject(page.objects, id);
    if (object === undefined) {
      fail("missing-object", `GroupObjects: page "${command.pageId}" has no object "${id}"`);
    }
    if (containerOf(page.objects, id) !== container) {
      fail(
        "invalid-group",
        `GroupObjects: "${id}" is not a sibling of "${ids[0]}" — only objects in one list can be grouped`,
      );
    }
    assertUnlocked(page.objects, object, "GroupObjects", "be grouped");
    members.push(object);
  }

  const bounds = members.map(objectAabb);
  const minX = Math.min(...bounds.map((box) => box.x));
  const minY = Math.min(...bounds.map((box) => box.y));
  const maxX = Math.max(...bounds.map((box) => box.x + box.width));
  const maxY = Math.max(...bounds.map((box) => box.y + box.height));
  const width = maxX - minX;
  const height = maxY - minY;
  if (!(width >= 1) || !(height >= 1)) {
    fail(
      "invalid-geometry",
      `GroupObjects: the group box would be ${width} × ${height} pt — at least 1 × 1 is required`,
    );
  }

  const used = new Set<string>();
  collectObjectIds(page.objects, used);
  let groupId: string;
  if (command.groupId !== undefined) {
    if (!isNonEmptyString(command.groupId)) {
      fail("invalid-group", "GroupObjects: groupId must be a non-empty string");
    }
    if (used.has(command.groupId)) {
      fail("object-exists", `GroupObjects: object id "${command.groupId}" already exists`);
    }
    groupId = command.groupId;
  } else {
    groupId = uniqueId(used, `${ids[0]}_group`);
  }

  const children = members.map((member) => {
    const clone: Record<string, unknown> = {
      ...member,
      x: member.x - minX,
      y: member.y - minY,
    };
    if (member.type === "group") clone.children = member.children;
    return clone;
  });
  const record: Record<string, unknown> = {
    id: groupId,
    type: "group",
    x: minX,
    y: minY,
    width,
    height,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 6 },
    ...(command.name === undefined ? {} : { name: command.name }),
    children,
  };
  const parsed = PageObjectSchema.safeParse(record);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    fail(
      "invalid-group",
      `GroupObjects: resulting group is invalid — ${first ? first.message : "unknown issue"}`,
    );
  }
  const groupIdFinal = groupId;
  const memberIds = ids;

  return run(doc, (draft) => {
    const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
    if (draftPage === undefined) return;
    const target = containerOf(draftPage.objects, memberIds[0]!);
    if (target === null) return;
    const indices = memberIds
      .map((id) => target.findIndex((object) => object.id === id))
      .filter((index) => index !== -1)
      .sort((a, b) => a - b);
    if (indices.length !== memberIds.length) return;
    const highest = indices[indices.length - 1]!;
    const moving = indices.map((index) => target[index]!);
    const insertAt = highest - (indices.length - 1);
    for (let index = indices.length - 1; index >= 0; index -= 1) {
      target.splice(indices[index]!, 1);
    }
    for (const child of moving) {
      child.x -= minX;
      child.y -= minY;
    }
    const group: PageObject = {
      id: groupIdFinal,
      type: "group",
      x: minX,
      y: minY,
      width,
      height,
      rotationDeg: 0,
      opacity: 1,
      locked: false,
      visible: true,
      wrap: { mode: "none", marginPt: 6 },
      ...(command.name === undefined ? {} : { name: command.name }),
      children: moving,
    };
    target.splice(insertAt, 0, group);
  });
}

function applyUngroupObjects(doc: Document, command: UngroupObjects): ApplyResult {
  if (!isNonEmptyString(command.pageId)) fail("missing-page", "UngroupObjects: pageId is missing");
  const page = doc.pages.find((candidate) => candidate.id === command.pageId);
  if (page === undefined) {
    fail("missing-page", `UngroupObjects: no page with id "${command.pageId}"`);
  }
  if (!Array.isArray(command.groupIds) || command.groupIds.length === 0) {
    fail("invalid-command", "UngroupObjects: groupIds must be a non-empty array");
  }
  const ids: string[] = [];
  for (const id of command.groupIds) {
    if (!isNonEmptyString(id)) fail("invalid-command", "UngroupObjects: groupIds must be ids");
    if (ids.includes(id)) continue;
    const object = findObject(page.objects, id);
    if (object === undefined) {
      fail("missing-object", `UngroupObjects: page "${command.pageId}" has no object "${id}"`);
    }
    if (object.type !== "group") {
      fail("invalid-group", `UngroupObjects: object "${id}" is a ${object.type}, not a group`);
    }
    assertUnlocked(page.objects, object, "UngroupObjects", "be ungrouped");
    ids.push(id);
  }
  return run(doc, (draft) => {
    for (const groupId of ids) {
      const draftPage = draft.pages.find((candidate) => candidate.id === command.pageId);
      if (draftPage === undefined) return;
      const container = containerOf(draftPage.objects, groupId);
      if (container === null) continue;
      const index = container.findIndex((object) => object.id === groupId);
      if (index === -1) continue;
      const group = container[index]!;
      if (group.type !== "group") continue;
      const originX = group.x;
      const originY = group.y;
      const rotation = group.rotationDeg;
      const centreX = originX + group.width / 2;
      const centreY = originY + group.height / 2;
      const radians = (rotation * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      const children = group.children.map((child) => {
        let absoluteX = originX + child.x + child.width / 2;
        let absoluteY = originY + child.y + child.height / 2;
        if (rotation !== 0) {
          const dx = absoluteX - centreX;
          const dy = absoluteY - centreY;
          absoluteX = centreX + dx * cos - dy * sin;
          absoluteY = centreY + dx * sin + dy * cos;
          child.rotationDeg += rotation;
        }
        child.x = absoluteX - child.width / 2;
        child.y = absoluteY - child.height / 2;
        child.opacity = Math.min(1, Math.max(0, child.opacity * group.opacity));
        if (!group.visible) child.visible = false;
        return child;
      });
      container.splice(index, 1, ...children);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// DocumentStore — undo/redo with coalescing
// ---------------------------------------------------------------------------------------------

/** Coalescing window in milliseconds: consecutive same-kind commands on the same objects merge. */
export const DEFAULT_COALESCE_WINDOW_MS = 300;

/** Default cap on retained undo entries (coalesced drags count as one). */
export const DEFAULT_MAX_HISTORY = 500;

export interface DocumentStoreOptions {
  initialDocument: Document;
  /**
   * Injectable clock in milliseconds (e.g. a test counter). Defaults to `Date.now` — the engine
   * itself never reads the wall clock, it only calls this.
   */
  now?: () => number;
  /** Coalescing window in milliseconds (default `DEFAULT_COALESCE_WINDOW_MS`, 300). */
  coalesceWindowMs?: number;
  /**
   * Maximum number of undo entries kept (default `DEFAULT_MAX_HISTORY`, 500). When exceeded, the
   * oldest entries are dropped so a long editing session cannot grow history without bound.
   */
  maxHistory?: number;
}

/**
 * One applied command as retained in history: patches only. The `Document` it produced is never
 * stored here — keeping hundreds of full document graphs alive is a memory leak (issue #237).
 */
interface HistoryStep {
  patches: Patch[];
  inversePatches: Patch[];
}

/** A coalescable unit of history: one or more same-kind commands on the same objects. */
interface UndoEntry {
  key: string | null;
  steps: HistoryStep[];
  lastTimeMs: number;
}

export type StoreEventKind = "execute" | "undo" | "redo";

export interface StoreEvent {
  kind: StoreEventKind;
  /** The document after the operation. */
  document: Document;
  /** The patches that produced it (for undo/redo: the inverse/forward patches of the last step). */
  patches: Patch[];
  /** The patches that would restore the document to its state before the operation. */
  inversePatches: Patch[];
}

export type StoreEventListener = (event: StoreEvent) => void;

/**
 * Command-based document state with atomic undo/redo.
 *
 * Coalescing: a new command merges into the top history entry when it has the same coalescing
 * key (same command kind, same targeted object ids) and lands within `coalesceWindowMs` of the
 * entry's last command — a continuous drag therefore produces a single undo step.
 */
export class DocumentStore {
  private document: Document;
  private readonly now: () => number;
  private readonly coalesceWindowMs: number;
  private readonly maxHistory: number;
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private readonly listeners = new Set<StoreEventListener>();

  constructor(options: DocumentStoreOptions) {
    this.document = options.initialDocument;
    this.now = options.now ?? (() => Date.now());
    this.coalesceWindowMs = options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    const maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
    if (!Number.isInteger(maxHistory) || maxHistory < 1) {
      throw new RangeError(
        `DocumentStore: maxHistory must be a positive integer (got ${String(maxHistory)})`,
      );
    }
    this.maxHistory = maxHistory;
  }

  /** The current document; treat as read-only (it is the live state, not a copy). */
  getDocument(): Document {
    return this.document;
  }

  /**
   * Replaces the working document without touching the undo/redo stacks.
   *
   * Only for edits made *outside* the command engine that leave every object the recorded patches
   * could target untouched — the display unit today. A genuinely different document
   * (open, restore, new) must get a fresh store instead: its ids would not match the patches.
   */
  rebase(document: Document): void {
    this.document = document;
  }

  /** Whether `undo()` would do anything. */
  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** Whether `redo()` would do anything. */
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Number of undo entries — coalesced command runs count as one. */
  get historySize(): number {
    return this.undoStack.length;
  }

  /**
   * Validates and applies a command, pushes (or coalesces) it onto the history, and clears the
   * redo stack. Throws a `CommandError` for invalid commands, leaving the document and history
   * exactly as they were.
   */
  execute(command: Command): ApplyResult {
    const result = applyCommand(this.document, command);
    const time = this.now();
    const key = coalescingKey(command);
    // Retain only the patches: `result.document` stays alive as `this.document`, and history must
    // never pin the intermediate document graphs a drag produces (issue #237).
    const step: HistoryStep = { patches: result.patches, inversePatches: result.inversePatches };
    const top = this.undoStack[this.undoStack.length - 1];
    if (
      key !== null &&
      top !== undefined &&
      top.key === key &&
      time - top.lastTimeMs <= this.coalesceWindowMs
    ) {
      top.steps.push(step);
      top.lastTimeMs = time;
    } else {
      this.undoStack.push({ key, steps: [step], lastTimeMs: time });
      this.trimHistory();
    }
    this.redoStack = [];
    this.document = result.document;
    this.emit({ kind: "execute", ...result });
    return result;
  }

  /**
   * Applies several commands as ONE atomic history entry (#480). Find & replace uses it so a
   * Replace All spanning many stories is a single `Ctrl/Cmd+Z`.
   *
   * Every command is validated and applied in order against a local document; the recorded
   * history entry holds one step per command, so undo replays their inverse patches in reverse
   * order and redo replays the forward ones in order. If any command throws, nothing is adopted:
   * the document and both stacks stay exactly as they were. An empty array is a no-op and records
   * no history.
   */
  executeBatch(commands: readonly Command[]): ApplyResult {
    if (commands.length === 0) {
      return { document: this.document, patches: [], inversePatches: [] };
    }
    let document = this.document;
    const steps: HistoryStep[] = [];
    for (const command of commands) {
      const result = applyCommand(document, command);
      document = result.document;
      steps.push({ patches: result.patches, inversePatches: result.inversePatches });
    }
    this.undoStack.push({ key: null, steps, lastTimeMs: this.now() });
    this.trimHistory();
    this.redoStack = [];
    this.document = document;
    const patches = steps.flatMap((step) => step.patches);
    const inversePatches = [...steps].reverse().flatMap((step) => step.inversePatches);
    const applied: ApplyResult = { document, patches, inversePatches };
    this.emit({ kind: "execute", ...applied });
    return applied;
  }

  /**
   * Reverts the newest history entry (applying its inverse patches, innermost first when
   * coalesced). Returns the new document, or `null` when there is nothing to undo.
   */
  undo(): Document | null {
    const entry = this.undoStack.pop();
    if (entry === undefined) return null;
    let document = this.document;
    let patches: Patch[] = [];
    let inversePatches: Patch[] = [];
    for (const step of [...entry.steps].reverse()) {
      document = applyPatches(document, step.inversePatches);
      patches = step.inversePatches;
      inversePatches = step.patches;
    }
    this.redoStack.push(entry);
    this.document = document;
    this.emit({ kind: "undo", document, patches, inversePatches });
    return document;
  }

  /**
   * Re-applies the most recently undone entry (its forward patches, in original order).
   * Returns the new document, or `null` when there is nothing to redo.
   */
  redo(): Document | null {
    const entry = this.redoStack.pop();
    if (entry === undefined) return null;
    let document = this.document;
    let patches: Patch[] = [];
    let inversePatches: Patch[] = [];
    for (const step of entry.steps) {
      document = applyPatches(document, step.patches);
      patches = step.patches;
      inversePatches = step.inversePatches;
    }
    this.undoStack.push(entry);
    this.document = document;
    this.emit({ kind: "redo", document, patches, inversePatches });
    return document;
  }

  /** Registers a listener for execute/undo/redo events. Returns an unsubscribe function. */
  subscribe(listener: StoreEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private trimHistory(): void {
    const overflow = this.undoStack.length - this.maxHistory;
    if (overflow > 0) this.undoStack.splice(0, overflow);
  }

  private emit(event: StoreEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/**
 * The coalescing identity of a command: kind + targeted object ids. `null` for kinds that never
 * coalesce (page structural changes and frame linking).
 */
function coalescingKey(command: Command): string | null {
  switch (command.type) {
    case "MoveObjects": {
      const ids = command.objects
        .map((object) => object.id)
        .sort()
        .join(",");
      return `MoveObjects:${ids}`;
    }
    case "ResizeObject":
      return `ResizeObject:${command.objectId}`;
    case "SetObjectGeometry": {
      const ids = command.objects
        .map((object) => object.id)
        .sort()
        .join(",");
      return `SetObjectGeometry:${ids}`;
    }
    case "SetObjectStyle":
      // One undo step per edited style field: a colour picked then a width typed are two separate
      // mutations, so a single undo must revert only the second (the SPEC promises an atomic history
      // across mutations). Repeating ONE field — a colour picker dragged through its swatches — still
      // coalesces, which is what the window exists for.
      return `SetObjectStyle:${command.objectId}:${Object.keys(command.style).sort().join(",")}`;
    case "SetObjectLink":
    case "SetRunLink":
      // Attaching or clearing a link is a discrete edit: linking, re-linking and unlinking must be
      // three undo steps, never one coalesced burst.
      return null;
    case "SetTableAppearance": {
      // Same rule as `SetObjectStyle`, on the table's appearance fields (#469).
      const fields = (
        [
          "cellPaddingPt",
          "borderColor",
          "borderWidthPt",
          "headerRowFill",
          "alternatingRowFill",
        ] as const
      ).filter((field) => command[field] !== undefined);
      return `SetTableAppearance:${command.objectId}:${fields.sort().join(",")}`;
    }
    case "SetTableHeaderRows":
      // A numeric burst on one table coalesces; another table starts a new undo step.
      return `SetTableHeaderRows:${command.pageId}:${command.objectId}`;
    case "UpdateText":
      return `UpdateText:${command.storyId}`;
    case "SetTableCellText":
      // One undo step per typing burst on one cell; moving to another cell starts a new step.
      return `SetTableCellText:${command.pageId}:${command.objectId}:${command.row}:${command.column}`;
    case "MoveGuide":
      return `MoveGuide:${command.pageId}:${command.guideId}`;
    case "SetImageFit":
    case "SetImageCrop":
      return `${command.type}:${command.objectId}`;
    case "SetImageAltText":
      // A typing burst on one frame is one undo step; another frame starts a new one.
      return `SetImageAltText:${command.pageId}:${command.objectId}`;
    case "SetDocumentMetadata":
      // Coalesce while the same fields keep being written (one typing burst per field); moving to
      // another field is its own undo step, so Ctrl+Z walks back field by field.
      return `SetDocumentMetadata:${Object.keys(command.metadata).sort().join(",")}`;
    case "ReplaceImageAsset":
    case "AddFontAsset":
    case "RemoveFontAsset":
      // Declaring or dropping a font is a discrete edit: two imports must stay two undo steps.
      return null;
    case "SetParagraphDropCapLines":
      // One undo step per paragraph-and-value: picking "3 lines" then "2 lines" stays two steps.
      return `SetParagraphDropCapLines:${command.storyId}:${command.paragraphId}:${command.lines}`;
    case "SetParagraphStyleCharacterStyle":
      // Include the target style so "associate" followed by "clear" (or a switch to another
      // character style) stays two undo steps instead of collapsing into one.
      return `SetParagraphStyleCharacterStyle:${command.paragraphStyleId}:${command.characterStyleId ?? "null"}`;
    case "UpdateNamedStyle":
      return `UpdateNamedStyle:${command.styleKind}:${command.styleId}`;
    case "ApplyNamedStyle":
      // Same selection AND same target style coalesce; switching style is its own undo step.
      return `ApplyNamedStyle:${command.styleKind}:${command.storyId}:${command.paragraphIds.join(
        ",",
      )}:${command.runIndices?.join(",") ?? "*"}:${command.styleId ?? "null"}`;
    case "AddTableRow":
    case "RemoveTableRow":
    case "AddTableColumn":
    case "RemoveTableColumn":
    case "ResizeTableGrid":
    case "MoveTableRow":
    case "MoveTableColumn":
    case "MergeTableCells":
    case "SplitTableCell":
      // Structural edits are discrete: two inserts must stay two undo steps, never one drag step.
      return null;
    case "AddPage":
    case "DuplicatePage":
    case "DeletePage":
    case "ReorderPage":
    case "SetPageSetup":
    case "SetDocumentTitle":
    case "AddGuide":
    case "RemoveGuide":
    case "AddObjects":
    case "CreateObject":
    case "DeleteObjects":
    case "SetObjectsZOrder":
    case "SetObjectLocked":
    case "GroupObjects":
    case "UngroupObjects":
    case "CreateStyle":
    case "DeleteStyle":
    case "LinkFrames":
    case "UnlinkFrames":
    case "AssignMasterPage":
      return null;
    case "CreateMasterPage":
    case "DeleteMasterPage":
      // Structural edits are discrete: two creates (or deletes) must stay two undo steps.
      return null;
    case "UpdateMasterPage":
      // A renaming burst on one master coalesces; switching to another master starts a new step.
      return `UpdateMasterPage:${command.masterPageId}`;
    case "ApplyBusinessInfo":
      // Applying a profile is a discrete edit: two applies must stay two undo steps.
      return null;
    case "SwapPalette":
      // A theme swap recolours the whole document; two swaps must stay two undo steps.
      return null;
  }
}
