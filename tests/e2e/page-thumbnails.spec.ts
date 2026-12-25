/**
 * Live page thumbnails in the Pages rail (issue #195).
 *
 * The rail used to draw blank white rectangles where the page minis belong. It now paints one
 * scaled SVG per page from the same `LayoutResult` the pasteboard uses, so this spec pins the
 * user-visible contract: open a multi-page template through the picker and every rail thumbnail
 * carries an `<svg>` with painted objects inside it — not the white fallback (the rail falls back
 * only until the bundled font registry resolves, and `openEditor` already waits for that).
 *
 * The thumbnail SVG is deliberately not `page-canvas`: the pasteboard canvas stays the only
 * editable canvas, so this spec scopes by `page-thumb` / `page-thumbnail`, never by canvas.
 */
import { expect, test, type Page } from "@playwright/test";

import { FONT_READY_CEILING_MS, openEditor } from "./helpers";

/** The 4-page newsletter the template picker builds into the open document. */
const NEWSLETTER_ID = "newsletter";
const NEWSLETTER_PAGES = 4;

/**
 * `data-object-id` nodes each page's miniature must paint, derived from `newsletter.ts`:
 * the master contributes four objects (two rules, running head, page number) to every page,
 * and each page adds its own frames (3, 2, 1, 2). A miniature that lost work — or painted only
 * the white sheet — lands here as a count mismatch instead of passing a `> 0` smoke check.
 */
const NEWSLETTER_OBJECTS = [7, 6, 5, 6] as const;

/** Opens the template picker at startup and creates the multi-page newsletter from it. */
async function openNewsletterTemplate(page: Page): Promise<void> {
  // `?templates=1` overrides the suite's default opt-out so the picker opens by itself.
  await openEditor(page, "?templates=1");
  const picker = page.getByTestId("template-picker");
  await expect(picker).toBeVisible({ timeout: FONT_READY_CEILING_MS });

  const row = page.locator(`[data-testid="template-row"][data-template-id="${NEWSLETTER_ID}"]`);
  await expect(row).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await row.click();

  const create = page.getByTestId("template-create");
  await expect(create).toBeEnabled({ timeout: FONT_READY_CEILING_MS });
  await create.click();
  await expect(picker).toBeHidden({ timeout: FONT_READY_CEILING_MS });

  await expect(page.getByTestId("page-thumb")).toHaveCount(NEWSLETTER_PAGES, {
    timeout: FONT_READY_CEILING_MS,
  });
}

/**
 * One painted miniature per rail thumbnail: width, painted object count and whether the SVG is the
 * real page miniature (not the white fallback span, which has no SVG at all).
 */
async function thumbnailPaints(page: Page) {
  return page.getByTestId("page-thumb").evaluateAll((elements) =>
    elements.map((element) => {
      const svg = element.querySelector<SVGSVGElement>('svg[data-testid="page-thumbnail"]');
      if (svg === null) return { width: 0, height: 0, objects: 0 };
      const box = svg.getBoundingClientRect();
      return {
        width: box.width,
        height: box.height,
        // renderObject stamps `data-object-id` on every painted primitive and group.
        objects: svg.querySelectorAll("[data-object-id]").length,
      };
    }),
  );
}

test("a multi-page template paints a live svg thumbnail for every rail page", async ({ page }) => {
  await openNewsletterTemplate(page);

  const paints = await thumbnailPaints(page);
  expect(paints).toHaveLength(NEWSLETTER_PAGES);
  expect(paints.map((paint) => paint.objects)).toEqual([...NEWSLETTER_OBJECTS]);
  for (const paint of paints) {
    expect(paint.width).toBeGreaterThan(0);
    expect(paint.height).toBeGreaterThan(0);
  }
});

/**
 * The miniature is paint of the same `LayoutResult`, so a document edit has to reach it: typing into
 * a frame on the pasteboard changes the page's layout and the rail's copy of that page must show the
 * new word. This pins the *liveness* half of #195 ("update when document content changes"); the
 * template test above only proves the first paint.
 */
test("a text edit on the pasteboard repaints that page's thumbnail", async ({ page }) => {
  await openEditor(page, "?templates=0");
  const mini = page.getByTestId("page-thumb").first().getByTestId("page-thumbnail");
  await expect(mini).toBeVisible();

  const before = (await mini.textContent()) ?? "";
  expect(before.length).toBeGreaterThan(0);

  // `body-frame` is the starter document's own story (page-owned, so the double-click opens the
  // text editor; master-page furniture would not).
  const frame = page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
  await expect(frame).toHaveCount(1);
  const box = await frame.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.dblclick(
    (box?.x ?? 0) + (box?.width ?? 0) / 2,
    (box?.y ?? 0) + Math.min((box?.height ?? 0) / 2, 8),
  );
  await expect(page.getByTestId("text-edit-input")).toBeVisible({ timeout: FONT_READY_CEILING_MS });

  const word = "Miniature";
  await page.keyboard.type(word);
  await page.keyboard.press("Escape");

  // The committed text is in the document, so the rail's miniature paints it too.
  await expect(mini).toContainText(word, { timeout: FONT_READY_CEILING_MS });
});

test("zooming the pasteboard keeps the rail thumbnails painted", async ({ page }) => {
  await openNewsletterTemplate(page);
  const before = await thumbnailPaints(page);
  expect(before.every((paint) => paint.objects > 0)).toBe(true);

  await page.getByTestId("zoom-in").click();
  await page.getByTestId("zoom-in").click();

  const after = await thumbnailPaints(page);
  expect(after).toHaveLength(NEWSLETTER_PAGES);
  // Zoom is pasteboard view state: the minis must repaint from the same memoised layout, unchanged.
  expect(after.map((paint) => paint.objects)).toEqual([...NEWSLETTER_OBJECTS]);
  expect(after.every((paint) => paint.width === before[0]?.width)).toBe(true);
});
