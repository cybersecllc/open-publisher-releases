import { expect, type Page } from "@playwright/test";

/**
 * Waits until the editor is actually usable: the 28 bundled faces loaded ("Fonts ready: 28 faces"),
 * a real layout exists, and the first page has painted.
 *
 * Loading 28 faces is the slowest step on a cold runner (measured ~5 s on the Windows lane while the
 * Linux lane shared the host), so this ONE readiness wait gets a 30 s ceiling. The expected text and
 * the visibility assertion are unchanged — a generous timeout on a wait is headroom, never a
 * relaxed check on the result.
 */
export async function openEditor(page: Page): Promise<void> {
  // `?templates=0`: the startup template picker (#220) is on by default, and this helper is about
  // the canvas (see `STARTUP_PICKER_QUERY` in `helpers.ts`).
  await page.goto("/?templates=0");
  await expect(page.getByTestId("font-status")).toHaveText("Fonts ready: 28 faces", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("page-canvas").first()).toBeVisible({ timeout: 30_000 });
}

/**
 * Clicks a painted object on the active page at a point that is inside the pasteboard's clipped
 * viewport.
 *
 * The pasteboard is `overflow: hidden` with a transform-based pan, so an object's own bounding box
 * can extend past the clip: `page.mouse.click(box.x + …, box.y + …)` with those raw coordinates is
 * an "element is outside of the viewport" failure that looks like a broken app. The click point is
 * clamped into the pasteboard's client rect instead, and the object is selected by its
 * `data-object-id` group (never "the first text on the canvas": master-page furniture paints first).
 *
 * A second click at the same point is NOT a plain selection click: `PageCanvas` treats two presses
 * inside the same text frame within 400 ms / 6 page points as the double-click that opens the text
 * editor, and `beginTextEdit` drops the selection. Do not click the same object twice in a row to
 * "re-read" the Inspector — it is already selected.
 */
export async function clickObject(page: Page, objectId: string): Promise<void> {
  const object = page.locator(`[data-testid="page-canvas"] g[data-object-id="${objectId}"]`);
  await expect(object).toHaveCount(1);
  const box = await object.boundingBox();
  expect(box).not.toBeNull();

  const clip = await page.getByTestId("pasteboard").boundingBox();
  expect(clip).not.toBeNull();

  const x = Math.min(
    Math.max((box?.x ?? 0) + (box?.width ?? 0) / 2, clip!.x + 2),
    clip!.x + clip!.width - 2,
  );
  const y = Math.min(
    Math.max((box?.y ?? 0) + (box?.height ?? 0) / 2, clip!.y + 2),
    clip!.y + clip!.height - 2,
  );
  await page.mouse.click(x, y);
}

/** Double-clicks an object to open the text editing overlay, at the same clipped point. */
export async function doubleClickObject(page: Page, objectId: string): Promise<void> {
  const object = page.locator(`[data-testid="page-canvas"] g[data-object-id="${objectId}"]`);
  await expect(object).toHaveCount(1);
  const box = await object.boundingBox();
  expect(box).not.toBeNull();

  const clip = await page.getByTestId("pasteboard").boundingBox();
  expect(clip).not.toBeNull();

  const x = Math.min(
    Math.max((box?.x ?? 0) + (box?.width ?? 0) / 2, clip!.x + 2),
    clip!.x + clip!.width - 2,
  );
  const y = Math.min(
    Math.max((box?.y ?? 0) + Math.min((box?.height ?? 0) / 2, 8), clip!.y + 2),
    clip!.y + clip!.height - 2,
  );
  await page.mouse.dblclick(x, y);
}
