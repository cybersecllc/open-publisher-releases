/**
 * Insert → Page Parts… (issue #263): the editor-side half of the Page Parts gallery.
 *
 * The parts themselves are data in `@opub/templates` (`PAGE_PARTS`) and one builder
 * (`buildPagePart`) turns a spec into a group plus its stories. This module adds only what the
 * editor needs on top of that, and nothing that duplicates it:
 *
 * - {@link PAGE_PART_GALLERY} — the catalogue in gallery order, with the spec each card previews;
 * - {@link pagePartInsert} — one `AddObjects` command per insertion plus the group id to select;
 * - {@link pagePartPreview} — a thumbnail built from the *same* objects the insert produces, so the
 *   card cannot show a part the document would not get (the page-border gallery's rule, #267).
 *
 * Geometry stays in the builder: a preview is the built group's own children in the part's design
 * box, never a second model of the layout.
 */
import type { AddObjects, PageObject, PageSetup, Story } from "@opub/core";
import {
  DEFAULT_PART_ACCENT,
  PAGE_PARTS,
  buildPagePart,
  pagePartCommand,
  pagePartSpec,
  type BuiltPagePart,
  type CalendarMonth,
  type PagePartId,
  type PagePartSpec,
} from "@opub/templates";

/** One gallery card: the id the dialog dispatches, the copy it shows, and the spec it previews. */
export interface PagePartGalleryEntry {
  readonly id: PagePartId;
  readonly title: string;
  readonly description: string;
  readonly spec: PagePartSpec<PagePartId>;
}

/** Every built-in part, in gallery order (Pull Quote first, as the issue lists them). */
export const PAGE_PART_GALLERY: readonly PagePartGalleryEntry[] = PAGE_PARTS.map((spec) => ({
  id: spec.id,
  title: spec.title,
  description: spec.description,
  spec,
}));

/** The gallery's ids, in the same order — handy for tests and for a keyboard walk. */
export const PAGE_PART_GALLERY_IDS: readonly PagePartId[] = PAGE_PART_GALLERY.map(
  (entry) => entry.id,
);

/** The builder's default accent, re-exported so the dialog and the inserts cannot disagree. */
export { DEFAULT_PART_ACCENT } from "@opub/templates";

/** The entry for `id`, or `undefined` for an id this build does not know. */
export function pagePartEntry(id: string): PagePartGalleryEntry | undefined {
  return PAGE_PART_GALLERY.find((entry) => entry.id === id);
}

export interface PagePartInsertRequest {
  /** Which built-in part to insert. */
  readonly partId: PagePartId;
  /** Page the part lands on. */
  readonly pageId: string;
  /** The document's page setup: the builder anchors the part to this page's margin box. */
  readonly pageSetup: PageSetup;
  /** Zero-based page index, so a verso on a facing-page document mirrors its margins. */
  readonly pageIndex?: number;
  /** Id prefix for the group, every child and every story; must be unique per insertion. */
  readonly idPrefix: string;
  /** Accent (`#RRGGBB`) driving `$accent`; defaults to the builder's accent. */
  readonly accentColor?: string;
  /** The month the Monthly Calendar part draws (#490); ignored by every other part. */
  readonly calendar?: CalendarMonth;
}

/** What the caller needs after building: the command to execute and the group to select. */
export interface PagePartInsert {
  readonly command: AddObjects;
  /** The group's id — one selection covers the whole part. */
  readonly groupId: string;
}

/**
 * The one command that inserts a part.
 *
 * `AddObjects` carries the group *and* its stories, so the frames never reference text that is not
 * there and the engine applies both atomically: Ctrl+Z takes the whole part back in one step.
 */
export function pagePartInsert(request: PagePartInsertRequest): PagePartInsert {
  return {
    command: pagePartCommand({
      pageId: request.pageId,
      partId: request.partId,
      id: request.idPrefix,
      pageSetup: request.pageSetup,
      ...(request.pageIndex === undefined ? {} : { pageIndex: request.pageIndex }),
      ...(request.accentColor === undefined ? {} : { accentColor: request.accentColor }),
      ...(request.calendar === undefined ? {} : { calendar: request.calendar }),
    }),
    groupId: request.idPrefix,
  };
}

/** A rectangle or rule in the part's design coordinates (points). */
export interface PagePartPreviewShape {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fill: string | null;
  readonly stroke: string | null;
  readonly strokeWidthPt: number;
  readonly strokeDash: readonly number[] | null;
  readonly cornerRadiusPt: number;
}

/** A single display line of a text frame: the preview shows the first paragraph, one line. */
export interface PagePartPreviewLabel {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly fontSizePt: number;
  readonly fontWeight: number;
  readonly italic: boolean;
  readonly color: string;
}

/** One cell's fill and text, in page coordinates already. */
export interface PagePartPreviewCell {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fill: string | null;
  readonly text: string;
  readonly fontSizePt: number;
  readonly fontWeight: number;
  readonly color: string;
  readonly align: "left" | "center" | "right";
}

/** A table drawn as its cell boxes — the calendar grid. */
export interface PagePartPreviewTable {
  readonly id: string;
  readonly cells: readonly PagePartPreviewCell[];
}

/** Everything one card paints, in the part's design box (`widthPt` × `heightPt`). */
export interface PagePartPreview {
  readonly widthPt: number;
  readonly heightPt: number;
  readonly shapes: readonly PagePartPreviewShape[];
  readonly labels: readonly PagePartPreviewLabel[];
  readonly tables: readonly PagePartPreviewTable[];
}

/**
 * Builds a part at its designed size (a zero-margin page of exactly the spec's box, so the builder's
 * uniform fit is `1`) and flattens the result for SVG. Thumbnails therefore inherit the real
 * palette, the real geometry and the real type sizes — there is no second colour table to drift.
 *
 * Text is one line per frame on purpose: a gallery card is a shape cue, and the wrap belongs to
 * `@opub/layout`, not to the dialog.
 */
export function pagePartPreview(
  partId: PagePartId,
  accentColor: string = DEFAULT_PART_ACCENT,
  calendar?: CalendarMonth,
): PagePartPreview {
  const spec = pagePartSpec(partId, calendar === undefined ? undefined : { calendar });
  if (spec === undefined) throw new Error(`Unknown page part id "${String(partId)}"`);
  const part = buildPagePart({
    partId,
    id: "preview",
    pageSetup: previewPageSetup(spec),
    accentColor,
    ...(calendar === undefined ? {} : { calendar }),
  });
  return previewFrom(part, spec, accentColor);
}

/** The exact page setup that makes the builder place a part at scale 1 in the origin. */
function previewPageSetup(spec: PagePartSpec): PageSetup {
  return {
    widthPt: spec.widthPt,
    heightPt: spec.heightPt,
    facingPages: false,
    margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  };
}

function previewFrom(part: BuiltPagePart, spec: PagePartSpec, accent: string): PagePartPreview {
  // The builder authors children in the group's own coordinates, and a preview group sits at 0,0.
  const originX = part.group.x;
  const originY = part.group.y;
  const shapes: PagePartPreviewShape[] = [];
  const labels: PagePartPreviewLabel[] = [];
  const tables: PagePartPreviewTable[] = [];

  for (const child of part.group.children) {
    switch (child.type) {
      case "shape": {
        shapes.push({
          id: child.id,
          x: originX + child.x,
          y: originY + child.y,
          width: child.width,
          height: child.height,
          fill: child.fillColor ?? null,
          stroke: child.strokeColor ?? null,
          strokeWidthPt: child.strokeColor == null ? 0 : (child.strokeWidthPt ?? 0),
          strokeDash: child.strokeDash ?? null,
          cornerRadiusPt: child.cornerRadiusPt ?? 0,
        });
        break;
      }
      case "text": {
        const label = firstLine(child.id, child.storyId, child.x, child.y, part.stories, accent);
        if (label !== null) {
          labels.push({
            ...label,
            x: originX + label.x,
            // A baseline sits a hair below the frame's top edge, which reads as the frame's cap.
            y: originY + label.y,
          });
        }
        break;
      }
      case "table": {
        tables.push(tablePreview(child, originX, originY, accent));
        break;
      }
      default:
        break;
    }
  }

  return { widthPt: spec.widthPt, heightPt: spec.heightPt, shapes, labels, tables };
}

function firstLine(
  objectId: string,
  storyId: string,
  x: number,
  y: number,
  stories: Readonly<Record<string, Story>>,
  accentFallback: string,
): PagePartPreviewLabel | null {
  const story = stories[storyId];
  const run = story?.paragraphs[0]?.runs[0];
  if (run === undefined) return null;
  return {
    id: `${objectId}_label`,
    x,
    y,
    text: run.text,
    fontSizePt: run.fontSizePt ?? 0,
    fontWeight: run.fontWeight ?? 400,
    italic: run.italic ?? false,
    color: run.color ?? accentFallback,
  };
}

function tablePreview(
  table: Extract<PageObject, { type: "table" }>,
  originX: number,
  originY: number,
  accent: string,
): PagePartPreviewTable {
  const columnLefts = prefixSums(table.colWidthsPt);
  const rowTops = prefixSums(table.rowHeightsPt);
  const cells: PagePartPreviewCell[] = [];
  table.cells.forEach((row, rowIndex) => {
    const top = rowTops[rowIndex] ?? 0;
    row.forEach((cell, columnIndex) => {
      const left = columnLefts[columnIndex] ?? 0;
      const style = cell.style;
      cells.push({
        x: originX + table.x + left,
        y: originY + table.y + top,
        width: table.colWidthsPt[columnIndex] ?? 0,
        height: table.rowHeightsPt[rowIndex] ?? 0,
        fill: cell.fillColor ?? (rowIndex === 0 ? table.headerRowFill : null) ?? null,
        text: cell.text,
        fontSizePt: style.fontSizePt ?? 0,
        fontWeight: style.fontWeight ?? 400,
        color: style.color ?? accent,
        align: cell.align ?? "left",
      });
    });
  });
  return { id: table.id, cells };
}

/** Running sums, so column `i` starts where column `i - 1` ended. */
function prefixSums(tracks: readonly number[]): number[] {
  const sums: number[] = [0];
  for (const track of tracks) sums.push((sums[sums.length - 1] ?? 0) + track);
  return sums;
}
