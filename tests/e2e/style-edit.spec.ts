/**
 * Issue #192, end to end: (a) the collapsed style picker is one row for a real template, and (b) a
 * named-style edit reflows the linked body chain on both pages with an undo that restores it.
 *
 * The unit halves are `tests/unit/style-panel.test.ts` (the 11-style newsletter still renders one
 * trigger, one Edit button and a closed menu) and `tests/unit/style-edit-reflow.test.ts` (one
 * `UpdateNamedStyle` reaches every run, the layout re-wraps, undo restores the exact document).
 * What only a browser can prove is the pixel half of (a) — the rendered `style-picker` element is
 * at most 80 px tall — and that the edit the drawer dispatches visibly re-splits the body text
 * across pages 1 and 2.
 *
 * CI-only today: Chromium cannot launch on the development host (missing libatk, no sudo to
 * install it), so this spec is written and left for the Playwright lane rather than executed
 * locally. It reads only what a user sees — the DOM the canvas paints and the inspector — never
 * the stores or the command engine.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { clickObject, FONT_READY_CEILING_MS, frameWords, objectFrame, openEditor } from "./helpers";

/** The 4-page newsletter the template picker builds into the open document. */
const NEWSLETTER_ID = "newsletter";
const NEWSLETTER_PAGES = 4;

/**
 * The body chain from `newsletter.ts`: `tf-news-body-1 → 2` on page 1, `3 → 4` on page 2, one
 * story (`s-news-body`) and one character style (`cs-news-body`) across all four frames.
 */
const BODY_FRAMES = [
  { frameId: "tf-news-body-1", pageIndex: 0 },
  { frameId: "tf-news-body-2", pageIndex: 0 },
  { frameId: "tf-news-body-3", pageIndex: 1 },
  { frameId: "tf-news-body-4", pageIndex: 1 },
] as const;

/** The collapsed picker's height ceiling from #192 (a). */
const PICKER_HEIGHT_CEILING_PX = 80;

/** Opens the template picker at startup and creates the newsletter from it. */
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

/** One body frame as painted: how many lines it holds and which words those lines carry. */
interface RenderedFrame {
  readonly frameId: string;
  readonly pageIndex: number;
  readonly lines: number;
  readonly words: string;
}

/**
 * Reads every body frame's painted line groups. `PageCanvas` paints one `<g>` per laid-out line
 * inside the object's `data-object-id` group, so the count is the frame's line split as the user
 * sees it — no layout model, no test hooks. The words come back via `frameWords` so a moved line
 * shows up as changed content even if a frame's capacity happens to keep the count equal.
 */
async function bodyRender(page: Page): Promise<RenderedFrame[]> {
  const render: RenderedFrame[] = [];
  for (const { frameId, pageIndex } of BODY_FRAMES) {
    const frame: Locator = objectFrame(page, frameId, pageIndex);
    await expect(frame).toHaveCount(1);
    const painted = await frame.evaluate((element) => {
      const lineGroups = [...element.children].filter(
        (child) => child.tagName.toLowerCase() === "g" && child.querySelector("text") !== null,
      );
      return {
        lines: lineGroups.length,
        text: lineGroups.map((line) => line.textContent ?? "").join(" "),
      };
    });
    render.push({
      frameId,
      pageIndex,
      lines: painted.lines,
      words: frameWords(painted.text),
    });
  }
  return render;
}

/** The frames of one page, in chain order (page 0 is "page 1" in the UI). */
function pageFrames(render: readonly RenderedFrame[], pageIndex: number): RenderedFrame[] {
  return render.filter((frame) => frame.pageIndex === pageIndex);
}

test("the collapsed style picker is one row and a style edit reflows both pages", async ({
  page,
}) => {
  await openNewsletterTemplate(page);

  // Select the first body frame so the Styles panel has a real target (and its "Edit style…"
  // button is enabled) — the same click a user makes before touching the picker.
  await clickObject(page, "tf-news-body-1", 0);

  // (a) pixel half: one collapsed row, measured on the rendered element.
  // The named-style picker sits on the Inspector's Design tab (#584); Page and Design are offered in
  // every context, so a selection no longer hides them.
  await page.getByTestId("inspector-tab-design").click();
  const picker = page.getByTestId("style-picker");
  await expect(picker).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await picker.scrollIntoViewIfNeeded();
  await expect
    .poll(async () => (await picker.boundingBox())?.height ?? Number.POSITIVE_INFINITY, {
      timeout: FONT_READY_CEILING_MS,
    })
    .toBeLessThanOrEqual(PICKER_HEIGHT_CEILING_PX);
  const pickerBox = await picker.boundingBox();
  expect(pickerBox).not.toBeNull();
  expect(pickerBox!.height).toBeLessThanOrEqual(PICKER_HEIGHT_CEILING_PX);

  const before = await bodyRender(page);
  const pageOneBefore = pageFrames(before, 0);
  const pageTwoBefore = pageFrames(before, 1);

  // (b) Edit "Body" (size 10.5 -> 16). The newsletter puts a character style on every body run, so
  // that is the named style the runs resolve; the character list sits behind its disclosure.
  await page.getByTestId("character-styles-toggle").click();
  await expect(page.getByTestId("style-character-list")).toBeVisible({
    timeout: FONT_READY_CEILING_MS,
  });
  await page.getByTestId("style-character-picker-trigger").click();
  await page
    .locator('[data-testid="style-character-picker-option"][data-style-id="cs-news-body"]')
    .click();
  await page.getByTestId("style-character-edit-open").click();

  const size = page.getByTestId("style-editor-font-size");
  await expect(size).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expect(size).toHaveValue("10.5");
  await size.fill("16");
  await size.press("Enter");

  // The head frame can hold fewer lines at 16 pt, so the chain pushes text to the frames after it.
  await expect
    .poll(async () => (await bodyRender(page))[0]?.lines, { timeout: FONT_READY_CEILING_MS })
    .toBeLessThan(pageOneBefore[0]!.lines);

  const after = await bodyRender(page);
  const pageOneAfter = pageFrames(after, 0);
  const pageTwoAfter = pageFrames(after, 1);

  // Page 1 re-wrapped: the head frame lost lines.
  expect(pageOneAfter[0]!.lines).toBeLessThan(pageOneBefore[0]!.lines);
  // Page 2 holds different text or a different line split — the chain is linked, so the edit cannot
  // stop at the page boundary. (Before the edit the later frames can be empty; after it they must
  // not be unchanged.)
  expect(pageTwoAfter.map((frame) => frame.words)).not.toEqual(
    pageTwoBefore.map((frame) => frame.words),
  );

  // Undo once, from the canvas: a focused number input owns Ctrl+Z, so focus must leave the field
  // first (a plain selection click, more than 400 ms after the previous one, does not open the
  // text editor).
  await clickObject(page, "tf-news-body-1", 0);
  await page.keyboard.press("Control+z");

  await expect
    .poll(async () => JSON.stringify(await bodyRender(page)), { timeout: FONT_READY_CEILING_MS })
    .toBe(JSON.stringify(before));
  expect(await bodyRender(page)).toEqual(before);
  // The editor still shows the style's own size again, not the edited 16.
  await expect(size).toHaveValue("10.5");
});
