/**
 * Tri-Fold Brochure — US Letter landscape, two sides, three panels per side.
 *
 * Side 1 is the outside of the sheet: the left panel folds in as the flap, the middle is the back
 * cover, the right is the front cover. Side 2 is the inside spread. Fold guides sit at one third
 * and two thirds of the 792 pt width (264 and 528) on both pages, so the printer-facing folds line
 * up whichever side is being folded.
 *
 * Side 1 therefore names its three panels (`panelLabels`, #224): the editor draws those names above
 * the fold edges as non-printing chrome. Side 2 gets none — its panels are the inside spread, whose
 * three columns need no reader-facing name — and the labels are never page objects, so the layout
 * engine and the PDF exporter cannot see them.
 */
import type { DocumentInput } from "@opub/core";

import {
  guide,
  page,
  paragraph,
  rect,
  textFrame,
  uniformMargins,
  linkStyleTwins,
  type TemplateObject,
} from "./shared.js";

export const TRI_FOLD_BROCHURE_ID = "tri-fold-brochure";

const PAGE_WIDTH = 792;
const PAGE_HEIGHT = 612;
const PANEL = PAGE_WIDTH / 3; // 264
const PANEL_PAD = 24;
const PANEL_TOP = 36;
const PANEL_HEIGHT = 540;

function panelObjects(pageNo: number, index: number, storyId: string): TemplateObject {
  return textFrame(
    `tf-tri-p${pageNo}-${index + 1}`,
    index * PANEL + PANEL_PAD,
    PANEL_TOP,
    PANEL - PANEL_PAD * 2,
    PANEL_HEIGHT,
    storyId,
  );
}

const foldGuides = (pageNo: number) => [
  guide(`gd-tri-p${pageNo}-fold-1`, "x", PANEL),
  guide(`gd-tri-p${pageNo}-fold-2`, "x", PANEL * 2),
];

export function buildTriFoldBrochure(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-tri-fold-brochure",
    title: "Tri-Fold Brochure",
    displayUnit: "in",
    pageSetup: {
      widthPt: PAGE_WIDTH,
      heightPt: PAGE_HEIGHT,
      facingPages: false,
      margins: uniformMargins(24),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-tri-title": {
          id: "ps-tri-title",
          name: "Cover Title",
          lineHeight: 1.05,
          spaceAfterPt: 12,
        },
        "ps-tri-sub": {
          id: "ps-tri-sub",
          name: "Cover Subtitle",
          lineHeight: 1.3,
          spaceAfterPt: 10,
        },
        "ps-tri-heading": {
          id: "ps-tri-heading",
          name: "Panel Heading",
          lineHeight: 1.2,
          spaceAfterPt: 8,
        },
        "ps-tri-body": { id: "ps-tri-body", name: "Panel Body", lineHeight: 1.4, spaceAfterPt: 8 },
        "ps-tri-label": { id: "ps-tri-label", name: "Label", lineHeight: 1.2, spaceAfterPt: 4 },
      },
      character: {
        "cs-tri-title": {
          id: "cs-tri-title",
          name: "Cover Title",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 30,
          color: "#20313f",
        },
        "cs-tri-sub": {
          id: "cs-tri-sub",
          name: "Cover Subtitle",
          fontFamily: "Inter",
          fontWeight: 400,
          fontSizePt: 12,
          color: "#5a6b78",
        },
        "cs-tri-heading": {
          id: "cs-tri-heading",
          name: "Panel Heading",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 15,
          color: "#20313f",
        },
        "cs-tri-body": {
          id: "cs-tri-body",
          name: "Panel Body",
          fontFamily: "Merriweather",
          fontWeight: 400,
          fontSizePt: 9.5,
          color: "#2d2d2d",
        },
        "cs-tri-label": {
          id: "cs-tri-label",
          name: "Label",
          fontFamily: "JetBrains Mono",
          fontWeight: 400,
          fontSizePt: 8,
          color: "#7c8a95",
        },
      },
    }),
    stories: {
      "s-tri-front": {
        id: "s-tri-front",
        paragraphs: [
          paragraph("p-tri-front-kicker", "OCTOBER 12–14", { styleId: "ps-tri-label" }),
          paragraph("p-tri-front-title", "Autumn Open Studio", { styleId: "ps-tri-title" }),
          paragraph(
            "p-tri-front-sub",
            "Three days of printmaking, ceramics and letterpress in the old riverside works.",
            { styleId: "ps-tri-sub" },
          ),
          paragraph("p-tri-front-cta", "Free entry · 10 am – 6 pm", { styleId: "ps-tri-sub" }),
        ],
      },
      "s-tri-back": {
        id: "s-tri-back",
        paragraphs: [
          paragraph("p-tri-back-name", "Riverside Works", { styleId: "ps-tri-heading" }),
          paragraph("p-tri-back-addr", "14 Mill Lane\nRiverside, CA 92501", {
            styleId: "ps-tri-body",
          }),
          paragraph(
            "p-tri-back-contact",
            "hello@riversideworks.example\n(951) 555-0142\nriversideworks.example",
            {
              styleId: "ps-tri-body",
            },
          ),
          paragraph("p-tri-back-note", "Studio open Thursdays by appointment.", {
            styleId: "ps-tri-body",
          }),
        ],
      },
      "s-tri-flap": {
        id: "s-tri-flap",
        paragraphs: [
          paragraph("p-tri-flap-head", "Get Involved", { styleId: "ps-tri-heading" }),
          paragraph(
            "p-tri-flap-body",
            "Members get first pick of the kiln schedule and a place in the winter show. Ask at the front desk or sign up online.",
            { styleId: "ps-tri-body" },
          ),
          paragraph("p-tri-flap-url", "riversideworks.example/members", { styleId: "ps-tri-body" }),
        ],
      },
      "s-tri-inside-1": {
        id: "s-tri-inside-1",
        paragraphs: [
          paragraph("p-tri-in1-kicker", "WHAT TO EXPECT", { styleId: "ps-tri-label" }),
          paragraph("p-tri-in1-head", "See the work being made", { styleId: "ps-tri-heading" }),
          paragraph(
            "p-tri-in1-body",
            "Every studio opens its doors for the weekend. Watch a press run, throw a bowl on the wheel, or pull your own letterpress print to take home.",
            { styleId: "ps-tri-body" },
          ),
          paragraph(
            "p-tri-in1-body2",
            "Demonstrations run hourly and all materials are provided.",
            { styleId: "ps-tri-body" },
          ),
        ],
      },
      "s-tri-inside-2": {
        id: "s-tri-inside-2",
        paragraphs: [
          paragraph("p-tri-in2-kicker", "SCHEDULE", { styleId: "ps-tri-label" }),
          paragraph("p-tri-in2-head", "Friday to Sunday", { styleId: "ps-tri-heading" }),
          paragraph(
            "p-tri-in2-body",
            "10:00  Doors open and press demos\n12:30  Wheel-throwing workshop\n14:00  Letterpress taster\n16:00  Artist talk in the yard",
            { styleId: "ps-tri-body" },
          ),
        ],
      },
      "s-tri-inside-3": {
        id: "s-tri-inside-3",
        paragraphs: [
          paragraph("p-tri-in3-kicker", "VISIT", { styleId: "ps-tri-label" }),
          paragraph("p-tri-in3-head", "Finding the works", { styleId: "ps-tri-heading" }),
          paragraph(
            "p-tri-in3-body",
            "Two blocks from the Riverside transit stop, with bike parking in the courtyard. Street parking on Mill Lane is free at weekends.",
            { styleId: "ps-tri-body" },
          ),
          paragraph("p-tri-in3-note", "Step-free access through the north gate.", {
            styleId: "ps-tri-body",
          }),
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        ...page("pg-tri-outside", [
          rect(
            "sh-tri-front-band",
            PANEL * 2 + PANEL_PAD,
            500,
            PANEL - PANEL_PAD * 2,
            6,
            "#c2703d",
          ),
          panelObjects(1, 0, "s-tri-flap"),
          panelObjects(1, 1, "s-tri-back"),
          panelObjects(1, 2, "s-tri-front"),
        ]),
        guides: foldGuides(1),
        panelLabels: ["Inside Flap", "Back Panel", "Front Cover"],
      },
      {
        ...page("pg-tri-inside", [
          panelObjects(2, 0, "s-tri-inside-1"),
          panelObjects(2, 1, "s-tri-inside-2"),
          panelObjects(2, 2, "s-tri-inside-3"),
        ]),
        guides: foldGuides(2),
        panelLabels: [],
      },
    ],
    assets: {},
  };
}
