/** Blank US Letter — a single letter-size page with a full-width body frame ready for text. */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, textFrame, uniformMargins } from "./shared.js";

export const BLANK_LETTER_ID = "blank-letter";

/** Letter is 8.5 × 11 in = 612 × 792 pt; 0.75 in margins leave a 504 × 684 pt text area. */
export function buildBlankLetter(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-blank-letter",
    title: "Blank US Letter",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: uniformMargins(54),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-blank-body": { id: "ps-blank-body", name: "Body", lineHeight: 1.4, spaceAfterPt: 6 },
      },
      character: {
        "cs-blank-body": {
          id: "cs-blank-body",
          name: "Body",
          fontFamily: "Inter",
          fontSizePt: 12,
          color: "#1a1a1a",
        },
      },
    }),
    stories: {
      "s-blank-body": {
        id: "s-blank-body",
        paragraphs: [
          paragraph("p-blank-body", "Start typing your letter here.", { styleId: "ps-blank-body" }),
        ],
      },
    },
    masterPages: {},
    pages: [
      page("pg-blank-letter-1", [
        textFrame("tf-blank-body", 54, 54, 504, 684, "s-blank-body", {
          paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
        }),
      ]),
    ],
    assets: {},
  };
}
