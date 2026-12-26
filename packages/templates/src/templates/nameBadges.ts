/**
 * Event Name Badges (6-up) — one US Letter sheet holding six 3.5 × 2.25 in badges
 * (252 × 162 pt), laid out two across and three down with even gutters for cutting.
 *
 * Every badge carries the same merge fields (`{{FirstName}}`, `{{LastName}}`,
 * `{{Organization}}`, `{{Role}}`) and shares one story: editing the badge once updates all six.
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

export const NAME_BADGES_ID = "name-badges";

const BADGE_WIDTH = 252;
const BADGE_HEIGHT = 162;
const COLUMN_X = [36, 324] as const;
const ROW_Y = [54, 315, 576] as const;

/** Builds the six badge frames and their accent bars in reading order (left→right, top→bottom). */
function badgeObjects(): TemplateObject[] {
  const objects: TemplateObject[] = [];
  ROW_Y.forEach((y, row) => {
    COLUMN_X.forEach((x, column) => {
      const slot = row * COLUMN_X.length + column + 1;
      objects.push(rect(`sh-nb-accent-${slot}`, x, y, 6, BADGE_HEIGHT, "#20313f"));
      objects.push(
        textFrame(
          `tf-nb-badge-${slot}`,
          x + 22,
          y + 18,
          BADGE_WIDTH - 42,
          BADGE_HEIGHT - 34,
          "s-nb-badge",
          {
            paddingPt: { top: 4, right: 6, bottom: 4, left: 6 },
          },
        ),
      );
    });
  });
  return objects;
}

export function buildNameBadges(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-name-badges",
    title: "6-up Event Name Badges",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: uniformMargins(36),
      bleedPt: 0,
      columns: { count: 2, gutterPt: 36 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-nb-name": { id: "ps-nb-name", name: "Name", lineHeight: 1.15, spaceAfterPt: 3 },
        "ps-nb-org": { id: "ps-nb-org", name: "Organization", lineHeight: 1.2, spaceAfterPt: 2 },
        "ps-nb-role": { id: "ps-nb-role", name: "Role", lineHeight: 1.2, spaceAfterPt: 0 },
      },
      character: {
        "cs-nb-name": {
          id: "cs-nb-name",
          name: "Name",
          fontFamily: "Inter",
          fontWeight: 700,
          fontSizePt: 15,
          color: "#1c1c1c",
        },
        "cs-nb-org": {
          id: "cs-nb-org",
          name: "Organization",
          fontFamily: "Inter",
          fontSizePt: 10,
          color: "#3a4a56",
        },
        "cs-nb-role": {
          id: "cs-nb-role",
          name: "Role",
          fontFamily: "JetBrains Mono",
          fontSizePt: 8,
          color: "#5a6b78",
        },
      },
    }),
    stories: {
      "s-nb-badge": {
        id: "s-nb-badge",
        paragraphs: [
          paragraph("p-nb-name", "{{FirstName}} {{LastName}}", { styleId: "ps-nb-name" }),
          paragraph("p-nb-org", "{{Organization}}", { styleId: "ps-nb-org" }),
          paragraph("p-nb-role", "{{Role}}", { styleId: "ps-nb-role" }),
        ],
      },
    },
    masterPages: {},
    pages: [page("pg-nb-sheet", badgeObjects())],
    assets: {},
  };
}
