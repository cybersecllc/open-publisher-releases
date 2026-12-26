/**
 * Greeting Card — half-fold US Letter landscape (792 × 612 pt). The sheet folds once down the
 * centre line at x = 396, so page 1 is the outside (back cover left, front cover right) and page 2
 * is the inside spread. Both pages carry the fold guide; only page 1 names its panels
 * (`panelLabels`, #224) — the editor draws "Back" and "Front" above the fold edges as non-printing
 * chrome, and the inside spread is left unnamed.
 */
import type { DocumentInput } from "@opub/core";

import {
  linkStyleTwins,
  guide,
  page,
  paragraph,
  rect,
  textFrame,
  uniformMargins,
} from "./shared.js";

export const GREETING_CARD_ID = "greeting-card";

const FOLD_X = 396;

/** A card panel: 396 pt wide with 48 pt of breathing room inside each half. */
function panel(pageNo: number, side: "left" | "right", storyId: string) {
  const x = side === "left" ? 48 : FOLD_X + 48;
  return textFrame(`tf-gc-p${pageNo}-${side}`, x, 96, FOLD_X - 96, 420, storyId);
}

export function buildGreetingCard(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-greeting-card",
    title: "Greeting Card",
    displayUnit: "in",
    pageSetup: {
      widthPt: 792,
      heightPt: 612,
      // Each page is already a full two-panel folded side, so the document is not a facing-page
      // spread — same shape as the tri-fold brochure and the postcard.
      facingPages: false,
      margins: uniformMargins(36),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-gc-title": {
          id: "ps-gc-title",
          name: "Cover Title",
          align: "center",
          lineHeight: 1.1,
          spaceAfterPt: 14,
        },
        "ps-gc-sub": {
          id: "ps-gc-sub",
          name: "Cover Subtitle",
          align: "center",
          lineHeight: 1.4,
          spaceAfterPt: 0,
        },
        "ps-gc-body": { id: "ps-gc-body", name: "Message", lineHeight: 1.5, spaceAfterPt: 12 },
        "ps-gc-sign": {
          id: "ps-gc-sign",
          name: "Signature",
          align: "right",
          lineHeight: 1.4,
          spaceAfterPt: 0,
        },
        "ps-gc-meta": {
          id: "ps-gc-meta",
          name: "Imprint",
          align: "center",
          lineHeight: 1.4,
          spaceAfterPt: 0,
        },
      },
      character: {
        "cs-gc-title": {
          id: "cs-gc-title",
          name: "Cover Title",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 40,
          color: "#20313f",
        },
        "cs-gc-sub": {
          id: "cs-gc-sub",
          name: "Cover Subtitle",
          fontFamily: "Merriweather",
          italic: true,
          fontSizePt: 13,
          color: "#5a6b78",
        },
        "cs-gc-body": {
          id: "cs-gc-body",
          name: "Message",
          fontFamily: "Merriweather",
          fontSizePt: 12,
          color: "#2d2d2d",
        },
        "cs-gc-sign": {
          id: "cs-gc-sign",
          name: "Signature",
          fontFamily: "Merriweather",
          italic: true,
          fontSizePt: 12,
          color: "#2d2d2d",
        },
        "cs-gc-meta": {
          id: "cs-gc-meta",
          name: "Imprint",
          fontFamily: "JetBrains Mono",
          fontSizePt: 7.5,
          color: "#8a8a8a",
        },
      },
    }),
    stories: {
      "s-gc-front": {
        id: "s-gc-front",
        paragraphs: [
          paragraph("p-gc-front-title", "Thank You", { styleId: "ps-gc-title" }),
          paragraph("p-gc-front-sub", "for a weekend in the mountains, and for the good coffee.", {
            styleId: "ps-gc-sub",
          }),
        ],
      },
      "s-gc-back": {
        id: "s-gc-back",
        paragraphs: [
          paragraph("p-gc-back-meta", "RIVERSIDE WORKS · 14 MILL LANE", { styleId: "ps-gc-meta" }),
        ],
      },
      "s-gc-inside-left": {
        id: "s-gc-inside-left",
        paragraphs: [
          paragraph("p-gc-inside-1", "Dear Sam and Ada,", { styleId: "ps-gc-body" }),
          paragraph(
            "p-gc-inside-2",
            "The cabin was warm, the trail was quiet, and the bread you sent home survived the drive. Thank you for thinking of us.",
            { styleId: "ps-gc-body" },
          ),
        ],
      },
      "s-gc-inside-right": {
        id: "s-gc-inside-right",
        paragraphs: [
          paragraph(
            "p-gc-inside-3",
            "We have already booked the same week for next year. Come with us and we will bring the coffee this time.",
            { styleId: "ps-gc-body" },
          ),
          paragraph("p-gc-sign", "With love,\nJordan and Lee", { styleId: "ps-gc-sign" }),
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        ...page("pg-gc-outside", [
          panel(1, "left", "s-gc-back"),
          rect("sh-gc-front-rule", FOLD_X + 48, 470, FOLD_X - 96, 3, "#c2703d"),
          panel(1, "right", "s-gc-front"),
        ]),
        guides: [guide("gd-gc-p1-fold", "x", FOLD_X)],
        panelLabels: ["Back", "Front"],
      },
      {
        ...page("pg-gc-inside", [
          panel(2, "left", "s-gc-inside-left"),
          panel(2, "right", "s-gc-inside-right"),
        ]),
        guides: [guide("gd-gc-p2-fold", "x", FOLD_X)],
        panelLabels: [],
      },
    ],
    assets: {},
  };
}
