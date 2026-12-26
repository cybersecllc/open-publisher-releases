/** Blank A4 — one A4 page (210 × 297 mm) with a full-width body frame ready for text. */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, textFrame, uniformMargins } from "./shared.js";

export const BLANK_A4_ID = "blank-a4";

/** A4 is 595.2756 × 841.8898 pt; 20 mm margins are 56.6929 pt on every side. */
export function buildBlankA4(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-blank-a4",
    title: "Blank A4",
    displayUnit: "mm",
    pageSetup: {
      widthPt: 595.2755905511812,
      heightPt: 841.8897637795277,
      facingPages: false,
      margins: uniformMargins(56.69291338582677),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-a4-body": { id: "ps-a4-body", name: "Body", lineHeight: 1.4, spaceAfterPt: 6 },
      },
      character: {
        "cs-a4-body": {
          id: "cs-a4-body",
          name: "Body",
          fontFamily: "Inter",
          fontSizePt: 12,
          color: "#1a1a1a",
        },
      },
    }),
    stories: {
      "s-a4-body": {
        id: "s-a4-body",
        paragraphs: [
          paragraph("p-a4-body", "Start typing your document here.", { styleId: "ps-a4-body" }),
        ],
      },
    },
    masterPages: {},
    pages: [
      page("pg-blank-a4-1", [
        textFrame(
          "tf-a4-body",
          56.69291338582677,
          56.69291338582677,
          481.8897637795276,
          728.503937007874,
          "s-a4-body",
        ),
      ]),
    ],
    assets: {},
  };
}
