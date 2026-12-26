/**
 * Postcard — front and back of a 6 × 4 in card (432 × 288 pt). Page 1 is the picture side, page 2
 * is the writing side with a message block, a divider and a stamp box.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, rect, textFrame, uniformMargins } from "./shared.js";

export const POSTCARD_ID = "postcard";

export function buildPostcard(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-postcard",
    title: "Postcard",
    displayUnit: "in",
    pageSetup: {
      widthPt: 432,
      heightPt: 288,
      facingPages: false,
      margins: uniformMargins(24),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-pc-kicker": { id: "ps-pc-kicker", name: "Kicker", lineHeight: 1.2, spaceAfterPt: 8 },
        "ps-pc-title": { id: "ps-pc-title", name: "Title", lineHeight: 1.05, spaceAfterPt: 10 },
        "ps-pc-date": { id: "ps-pc-date", name: "Date", lineHeight: 1.3, spaceAfterPt: 0 },
        "ps-pc-message": {
          id: "ps-pc-message",
          name: "Message",
          lineHeight: 1.45,
          spaceAfterPt: 8,
        },
        "ps-pc-address": {
          id: "ps-pc-address",
          name: "Address",
          lineHeight: 1.45,
          spaceAfterPt: 0,
        },
        "ps-pc-stamp": {
          id: "ps-pc-stamp",
          name: "Stamp label",
          align: "center",
          lineHeight: 1.2,
          spaceAfterPt: 0,
        },
      },
      character: {
        "cs-pc-kicker": {
          id: "cs-pc-kicker",
          name: "Kicker",
          fontFamily: "JetBrains Mono",
          fontSizePt: 9,
          color: "#e0a458",
        },
        "cs-pc-title": {
          id: "cs-pc-title",
          name: "Title",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 28,
          color: "#ffffff",
        },
        "cs-pc-date": {
          id: "cs-pc-date",
          name: "Date",
          fontFamily: "Inter",
          fontSizePt: 11,
          color: "#f2e8d5",
        },
        "cs-pc-message": {
          id: "cs-pc-message",
          name: "Message",
          fontFamily: "Merriweather",
          fontSizePt: 9.5,
          color: "#2d2d2d",
        },
        "cs-pc-address": {
          id: "cs-pc-address",
          name: "Address",
          fontFamily: "Merriweather",
          fontSizePt: 9.5,
          color: "#2d2d2d",
        },
        "cs-pc-stamp": {
          id: "cs-pc-stamp",
          name: "Stamp label",
          fontFamily: "JetBrains Mono",
          fontSizePt: 7,
          color: "#9a9a9a",
        },
      },
    }),
    stories: {
      "s-pc-kicker": {
        id: "s-pc-kicker",
        paragraphs: [paragraph("p-pc-kicker", "YOU'RE INVITED", { styleId: "ps-pc-kicker" })],
      },
      "s-pc-front": {
        id: "s-pc-front",
        paragraphs: [
          paragraph("p-pc-front-title", "Open Studio\nWeekend", { styleId: "ps-pc-title" }),
        ],
      },
      "s-pc-date": {
        id: "s-pc-date",
        paragraphs: [paragraph("p-pc-date", "12–14 OCTOBER 2026", { styleId: "ps-pc-date" })],
      },
      "s-pc-message": {
        id: "s-pc-message",
        paragraphs: [
          paragraph(
            "p-pc-message-body",
            "Wish you were here — the light this week has been extraordinary. Come back in October and bring the camera.",
            { styleId: "ps-pc-message" },
          ),
          paragraph("p-pc-message-sign", "— Jordan", { styleId: "ps-pc-message" }),
        ],
      },
      "s-pc-address": {
        id: "s-pc-address",
        paragraphs: [
          paragraph("p-pc-address-body", "Jordan A. Rivera\n48 Mill Lane\nRiverside, CA 92501", {
            styleId: "ps-pc-address",
          }),
        ],
      },
      "s-pc-stamp": {
        id: "s-pc-stamp",
        paragraphs: [paragraph("p-pc-stamp", "STAMP", { styleId: "ps-pc-stamp" })],
      },
    },
    masterPages: {},
    pages: [
      page("pg-pc-front", [
        rect("sh-pc-front-bg", 0, 0, 432, 288, "#1f3b4d"),
        rect("sh-pc-front-block", 248, 36, 148, 152, "#e0a458"),
        textFrame("tf-pc-kicker", 36, 40, 196, 18, "s-pc-kicker"),
        textFrame("tf-pc-front-title", 36, 66, 200, 96, "s-pc-front"),
        textFrame("tf-pc-date", 36, 224, 196, 22, "s-pc-date"),
      ]),
      page("pg-pc-back", [
        rect("sh-pc-divider", 252, 24, 1, 240, "#d8d2c6"),
        rect("sh-pc-stamp", 356, 24, 52, 60, null, {
          strokeColor: "#9a9a9a",
          strokeWidthPt: 1,
        }),
        textFrame("tf-pc-stamp-label", 356, 46, 52, 14, "s-pc-stamp"),
        textFrame("tf-pc-message", 36, 40, 196, 200, "s-pc-message"),
        textFrame("tf-pc-address", 272, 108, 136, 120, "s-pc-address"),
      ]),
    ],
    assets: {},
  };
}
