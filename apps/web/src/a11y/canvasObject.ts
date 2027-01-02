/**
 * A selected non-text object's own content, for assistive technology (#727, audit item A13).
 *
 * The object run (A8) makes each object an `option` named by its kind, and `canvasText.ts` speaks
 * for the selected *text* frame. Everything else stopped at "image", "table" or "shape" — even the
 * two kinds that already carry content in the document model:
 *
 *   - an `ImageFrame`'s `altText` (#494): the author wrote it to describe the picture, the tagged
 *     PDF emits it as `/Alt`, but selecting the frame on the canvas said only "image";
 *   - a `TableObject`'s `headerRows` and `cells` (#637): the PDF tags the leading rows as `/TH`
 *     with `/Scope /Column`, but the canvas said only "table".
 *
 * This module answers from the **document model only** — every string it announces is a field the
 * author wrote (`altText`, `cell.text`, `cols`, `rows`). It never reads the layout result, never
 * measures, and never walks the SVG, so selecting an object cannot re-lay-out the page. Shapes,
 * groups and lines announce nothing: they have no content of their own, and inventing a name for
 * them would be worse than the kind the option already carries.
 *
 * The same rule as the text mirror applies to selection shape: exactly one selected object, or
 * `null`. `null` unmounts the region rather than leaving a stale announcement behind.
 *
 * The announcement is bounded by the shared {@link capCanvasText} cap (`CANVAS_TEXT_CAP`, 500 code
 * points plus `…`, code-point aware) so a very long description cannot flood a reader on every
 * selection step; `aria-describedby` is re-read each time the pane is focused.
 */
import type { PageObject, TableObject } from "@opub/core";

import { capCanvasText, findObject } from "./canvasText.js";

/** One selected non-text object's announcement, and the identity the region carries. */
export interface CanvasObjectAnnouncement {
  /** The selected object's id (`data-object-id`). */
  readonly objectId: string;
  /** The announced text, capped at `CANVAS_TEXT_CAP` code points, maybe `…`. */
  readonly text: string;
  /** The uncapped announcement length in code points. */
  readonly fullLength: number;
  /** True when {@link text} is a prefix of the announcement rather than all of it. */
  readonly truncated: boolean;
}

/**
 * A table's column labels: for each column, the non-empty `cell.text` values of the leading
 * `headerRows` rows in row order, joined by a space (a two-row header reads as one label per
 * column). Column order is the cell array's order, so the announcement matches the grid.
 *
 * `headerRows` is clamped to the rows the table actually has, so a malformed count announces the
 * headers that exist rather than throwing.
 */
function tableHeaders(table: TableObject): string[] {
  const headerRows = Math.min(table.headerRows ?? 0, table.rows, table.cells.length);
  const headers: string[] = [];
  for (let column = 0; column < table.cols; column += 1) {
    const parts: string[] = [];
    for (let row = 0; row < headerRows; row += 1) {
      const text = table.cells[row]?.[column]?.text ?? "";
      if (text.trim() !== "") parts.push(text.trim());
    }
    if (parts.length > 0) headers.push(parts.join(" "));
  }
  return headers;
}

/**
 * The text a single selected object announces from the document model, or `null` for an object
 * with no content of its own (a shape, a group) or an image without alt text.
 *
 * The wording names the kind first so the announcement is usable out of context:
 * `Image: a red bicycle leaning on a wall` and `Table, 3 columns by 5 rows. Headers: Name, Price,
 * Date.` A table with `headerRows: 0` announces its dimensions and nothing else.
 */
function announcementFor(object: PageObject): string | null {
  if (object.type === "image") {
    const alt = object.altText?.trim() ?? "";
    return alt === "" ? null : `Image: ${alt}`;
  }
  if (object.type === "table") {
    const dimensions = `Table, ${object.cols} columns by ${object.rows} rows.`;
    const headers = tableHeaders(object);
    return headers.length === 0 ? dimensions : `${dimensions} Headers: ${headers.join(", ")}.`;
  }
  return null;
}

/**
 * The announcement for the single selected object on this page, or `null`.
 *
 * Empty and multi selections answer `null` (no single subject to announce), as does an object not
 * on this page and every kind with nothing to say. The result carries the object's own id, so the
 * caller can key the region on the selection rather than on the layout.
 */
export function selectedCanvasObjectAnnouncement(
  objects: readonly PageObject[],
  selectedIds: readonly string[],
): CanvasObjectAnnouncement | null {
  if (selectedIds.length !== 1) return null;
  const id = selectedIds[0];
  if (id === undefined) return null;
  const object = findObject(objects, id);
  if (object === undefined) return null;
  const text = announcementFor(object);
  if (text === null) return null;
  const capped = capCanvasText(text);
  return {
    objectId: object.id,
    text: capped.text,
    fullLength: capped.fullLength,
    truncated: capped.truncated,
  };
}
