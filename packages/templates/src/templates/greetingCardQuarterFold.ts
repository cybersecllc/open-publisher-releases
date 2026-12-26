/**
 * Greeting Card (Quarter Fold) — one US Letter sheet folded twice into four panels.
 *
 * ## Geometry
 *
 * US Letter is 8.5 × 11 in, i.e. `8.5 × 72 = 612 pt` wide and `11 × 72 = 792 pt` tall. A quarter
 * fold is **two** half-folds (once across the short edge, once across the long edge), so the sheet
 * divides into a 2 × 2 grid of four panels:
 *
 *   - panel width  = `612 / 2 = 306 pt` = 4.25 in
 *   - panel height = `792 / 2 = 396 pt` = 5.5 in
 *
 * The folded card therefore measures 4.25 × 5.5 in (a standard quarter-fold / A2-size card), and a
 * full sheet prints four of those panels.
 *
 * ## Why the document is 4 pages at panel size
 *
 * The half-fold `greeting-card` template can be one page per printed side of the sheet, because a
 * single fold cuts a side into two panels that read left-to-right. A quarter fold cuts a side into a
 * 2 × 2 grid, and the four panels of the *card* (front cover, two inside faces, back cover) sit on
 * diagonally opposite quadrants — they are not neighbours on the sheet. So this template is authored
 * as a 4-page imposition at the finished panel size: each page is exactly one panel, in the order
 * the folded card is read, and printing the four pages 2-up twice reproduces the sheet.
 *
 * The sheet's own fold and trim marks belong to that imposition step, not to a panel page — a panel
 * page has no interior fold, so this template declares no guides and no `panelLabels` chrome
 * (`panelLabels` is derived from vertical fold guides, and inventing one here would label a fold
 * that does not exist). The page order *is* the folding instruction, and it is pinned by
 * `packages/templates/test/templates.test.ts`.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, rect, textFrame, uniformMargins } from "./shared.js";

export const GREETING_CARD_QUARTER_FOLD_ID = "greeting-card-quarter-fold";

/** US Letter in points: 8.5 × 72 and 11 × 72. */
const SHEET_WIDTH = 612;
const SHEET_HEIGHT = 792;

/** Two half-folds: each panel is half the sheet in both directions. */
export const QUARTER_FOLD_PANEL = {
  widthPt: SHEET_WIDTH / 2, // 306 pt = 4.25 in
  heightPt: SHEET_HEIGHT / 2, // 396 pt = 5.5 in
} as const;

const MARGIN = 36;
const PANEL_WIDTH = QUARTER_FOLD_PANEL.widthPt;
const PANEL_HEIGHT = QUARTER_FOLD_PANEL.heightPt;
const TEXT_WIDTH = PANEL_WIDTH - MARGIN * 2; // 234 pt

export function buildGreetingCardQuarterFold(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-greeting-card-quarter-fold",
    title: "Greeting Card (Quarter Fold)",
    displayUnit: "in",
    pageSetup: {
      widthPt: PANEL_WIDTH,
      heightPt: PANEL_HEIGHT,
      // Each page is one finished panel, not a facing-page spread.
      facingPages: false,
      margins: uniformMargins(MARGIN),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-qgc-kicker": {
          id: "ps-qgc-kicker",
          name: "Kicker",
          lineHeight: 1.2,
          spaceAfterPt: 0,
        },
        "ps-qgc-title": {
          id: "ps-qgc-title",
          name: "Cover Title",
          align: "center",
          lineHeight: 1.05,
          spaceAfterPt: 0,
        },
        "ps-qgc-sub": {
          id: "ps-qgc-sub",
          name: "Cover Subtitle",
          align: "center",
          lineHeight: 1.4,
          spaceAfterPt: 0,
        },
        "ps-qgc-body": { id: "ps-qgc-body", name: "Message", lineHeight: 1.45, spaceAfterPt: 10 },
        "ps-qgc-sign": {
          id: "ps-qgc-sign",
          name: "Signature",
          align: "right",
          lineHeight: 1.4,
          spaceAfterPt: 0,
        },
        "ps-qgc-meta": {
          id: "ps-qgc-meta",
          name: "Imprint",
          align: "center",
          lineHeight: 1.4,
          spaceAfterPt: 0,
        },
      },
      character: {
        "cs-qgc-kicker": {
          id: "cs-qgc-kicker",
          name: "Kicker",
          fontFamily: "JetBrains Mono",
          fontSizePt: 8,
          color: "#8a6a52",
        },
        "cs-qgc-title": {
          id: "cs-qgc-title",
          name: "Cover Title",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 34,
          color: "#20313f",
        },
        "cs-qgc-sub": {
          id: "cs-qgc-sub",
          name: "Cover Subtitle",
          fontFamily: "Merriweather",
          italic: true,
          fontSizePt: 11,
          color: "#5a6b78",
        },
        "cs-qgc-body": {
          id: "cs-qgc-body",
          name: "Message",
          fontFamily: "Merriweather",
          fontSizePt: 11,
          color: "#2d2d2d",
        },
        "cs-qgc-sign": {
          id: "cs-qgc-sign",
          name: "Signature",
          fontFamily: "Merriweather",
          italic: true,
          fontSizePt: 11,
          color: "#2d2d2d",
        },
        "cs-qgc-meta": {
          id: "cs-qgc-meta",
          name: "Imprint",
          fontFamily: "JetBrains Mono",
          fontSizePt: 7.5,
          color: "#8a8a8a",
        },
      },
    }),
    stories: {
      "s-qgc-kicker": {
        id: "s-qgc-kicker",
        paragraphs: [
          paragraph("p-qgc-kicker", "RIVERSIDE WORKS · 14 MILL LANE", { styleId: "ps-qgc-kicker" }),
        ],
      },
      "s-qgc-title": {
        id: "s-qgc-title",
        paragraphs: [paragraph("p-qgc-title", "Thank You", { styleId: "ps-qgc-title" })],
      },
      "s-qgc-sub": {
        id: "s-qgc-sub",
        paragraphs: [
          paragraph("p-qgc-sub", "for a weekend in the mountains,\nand for the good coffee.", {
            styleId: "ps-qgc-sub",
          }),
        ],
      },
      "s-qgc-inside-1": {
        id: "s-qgc-inside-1",
        paragraphs: [
          paragraph("p-qgc-inside-1", "Dear Sam and Ada,", { styleId: "ps-qgc-body" }),
          paragraph(
            "p-qgc-inside-2",
            "The cabin was warm, the trail was quiet, and the bread you sent home survived the drive. Thank you for thinking of us.",
            { styleId: "ps-qgc-body" },
          ),
        ],
      },
      "s-qgc-inside-2": {
        id: "s-qgc-inside-2",
        paragraphs: [
          paragraph(
            "p-qgc-inside-3",
            "We have already booked the same week for next year. Come with us and we will bring the coffee this time.",
            { styleId: "ps-qgc-body" },
          ),
          paragraph("p-qgc-sign", "With love,\nJordan and Lee", { styleId: "ps-qgc-sign" }),
        ],
      },
      "s-qgc-back": {
        id: "s-qgc-back",
        paragraphs: [
          paragraph("p-qgc-back-1", "Riverside Works\nPrinted on recycled stock", {
            styleId: "ps-qgc-meta",
          }),
        ],
      },
    },
    masterPages: {},
    // Page order is the folding instruction: front cover, inside upper, inside lower, back cover.
    pages: [
      page("pg-qgc-front", [
        rect("sh-qgc-front-band", 0, 0, PANEL_WIDTH, 10, "#c2703d"),
        rect("sh-qgc-front-rule", MARGIN, 246, 96, 3, "#c2703d"),
        textFrame("tf-qgc-front-kicker", MARGIN, 54, TEXT_WIDTH, 12, "s-qgc-kicker"),
        textFrame("tf-qgc-front-title", MARGIN, 104, TEXT_WIDTH, 132, "s-qgc-title"),
        textFrame("tf-qgc-front-sub", MARGIN, 262, TEXT_WIDTH, 72, "s-qgc-sub"),
      ]),
      page("pg-qgc-inside-upper", [
        textFrame("tf-qgc-inside-1", MARGIN, 48, TEXT_WIDTH, 288, "s-qgc-inside-1"),
      ]),
      page("pg-qgc-inside-lower", [
        textFrame("tf-qgc-inside-2", MARGIN, 48, TEXT_WIDTH, 300, "s-qgc-inside-2"),
      ]),
      page("pg-qgc-back", [
        rect("sh-qgc-back-mark", 138, 292, 30, 30, "#c2703d"),
        textFrame("tf-qgc-back-meta", MARGIN, 326, TEXT_WIDTH, 32, "s-qgc-back"),
      ]),
    ],
    assets: {},
  };
}
