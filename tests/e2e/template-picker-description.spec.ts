/**
 * Template-picker card descriptions must wrap and clamp, not run off the card (issue #607).
 *
 * The picker is mounted inside the toolbar `<header>`, which carries `whitespace-nowrap` for the
 * toolbar row. A fixed-position dialog inherits text properties from where it sits in the DOM, so
 * every card description inherited `white-space: nowrap`, `overflow: hidden` and
 * `text-overflow: clip`: text was cut mid-word at the card edge and `line-clamp-2` never wrapped.
 *
 * The defect survived every existing assertion because nothing measured the description. This spec
 * measures it the way a reader sees it — a description whose `scrollWidth` exceeds its
 * `clientWidth` is text the card cannot show — and pins the clamp that was always intended: at most
 * two lines, and at least one description actually using the second line.
 */
import { expect, test, type Page } from "@playwright/test";

import { FONT_READY_CEILING_MS, openEditor } from "./helpers";

/** The card width the issue measured the bug at. */
test.use({ viewport: { width: 1366, height: 768 } });

const DESCRIPTION = '[data-testid="template-row-description"]';
const ROW = '[data-testid="template-row"]';

interface CardText {
  readonly title: string;
  readonly clientWidth: number;
  readonly scrollWidth: number;
  readonly whiteSpace: string;
  readonly textOverflow: string;
  readonly lines: number;
}

/** Reads every rendered description: does it fit, how does it wrap, how many lines does it take. */
async function measureDescriptions(page: Page): Promise<CardText[]> {
  return page.locator(DESCRIPTION).evaluateAll((elements) =>
    elements.map((element) => {
      const style = getComputedStyle(element);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const height = element.getBoundingClientRect().height;
      const row = element.closest('[data-testid="template-row"]');
      return {
        title: row?.querySelector('[data-testid="template-row-title"]')?.textContent ?? "",
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
        // A block's own rect is one box; height / line-height is the number of painted lines.
        lines: lineHeight > 0 ? Math.round(height / lineHeight) : 0,
      };
    }),
  );
}

test("template card descriptions wrap inside the card and clamp to two lines", async ({
  page,
}, testInfo) => {
  // `?templates=1` opens the picker at startup; `openEditor` waits for the font gate the previews
  // and the card copy both render after.
  await openEditor(page, "?templates=1");

  const picker = page.getByTestId("template-picker");
  await expect(picker).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  const rows = page.locator(ROW);
  await expect(rows.first()).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expect(page.locator(DESCRIPTION).first()).toBeVisible({ timeout: FONT_READY_CEILING_MS });

  // The rest of the picker still lays out: every manifest card is a row, all nine filter pills
  // render, and Create is reachable with the first card selected.
  const rowCount = await rows.count();
  expect(rowCount).toBeGreaterThan(0);
  await expect(page.getByTestId("template-category")).toHaveCount(9);
  const create = page.getByTestId("template-create");
  await expect(create).toBeVisible();
  await expect(create).toBeEnabled();

  const cards = await measureDescriptions(page);
  expect(cards.length, "every card should render a description").toBe(rowCount);

  // 1. No description is wider than the space it is given: overflowing text is text cut mid-word.
  const clipped = cards.filter((card) => card.scrollWidth > card.clientWidth + 1);
  expect(
    clipped,
    `descriptions clipped by their card: ${JSON.stringify(clipped, null, 2)}`,
  ).toEqual([]);

  // 2. The inherited `nowrap` is what made (1) inevitable; it must not be in effect any more.
  const nowrap = cards.filter((card) => card.whiteSpace === "nowrap");
  expect(
    nowrap,
    `descriptions still inheriting whitespace: nowrap: ${JSON.stringify(nowrap, null, 2)}`,
  ).toEqual([]);

  // 3. `line-clamp-2` is the intended clamp: the second line is used, and a third never is.
  const overClamped = cards.filter((card) => card.lines > 2);
  expect(
    overClamped,
    `descriptions painting more than two lines: ${JSON.stringify(overClamped, null, 2)}`,
  ).toEqual([]);
  expect(
    cards.some((card) => card.lines === 2),
    "at least one description should wrap onto its second line at 1366x768",
  ).toBe(true);

  await testInfo.attach("template-picker-description.json", {
    body: JSON.stringify(cards, null, 2),
    contentType: "application/json",
  });
  const shot = await page.screenshot({ path: testInfo.outputPath("template-picker-1366x768.png") });
  await testInfo.attach("template-picker-1366x768.png", { body: shot, contentType: "image/png" });
});
