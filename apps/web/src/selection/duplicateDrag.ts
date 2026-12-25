/**
 * Alt+drag duplicate (#272): preview the copy as a ghost, commit it as one command.
 *
 * Holding Alt while dragging an object duplicates it instead of moving it. The interaction is a
 * single undo step — one `AddObjects` carrying the copies already translated by the drag offset —
 * never a create followed by a move, so one Ctrl/Cmd+Z restores the document exactly as it was
 * before the drag. Nothing is written to the document while the pointer moves; the ghost the
 * overlay draws is view state built from the same offset the commit will use, which is what keeps
 * the preview and the committed geometry from drifting apart.
 *
 * The copy itself is not hand-built here: `editing/clipboard.ts` already owns the one clipboard
 * payload builder and the one paste-into-document helper (fresh object/story/asset ids, cut frame
 * links, asset reuse by sha256). A duplicate is that same path with the drag offset instead of the
 * fixed `PASTE_OFFSET_PT` paste offset, so a duplicated image reuses its asset entry and a
 * duplicated text frame gets its own story, exactly as a paste does.
 *
 * Pure by construction: no React, no store, no DOM — `tests/unit/selection-alt-duplicate.test.ts`
 * runs the plan through the real command engine to prove the undo step and the geometry.
 *
 * Alt is also the "suppress snapping" modifier for drags, so a duplicated copy is committed at the
 * raw pointer offset with no smart guides: the copy lands where the ghost showed it.
 */

import type { Document, PageObject } from "@opub/core";

import {
  buildClipboardPayload,
  pasteObjectsIntoDocument,
  type PastePlan,
} from "../editing/clipboard.js";
import type { Box, Point } from "./geometry.js";
import { objectBounds } from "./objects.js";

/** The translation a duplicate is committed with: the pointer's current point minus its start. */
export function duplicateOffset(start: Point, current: Point): Point {
  return { x: current.x - start.x, y: current.y - start.y };
}

/**
 * The ghost boxes for a duplicate in flight: each copied object's page-space bounds, translated by
 * the drag offset. One box per top-level object, so a multi-selection previews all of its copies.
 */
export function duplicateGhosts(objects: readonly PageObject[], offset: Point): Box[] {
  return objects.map((object) => {
    const bounds = objectBounds(object);
    return {
      x: bounds.x + offset.x,
      y: bounds.y + offset.y,
      width: bounds.width,
      height: bounds.height,
    };
  });
}

/**
 * The single `AddObjects` a duplicate commits, or `null` when there is nothing to copy.
 *
 * `objectIds` are the selected top-level objects on `pageId`, captured at pointer-down so a
 * selection change mid-drag cannot change what is duplicated. The offset is the drag's, applied to
 * the copies' top-level geometry only (group children keep their group-relative coordinates).
 */
export function duplicateDragPlan(
  document: Document,
  pageId: string,
  objectIds: readonly string[],
  offset: Point,
  assets: Readonly<Record<string, Uint8Array>> = {},
): PastePlan | null {
  const payload = buildClipboardPayload(document, pageId, objectIds, assets);
  if (payload === null) return null;
  return pasteObjectsIntoDocument(document, payload, {
    pageId,
    offsetX: offset.x,
    offsetY: offset.y,
  });
}
