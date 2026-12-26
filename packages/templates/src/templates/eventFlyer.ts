/**
 * Event Flyer — one US Letter portrait page: a full-width colour band for the headline, a warm
 * accent rule, the details block, and a footer band carrying the venue.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, rect, textFrame, uniformMargins } from "./shared.js";

export const EVENT_FLYER_ID = "event-flyer";

export function buildEventFlyer(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-event-flyer",
    title: "Event Flyer",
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
        "ps-flyer-kicker": {
          id: "ps-flyer-kicker",
          name: "Kicker",
          lineHeight: 1.2,
          spaceAfterPt: 8,
        },
        "ps-flyer-title": {
          id: "ps-flyer-title",
          name: "Headline",
          lineHeight: 1.02,
          spaceAfterPt: 12,
        },
        "ps-flyer-date": { id: "ps-flyer-date", name: "Date", lineHeight: 1.2, spaceAfterPt: 0 },
        "ps-flyer-body": { id: "ps-flyer-body", name: "Body", lineHeight: 1.45, spaceAfterPt: 9 },
        "ps-flyer-venue": { id: "ps-flyer-venue", name: "Venue", lineHeight: 1.3, spaceAfterPt: 2 },
      },
      character: {
        "cs-flyer-kicker": {
          id: "cs-flyer-kicker",
          name: "Kicker",
          fontFamily: "JetBrains Mono",
          fontSizePt: 10,
          color: "#e0a458",
        },
        "cs-flyer-title": {
          id: "cs-flyer-title",
          name: "Headline",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 46,
          color: "#ffffff",
        },
        "cs-flyer-date": {
          id: "cs-flyer-date",
          name: "Date",
          fontFamily: "Inter",
          fontWeight: 700,
          fontSizePt: 15,
          color: "#e0a458",
        },
        "cs-flyer-body": {
          id: "cs-flyer-body",
          name: "Body",
          fontFamily: "Inter",
          fontSizePt: 12,
          color: "#232323",
        },
        "cs-flyer-venue": {
          id: "cs-flyer-venue",
          name: "Venue",
          fontFamily: "Inter",
          fontSizePt: 11,
          color: "#ffffff",
        },
      },
    }),
    stories: {
      "s-flyer-kicker": {
        id: "s-flyer-kicker",
        paragraphs: [
          paragraph("p-flyer-kicker", "RIVERSIDE WORKS PRESENTS", { styleId: "ps-flyer-kicker" }),
        ],
      },
      "s-flyer-title": {
        id: "s-flyer-title",
        paragraphs: [
          paragraph("p-flyer-title", "Open Studio Weekend", { styleId: "ps-flyer-title" }),
        ],
      },
      "s-flyer-date": {
        id: "s-flyer-date",
        paragraphs: [
          paragraph("p-flyer-date", "12–14 OCTOBER 2026 · 10 AM – 6 PM", {
            styleId: "ps-flyer-date",
          }),
        ],
      },
      "s-flyer-body": {
        id: "s-flyer-body",
        paragraphs: [
          paragraph(
            "p-flyer-body-1",
            "Three days of printmaking, ceramics and letterpress in the old riverside works. Watch a press run, throw a bowl on the wheel, or pull your own letterpress print to take home.",
            { styleId: "ps-flyer-body" },
          ),
          paragraph(
            "p-flyer-body-2",
            "Demonstrations run hourly. All materials are provided and every workshop is free, though places are limited and given out on the day.",
            { styleId: "ps-flyer-body" },
          ),
          paragraph("p-flyer-body-3", "Free entry · step-free access · all ages welcome", {
            styleId: "ps-flyer-body",
          }),
        ],
      },
      "s-flyer-venue": {
        id: "s-flyer-venue",
        paragraphs: [
          paragraph("p-flyer-venue-1", "Riverside Works, 14 Mill Lane", {
            styleId: "ps-flyer-venue",
          }),
          paragraph("p-flyer-venue-2", "riversideworks.example/open-studio", {
            styleId: "ps-flyer-venue",
          }),
        ],
      },
    },
    masterPages: {},
    pages: [
      page("pg-flyer-1", [
        rect("sh-flyer-band", 0, 0, 612, 300, "#12263a"),
        rect("sh-flyer-accent", 0, 300, 612, 8, "#e0a458"),
        textFrame("tf-flyer-kicker", 54, 60, 504, 20, "s-flyer-kicker"),
        textFrame("tf-flyer-title", 54, 88, 504, 160, "s-flyer-title"),
        textFrame("tf-flyer-date", 54, 252, 504, 28, "s-flyer-date"),
        textFrame("tf-flyer-body", 54, 340, 504, 240, "s-flyer-body"),
        rect("sh-flyer-footer", 0, 700, 612, 92, "#12263a"),
        textFrame("tf-flyer-venue", 54, 730, 504, 48, "s-flyer-venue"),
      ]),
    ],
    assets: {},
  };
}
