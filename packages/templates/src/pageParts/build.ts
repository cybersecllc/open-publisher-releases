/**
 * Turning a Page Part spec into page objects (#263) — the one code path every part shares.
 *
 * The builder is deliberately the only place that knows how a spec becomes a document: it derives
 * every id from the caller's prefix, authors a story per text block, resolves the palette, and
 * fits the design box into the page's margin box. Insertion is then a single `AddObjects` command,
 * so a part lands as one group and leaves in one Ctrl+Z.
 *
 * ## Fitting
 *
 * A part is designed at a comfortable size (a 504 pt banner, a 240 pt pull quote). Dropped on a
 * page whose printable area is smaller, it is **shrunk uniformly** rather than refused: the schema
 * would reject a 0 pt object, and silently dropping the user's click would be worse than a small
 * part. Shrinking never goes below {@link MIN_PART_SCALE}, so on a pathological page the part stays
 * legible but may overhang the sheet; it is still a valid group, and `fitted` reports the shrink so
 * the UI can say so. Nothing here can produce zero objects.
 */
import {
  PageObjectSchema,
  StorySchema,
  type AddObjects,
  type GroupObject,
  type PageObject,
  type PageSetup,
  type Story,
} from "@opub/core";

import { pagePartSpec, type PagePartId, type PagePartOptions } from "./parts.js";
import type { CalendarMonth } from "./calendar.js";
import type {
  PagePartSpec,
  PartBox,
  PartColor,
  PartParagraph,
  PartShapeBlock,
  PartTableBlock,
  PartTextBlock,
} from "./spec.js";

/** The accent the parts are painted with unless the caller overrides it. */
export const DEFAULT_PART_ACCENT = "#1d4ed8";

/** The smallest uniform shrink a part takes; below this it stays legible but may overhang. */
export const MIN_PART_SCALE = 0.1;

/** The schema's floor for every non-line object, in points. */
const MIN_OBJECT_PT = 1;

/** The schema's floor for a run's font size, in points. */
const MIN_FONT_PT = 0.1;

/** Token colours that do not depend on the caller's accent. */
const PALETTE: Readonly<Record<string, string>> = {
  "$accent-soft": "#e8eefb",
  $ink: "#1f2937",
  $muted: "#4b5563",
  $rule: "#d1d5db",
  $tint: "#f3f4f6",
  $paper: "#ffffff",
  $white: "#ffffff",
  "$white-soft": "#e8eef7",
};

/** The printable rectangle of one page, in page coordinates (points). */
export interface MarginBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The active page's margin box.
 *
 * Mirrors `pageSides` in `apps/web/src/state/pageLayout.ts` for a plain `PageSetup` (that helper
 * takes a whole document): page 0 is a recto, and a facing-page verso swaps inside/outside. The
 * unit test compares the two on facing-page documents so they cannot drift.
 */
export function marginBoxForPage(pageSetup: PageSetup, pageIndex = 0): MarginBox {
  const { margins, facingPages } = pageSetup;
  const verso = facingPages && Math.abs(pageIndex % 2) === 1;
  const left = verso ? margins.outside : margins.inside;
  const right = verso ? margins.inside : margins.outside;
  return {
    x: left,
    y: margins.top,
    width: Math.max(0, pageSetup.widthPt - left - right),
    height: Math.max(0, pageSetup.heightPt - margins.top - margins.bottom),
  };
}

/** Resolve a palette token against the caller's accent; anything else is already a literal. */
function color(value: PartColor | null | undefined, accent: string): string {
  if (value === null || value === undefined) return accent;
  if (value === "$accent") return accent;
  return PALETTE[value] ?? value;
}

/** A nullable colour, preserving `null` (\"no fill\") and `undefined` (\"inherit\"). */
function nullableColor(
  value: PartColor | null | undefined,
  accent: string,
): string | null | undefined {
  if (value === null || value === undefined) return value;
  return color(value, accent);
}

/** Scale a length, keeping a non-line object above the schema's 1 pt minimum. */
function size(lengthPt: number, scale: number): number {
  return Math.max(MIN_OBJECT_PT, finitePt(lengthPt * scale));
}

/** Scale a length that is allowed to collapse to zero — a line's thin axis. */
function lineSize(lengthPt: number, scale: number): number {
  return Math.max(0, finitePt(lengthPt * scale));
}

/** Scale a font size, keeping it above the schema's floor. */
function fontSize(sizePt: number, scale: number): number {
  return Math.max(MIN_FONT_PT, finitePt(sizePt * scale));
}

/**
 * Coerce to a finite coordinate. The schema types every point value as `z.number().finite()`, so a
 * degenerate page (a zero-sized margin box, a NaN from a caller's page setup) must never leak a
 * `NaN`/`Infinity` into an object: it becomes `0`, which the clamps above then lift to a valid box.
 */
function finitePt(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function scaledBox(box: PartBox, scale: number): PartBox {
  return {
    x: finitePt(box.x * scale),
    y: finitePt(box.y * scale),
    width: size(box.width, scale),
    height: size(box.height, scale),
  };
}

function scaledStory(
  storyId: string,
  paragraphs: readonly PartParagraph[],
  scale: number,
  accent: string,
): Story {
  return StorySchema.parse({
    id: storyId,
    paragraphs: paragraphs.map((paragraph, index) => ({
      id: `${storyId}_p${String(index + 1)}`,
      ...(paragraph.align === undefined ? {} : { align: paragraph.align }),
      ...(paragraph.lineHeight === undefined ? {} : { lineHeight: paragraph.lineHeight }),
      ...(paragraph.spaceBeforePt === undefined
        ? {}
        : { spaceBeforePt: paragraph.spaceBeforePt * scale }),
      ...(paragraph.spaceAfterPt === undefined
        ? {}
        : { spaceAfterPt: paragraph.spaceAfterPt * scale }),
      ...(paragraph.listType === undefined ? {} : { listType: paragraph.listType }),
      runs: [
        {
          text: paragraph.text,
          fontFamily: paragraph.fontFamily,
          fontSizePt: fontSize(paragraph.fontSizePt, scale),
          ...(paragraph.fontWeight === undefined ? {} : { fontWeight: paragraph.fontWeight }),
          ...(paragraph.italic === undefined ? {} : { italic: paragraph.italic }),
          color: color(paragraph.color, accent),
        },
      ],
    })),
  });
}

function textObject(
  id: string,
  block: PartTextBlock,
  storyId: string,
  scale: number,
  accent: string,
): Record<string, unknown> {
  const box = scaledBox(block.box, scale);
  const padding = block.paddingPt;
  return {
    id,
    type: "text",
    name: block.name,
    ...box,
    storyId,
    verticalAlign: block.verticalAlign ?? "top",
    ...(padding === undefined
      ? {}
      : {
          paddingPt: {
            top: (padding.top ?? 0) * scale,
            right: (padding.right ?? 0) * scale,
            bottom: (padding.bottom ?? 0) * scale,
            left: (padding.left ?? 0) * scale,
          },
        }),
    ...(block.fillColor === undefined ? {} : { fillColor: nullableColor(block.fillColor, accent) }),
  };
}

function shapeObject(
  id: string,
  block: PartShapeBlock,
  scale: number,
  accent: string,
): Record<string, unknown> {
  const isLine = block.shape === "line";
  const box = isLine
    ? {
        x: finitePt(block.box.x * scale),
        y: finitePt(block.box.y * scale),
        width: lineSize(block.box.width, scale),
        height: lineSize(block.box.height, scale),
      }
    : scaledBox(block.box, scale);
  return {
    id,
    type: "shape",
    shapeKind: isLine ? "line" : "rect",
    name: block.name,
    ...box,
    ...(block.cornerRadiusPt === undefined ? {} : { cornerRadiusPt: block.cornerRadiusPt * scale }),
    ...(block.fillColor === undefined ? {} : { fillColor: nullableColor(block.fillColor, accent) }),
    ...(block.strokeColor === undefined
      ? {}
      : { strokeColor: nullableColor(block.strokeColor, accent) }),
    ...(block.strokeWidthPt === undefined ? {} : { strokeWidthPt: block.strokeWidthPt }),
    ...(block.strokeDash === undefined ? {} : { strokeDash: [...block.strokeDash] }),
  };
}

function tableObject(
  id: string,
  block: PartTableBlock,
  scale: number,
  accent: string,
): Record<string, unknown> {
  if (block.rows.length !== block.rowHeightsPt.length) {
    throw new Error(
      `Page part table "${block.name}" declares ${String(block.rowHeightsPt.length)} rows but ${String(block.rows.length)} cell rows`,
    );
  }
  block.rows.forEach((row, index) => {
    if (row.length !== block.columnWidthsPt.length) {
      throw new Error(
        `Page part table "${block.name}" row ${String(index)} has ${String(row.length)} cells, expected ${String(block.columnWidthsPt.length)}`,
      );
    }
  });
  const colWidthsPt = block.columnWidthsPt.map((width) => size(width, scale));
  const rowHeightsPt = block.rowHeightsPt.map((height) => size(height, scale));
  return {
    id,
    type: "table",
    name: block.name,
    x: finitePt(block.box.x * scale),
    y: finitePt(block.box.y * scale),
    // The table's drawable size is the sum of its tracks; the shape rules require the two to agree.
    width: colWidthsPt.reduce((sum, width) => sum + width, 0),
    height: rowHeightsPt.reduce((sum, height) => sum + height, 0),
    // `rows`/`cols` are part of the format, not derivable by a reader: `validateDocument` checks the
    // declared counts against the tracks and cells, so the builder must author them, not omit them.
    rows: block.rows.length,
    cols: block.columnWidthsPt.length,
    colWidthsPt,
    rowHeightsPt,
    cells: block.rows.map((row) =>
      row.map((cell) => ({
        text: cell.text,
        ...(cell.align === undefined ? {} : { align: cell.align }),
        style: {
          ...(cell.fontFamily === undefined ? {} : { fontFamily: cell.fontFamily }),
          ...(cell.fontSizePt === undefined
            ? {}
            : { fontSizePt: fontSize(cell.fontSizePt, scale) }),
          ...(cell.fontWeight === undefined ? {} : { fontWeight: cell.fontWeight }),
          ...(cell.color === undefined ? {} : { color: color(cell.color, accent) }),
        },
        ...(cell.fillColor === undefined
          ? {}
          : { fillColor: nullableColor(cell.fillColor, accent) }),
      })),
    ),
    borderColor: color(block.borderColor, accent),
    ...(block.borderWidthPt === undefined ? {} : { borderWidthPt: block.borderWidthPt }),
    ...(block.headerRowFill === undefined
      ? {}
      : { headerRowFill: nullableColor(block.headerRowFill, accent) }),
    ...(block.alternatingRowFill === undefined
      ? {}
      : { alternatingRowFill: nullableColor(block.alternatingRowFill, accent) }),
  };
}

export interface BuildPagePartRequest {
  /** Which built-in part to build. */
  readonly partId: PagePartId;
  /** Id prefix for the group, every child and every story; must be unique per insertion. */
  readonly id: string;
  /** Page setup the margin box comes from. */
  readonly pageSetup: PageSetup;
  /** Zero-based page index, so facing pages mirror their inside/outside margins. Defaults to 0. */
  readonly pageIndex?: number;
  /** Accent colour (`#RRGGBB`) driving `$accent`; defaults to {@link DEFAULT_PART_ACCENT}. */
  readonly accentColor?: string;
  /**
   * The month the Monthly Calendar part draws (#490); ignored by every other part. Same month in,
   * same grid out — the builder never reads a clock.
   */
  readonly calendar?: CalendarMonth;
}

/** A built part: the group to insert, the stories its frames name, and how it fitted. */
export interface BuiltPagePart {
  readonly group: GroupObject;
  readonly stories: Record<string, Story>;
  /** Uniform scale applied to the design box; `1` means it was placed at its designed size. */
  readonly scale: number;
  /** True when the page's margin box was too small and the part had to shrink. */
  readonly fitted: boolean;
  /** The group's box in page coordinates. */
  readonly box: PartBox;
}

/** Resolve a part id to its spec, throwing the way `createTemplate` does for an unknown id. */
function requiredSpec(partId: PagePartId, options?: PagePartOptions): PagePartSpec {
  const spec = pagePartSpec(partId, options);
  if (spec === undefined) {
    throw new Error(`Unknown page part id "${String(partId)}"`);
  }
  return spec;
}

/** Builds the part's objects and stories without touching a document. */
export function buildPagePart(request: BuildPagePartRequest): BuiltPagePart {
  const spec = requiredSpec(
    request.partId,
    request.calendar === undefined ? undefined : { calendar: request.calendar },
  );
  const accent = request.accentColor ?? DEFAULT_PART_ACCENT;
  const margin = marginBoxForPage(request.pageSetup, request.pageIndex ?? 0);

  // `Math.max(1, …)` keeps a degenerate margin box (or a zero-margin page) from dividing by zero.
  const fit = Math.min(
    1,
    Math.max(1, finitePt(margin.width)) / Math.max(1, finitePt(spec.widthPt)),
    Math.max(1, finitePt(margin.height)) / Math.max(1, finitePt(spec.heightPt)),
  );
  const scale = Math.max(MIN_PART_SCALE, finitePt(fit));

  const stories: Record<string, Story> = {};
  const children: Record<string, unknown>[] = [];
  let textBlocks = 0;

  spec.blocks.forEach((block, index) => {
    const id = `${request.id}_${String(index + 1)}`;
    switch (block.kind) {
      case "text": {
        textBlocks += 1;
        const storyId = `${request.id}_s${String(textBlocks)}`;
        stories[storyId] = scaledStory(storyId, block.paragraphs, scale, accent);
        children.push(textObject(id, block, storyId, scale, accent));
        return;
      }
      case "shape":
        children.push(shapeObject(id, block, scale, accent));
        return;
      case "table":
        children.push(tableObject(id, block, scale, accent));
        return;
    }
  });

  const width = size(spec.widthPt, scale);
  const height = size(spec.heightPt, scale);
  const x = place(margin.x, request.pageSetup.widthPt, width);
  const y = place(margin.y, request.pageSetup.heightPt, height);

  // Parsed, not assembled by hand: the group and its children come back with every schema default
  // filled, so `validateDocument` never sees a half-authored object (#263 acceptance).
  const group = PageObjectSchema.parse({
    id: request.id,
    type: "group",
    name: spec.groupName,
    x,
    y,
    width,
    height,
    children,
  }) as GroupObject;

  return {
    group,
    stories,
    scale,
    fitted: scale < 1,
    box: { x, y, width, height },
  };
}

/**
 * Where the part's origin goes: the margin box corner, pulled back inside the page when the part
 * (at its scale floor) is wider or taller than the page itself. A part never starts off-page.
 */
function place(origin: number, pageSize: number, partSize: number): number {
  const from = finitePt(origin);
  const room = finitePt(pageSize) - finitePt(partSize);
  return Math.max(0, Math.min(from, room));
}

export interface PagePartInsertRequest extends BuildPagePartRequest {
  /** Page the part goes on. */
  readonly pageId: string;
  /** Insertion position; omitted means on top of the page's existing objects. */
  readonly index?: number;
}

/**
 * The single undoable command that inserts a part.
 *
 * One `AddObjects` carrying the group and its stories: the frames cannot be inserted without the
 * text they name, and the engine applies both atomically, so Ctrl+Z takes the whole part back.
 */
export function pagePartCommand(request: PagePartInsertRequest): AddObjects {
  const part = buildPagePart(request);
  return {
    type: "AddObjects",
    pageId: request.pageId,
    objects: [part.group],
    stories: part.stories,
    ...(request.index === undefined ? {} : { index: request.index }),
  };
}

/** Every object in a built part, flattened (the group first, then its children). */
export function partObjects(part: BuiltPagePart): PageObject[] {
  return [part.group, ...part.group.children];
}
