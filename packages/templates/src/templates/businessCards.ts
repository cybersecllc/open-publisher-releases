/**
 * 10-up Business Cards — one US Letter sheet holding ten 3.5 × 2 in cards (252 × 144 pt), laid out
 * two across and five down with even 18 pt / 9 pt gutters for cutting.
 *
 * All ten frames share one story: a sheet is ten copies of the same card, and a single story means
 * editing the card once updates the whole sheet.
 */
import type { DocumentInput } from "@opub/core";

import {
  linkStyleTwins,
  page,
  paragraph,
  rect,
  textFrame,
  uniformMargins,
  type TemplateObject,
} from "./shared.js";

export const BUSINESS_CARDS_ID = "business-cards";

const CARD_WIDTH = 252;
const CARD_HEIGHT = 144;
const COLUMN_X = [45, 315] as const;
const ROW_Y = [18, 171, 324, 477, 630] as const;

/** Builds the ten card frames and their accent bars in reading order (left→right, top→bottom). */
function cardObjects(): TemplateObject[] {
  const objects: TemplateObject[] = [];
  ROW_Y.forEach((y, row) => {
    COLUMN_X.forEach((x, column) => {
      const slot = row * COLUMN_X.length + column + 1;
      objects.push(rect(`sh-bc-accent-${slot}`, x, y, 5, CARD_HEIGHT, "#20313f"));
      objects.push(
        textFrame(
          `tf-bc-card-${slot}`,
          x + 18,
          y + 18,
          CARD_WIDTH - 34,
          CARD_HEIGHT - 32,
          "s-bc-card",
        ),
      );
    });
  });
  return objects;
}

export function buildBusinessCards(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-business-cards",
    title: "10-up Business Cards",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: uniformMargins(18),
      bleedPt: 0,
      columns: { count: 2, gutterPt: 18 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-bc-org": { id: "ps-bc-org", name: "Organization", lineHeight: 1.2, spaceAfterPt: 2 },
        "ps-bc-name": { id: "ps-bc-name", name: "Name", lineHeight: 1.2, spaceAfterPt: 2 },
        "ps-bc-role": { id: "ps-bc-role", name: "Role", lineHeight: 1.2, spaceAfterPt: 10 },
        "ps-bc-contact": { id: "ps-bc-contact", name: "Contact", lineHeight: 1.4, spaceAfterPt: 0 },
      },
      character: {
        "cs-bc-org": {
          id: "cs-bc-org",
          name: "Organization",
          fontFamily: "Inter",
          fontWeight: 700,
          fontSizePt: 8.5,
          color: "#20313f",
        },
        "cs-bc-name": {
          id: "cs-bc-name",
          name: "Name",
          fontFamily: "Inter",
          fontWeight: 700,
          fontSizePt: 11,
          color: "#1c1c1c",
        },
        "cs-bc-role": {
          id: "cs-bc-role",
          name: "Role",
          fontFamily: "Inter",
          fontSizePt: 8.5,
          color: "#5a6b78",
        },
        "cs-bc-contact": {
          id: "cs-bc-contact",
          name: "Contact",
          fontFamily: "JetBrains Mono",
          fontSizePt: 7,
          color: "#3a3a3a",
        },
      },
    }),
    stories: {
      "s-bc-card": {
        id: "s-bc-card",
        paragraphs: [
          paragraph("p-bc-org", "Riverside Works", {
            styleId: "ps-bc-org",
            characterStyleId: "cs-bc-org",
          }),
          paragraph("p-bc-name", "Jordan A. Rivera", { styleId: "ps-bc-name" }),
          paragraph("p-bc-role", "Studio Director", { styleId: "ps-bc-role" }),
          paragraph(
            "p-bc-contact",
            "jordan@riversideworks.example\n(951) 555-0142\nriversideworks.example",
            {
              styleId: "ps-bc-contact",
            },
          ),
        ],
      },
    },
    masterPages: {},
    pages: [page("pg-bc-sheet", cardObjects())],
    assets: {},
  };
}
