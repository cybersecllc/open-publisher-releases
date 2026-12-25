/**
 * The Layers panel's row model (#27).
 *
 * A page object list is in paint order (later objects paint on top). The panel shows the reverse —
 * topmost first — and flattens groups so a group's children are visible under it. Selection,
 * however, is a page-level concept: a child row addresses the top-level group that owns it, so a
 * click in Layers does exactly what a click on the canvas does ("grouped children are addressed
 * through the group"). Pure data so the ordering and the selection mapping are unit-testable
 * without a DOM.
 */
import type { PageObject } from "@opub/core";

export interface LayerRow {
  readonly object: PageObject;
  /** Nesting depth: 0 for a top-level object, 1 for a group's child, and so on. */
  readonly depth: number;
  /**
   * Id selection should use for this row: the top-level object that owns it. A group's child
   * row resolves to the group, because the group is what the canvas selects and transforms.
   */
  readonly selectionId: string;
}

/** Flattens page objects depth-first, topmost first (the reverse of the paint order). */
export function layerRows(
  objects: readonly PageObject[],
  depth = 0,
  ownerId: string | null = null,
): LayerRow[] {
  const rows: LayerRow[] = [];
  for (const object of [...objects].reverse()) {
    const selectionId = ownerId ?? object.id;
    rows.push({ object, depth, selectionId });
    if (object.type === "group") {
      rows.push(...layerRows(object.children, depth + 1, selectionId));
    }
  }
  return rows;
}

/**
 * True when `row` represents a group's child: selecting it selects the owning group, and the row
 * itself paints as a child (indented, not directly selectable as an independent page object).
 */
export function isGroupChild(row: LayerRow): boolean {
  return row.depth > 0;
}
