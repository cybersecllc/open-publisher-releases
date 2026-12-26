/**
 * Address Labels (30-up) — one US Letter sheet holding thirty Avery 5160-compatible labels
 * (2.625 × 1 in, 189 × 72 pt), three across and ten down.
 *
 * Every label carries the same merge fields (`{{Name}}`, `{{Street}}`, `{{CityStateZip}}`) and
 * shares one story: editing the block once updates all thirty labels.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, guide, paragraph, textFrame, type TemplateObject } from "./shared.js";

export const ADDRESS_LABELS_ID = "address-labels";

const LABEL_WIDTH = 189;
const LABEL_HEIGHT = 72;
const PITCH_X = 198;
const PITCH_Y = 72;
const LEFT = 13.5;
const TOP = 36;
const COLUMNS = 3;
const ROWS = 10;
const COLUMN_X = [LEFT, LEFT + PITCH_X, LEFT + PITCH_X * 2] as const;

/** Builds the thirty label frames in reading order (left→right, top→bottom). */
function labelObjects(): TemplateObject[] {
  const objects: TemplateObject[] = [];
  for (let row = 0; row < ROWS; row += 1) {
    const y = TOP + row * PITCH_Y;
    COLUMN_X.forEach((x, column) => {
      const slot = row * COLUMNS + column + 1;
      objects.push(
        textFrame(`tf-al-label-${slot}`, x, y, LABEL_WIDTH, LABEL_HEIGHT, "s-al-address", {
          paddingPt: { top: 8, right: 8, bottom: 8, left: 8 },
          verticalAlign: "middle",
        }),
      );
    });
  }
  return objects;
}

/** Cut guides along the label grid: two vertical rules and the nine horizontal pitches. */
function labelGuides(): DocumentInput["pages"][number]["guides"] {
  const guides = [
    guide("gd-al-col-1", "x", LEFT + PITCH_X),
    guide("gd-al-col-2", "x", LEFT + PITCH_X * 2),
  ];
  for (let row = 1; row < ROWS; row += 1) {
    guides.push(guide(`gd-al-row-${row}`, "y", TOP + row * PITCH_Y));
  }
  return guides;
}

export function buildAddressLabels(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-address-labels",
    title: "30-up Address Labels",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: TOP, bottom: TOP, inside: LEFT, outside: LEFT },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-al-name": { id: "ps-al-name", name: "Name", lineHeight: 1.2, spaceAfterPt: 2 },
        "ps-al-street": { id: "ps-al-street", name: "Street", lineHeight: 1.25, spaceAfterPt: 0 },
        "ps-al-city": {
          id: "ps-al-city",
          name: "City, State ZIP",
          lineHeight: 1.25,
          spaceAfterPt: 0,
        },
      },
      character: {
        "cs-al-name": {
          id: "cs-al-name",
          name: "Name",
          fontFamily: "Inter",
          fontWeight: 700,
          fontSizePt: 9,
          color: "#1c1c1c",
        },
        "cs-al-street": {
          id: "cs-al-street",
          name: "Street",
          fontFamily: "Inter",
          fontSizePt: 8.5,
          color: "#2d2d2d",
        },
        "cs-al-city": {
          id: "cs-al-city",
          name: "City, State ZIP",
          fontFamily: "Inter",
          fontSizePt: 8.5,
          color: "#2d2d2d",
        },
      },
    }),
    stories: {
      "s-al-address": {
        id: "s-al-address",
        paragraphs: [
          paragraph("p-al-name", "{{Name}}", { styleId: "ps-al-name" }),
          paragraph("p-al-street", "{{Street}}", { styleId: "ps-al-street" }),
          paragraph("p-al-city", "{{CityStateZip}}", { styleId: "ps-al-city" }),
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg-al-sheet",
        objects: labelObjects(),
        guides: labelGuides(),
      },
    ],
    assets: {},
  };
}
