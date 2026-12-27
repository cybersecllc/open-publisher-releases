import { expect, type Page } from "@playwright/test";

import { objectFrame, pageCanvas, revealObject } from "./helpers";

/**
 * Gate #33 E2E helpers: the gate-#33-only affordances (selection frame geometry, object picking,
 * undo/redo, layers rows) that build on the canonical suite helpers in `./helpers`.
 *
 * The readiness helpers — `openEditor`, `openExportDialog`, `FONT_READY_CEILING_MS`,
 * `EXPORT_DIALOG_CEILING_MS`, `pageCanvas`, `objectFrame`, `objectCentre`, `panPasteboard`,
 * `revealObject`, `collectConsoleErrors` — live in `./helpers` and are re-exported here, so this
 * file must not carry its own copies of them. Keeping a single source stops the drift that made
 * this branch's `openEditor` pin `"Fonts ready: 28 faces"` while main's matches any face count.
 *
 * Every helper reads what a user can see (rendered objects, the selection frame, the Layers list),
 * never the stores or the command engine.
 */
export * from "./helpers";

/** The starter document's 64 × 6 pt accent rule at the top-left margin (54, 54). */
export const STARTER_RULE = "accent-rule";

export interface ObjectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const BOX_ATTRIBUTES = ["x", "y", "width", "height"] as const;
export type BoxAttribute = (typeof BOX_ATTRIBUTES)[number];
export type RawBox = Record<BoxAttribute, string>;

/** How many rendered objects a page canvas currently holds (master-page objects included). */
export async function objectCount(page: Page, pageIndex = 0): Promise<number> {
  return pageCanvas(page, pageIndex).locator("[data-object-id]").count();
}

/**
 * A point inside an object's box that the selection chrome does not cover.
 *
 * `SelectionOverlay` draws eight resize handles — each 8 CSS px at any zoom — on the selection's
 * edges and corners, the mid-edge ones included. For a short object those cover its centre: the
 * starter `accent-rule` is 6 pt tall, so the north and south handles swallow `objectCentre` and a
 * drag that starts there resizes the rule instead of moving it. Every candidate point is hit-tested
 * with `elementFromPoint`, so the helper only returns a point that really lands on the object.
 */
export async function objectGrabPoint(
  page: Page,
  objectId: string,
  pageIndex = 0,
): Promise<{ x: number; y: number }> {
  const frame = objectFrame(page, objectId, pageIndex).first();
  const box = await frame.boundingBox();
  if (box === null) throw new Error(`object "${objectId}" has no bounding box`);

  // Ordered so the first hit is a natural place to grab; the centre is the last resort.
  const CANDIDATE_FRACTIONS = [
    [0.25, 0.5],
    [0.75, 0.5],
    [0.5, 0.25],
    [0.5, 0.75],
    [0.35, 0.5],
    [0.65, 0.5],
    [0.15, 0.5],
    [0.85, 0.5],
    [0.5, 0.5],
  ] as const;

  for (const [fractionX, fractionY] of CANDIDATE_FRACTIONS) {
    const point = {
      x: box.x + box.width * fractionX,
      y: box.y + box.height * fractionY,
    };
    const onObject = await frame.evaluate((element, { x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && (hit === element || element.contains(hit));
    }, point);
    if (onObject) return point;
  }

  throw new Error(`object "${objectId}" has no point clear of the selection chrome`);
}

/** Clicks an object on the canvas and waits for the selection frame to name it. */
export async function selectObject(page: Page, objectId: string, pageIndex = 0): Promise<void> {
  await revealObject(page, objectId, pageIndex);
  const grab = await objectGrabPoint(page, objectId, pageIndex);
  await page.mouse.click(grab.x, grab.y);
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", objectId);
}

/**
 * Shift-clicks an object's box to add it to the selection.
 *
 * A coordinate click inside the box, not `locator.click()`: the canvas hit-tests boxes, while an
 * element click on a text frame's `<g>` would hit-test the frame's bbox centre — which for the
 * starter title is empty page, not a painted glyph. The point is inset from the frame's left edge
 * so it never lands on the page-centre guide, which sits above the pages and would start a guide
 * drag instead.
 */
export async function shiftClickObject(page: Page, objectId: string, pageIndex = 0): Promise<void> {
  await revealObject(page, objectId, pageIndex);
  const box = await objectFrame(page, objectId, pageIndex).first().boundingBox();
  if (box === null) throw new Error(`object "${objectId}" has no bounding box`);
  await page.keyboard.down("Shift");
  await page.mouse.click(box.x + Math.min(24, box.width / 4), box.y + box.height / 2);
  await page.keyboard.up("Shift");
}

/** The selection frame's geometry, as raw SVG attribute strings (the exact committed values). */
export async function selectionBoxAttrs(page: Page): Promise<RawBox> {
  const box = page.getByTestId("selection-box");
  const values = await Promise.all(BOX_ATTRIBUTES.map((name) => box.getAttribute(name)));
  const raw = {} as RawBox;
  BOX_ATTRIBUTES.forEach((name, index) => {
    const value = values[index];
    if (value === null || value === undefined)
      throw new Error(`selection-box has no ${name} attribute`);
    raw[name] = value;
  });
  return raw;
}

/** The selection frame's geometry as numbers. */
export async function selectionBox(page: Page): Promise<ObjectBox> {
  const raw = await selectionBoxAttrs(page);
  return {
    x: Number(raw.x),
    y: Number(raw.y),
    width: Number(raw.width),
    height: Number(raw.height),
  };
}

/** Asserts the selection frame's raw geometry is exactly `expected` (undo restores a state). */
export async function expectSelectionBoxAttrs(page: Page, expected: RawBox): Promise<void> {
  const box = page.getByTestId("selection-box");
  for (const name of BOX_ATTRIBUTES) {
    await expect(box).toHaveAttribute(name, expected[name]);
  }
}

/** One row in the Layers panel. */
export function layerRow(page: Page, objectId: string) {
  return page.locator(`[data-testid="layer-row"][data-object-id="${objectId}"]`);
}

/** Ctrl+Z — the documented undo binding. */
export async function undo(page: Page): Promise<void> {
  await page.keyboard.press("Control+z");
}

/** Ctrl+Shift+Z — one of the two documented redo bindings. */
export async function redo(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+z");
}

/**
 * Opens the quick-format bar's `More` panel when the window is too narrow for the inline extras
 * (#608). At 1500 px and wider the six extras render in the strip itself and this is a no-op, so a
 * spec can call it unconditionally and then use the fields as before.
 */
export async function openQuickFormatExtras(page: Page): Promise<void> {
  const more = page.getByTestId("quick-format-more");
  if ((await more.count()) === 0) return;
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  await expect(page.getByTestId("quick-format-more-panel")).toBeVisible();
}
