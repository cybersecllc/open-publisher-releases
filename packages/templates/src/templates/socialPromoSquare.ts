/**
 * Social Promo Square — one 1080 × 1080 px social post, authored at 810 × 810 pt.
 *
 * The canvas is the square preset from `apps/web/src/state/pageSetup.ts` (#212): the platform size
 * is published in CSS pixels, `1 px = 0.75 pt`, so 1080 px is exactly 810 pt. The layout is a
 * full-bleed dark field with a warm accent rule, one oversized headline, a short details block and
 * a handle strip inside a lower band — everything inside a 72 pt safe area, and nothing crosses the
 * page edge except the two background bands that are meant to bleed.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, rect, textFrame, uniformMargins } from "./shared.js";

export const SOCIAL_PROMO_SQUARE_ID = "social-promo-square";

export function buildSocialPromoSquare(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-social-promo-square",
    title: "Social Promo Square",
    displayUnit: "in",
    pageSetup: {
      widthPt: 810,
      heightPt: 810,
      facingPages: false,
      margins: uniformMargins(72),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-sps-kicker": { id: "ps-sps-kicker", name: "Kicker", lineHeight: 1.2, spaceAfterPt: 0 },
        "ps-sps-title": { id: "ps-sps-title", name: "Headline", lineHeight: 1.02, spaceAfterPt: 0 },
        "ps-sps-body": { id: "ps-sps-body", name: "Details", lineHeight: 1.45, spaceAfterPt: 8 },
        "ps-sps-date": { id: "ps-sps-date", name: "Date", lineHeight: 1.2, spaceAfterPt: 0 },
        "ps-sps-handle": { id: "ps-sps-handle", name: "Handle", lineHeight: 1.3, spaceAfterPt: 0 },
      },
      character: {
        "cs-sps-kicker": {
          id: "cs-sps-kicker",
          name: "Kicker",
          fontFamily: "JetBrains Mono",
          fontSizePt: 12,
          color: "#e0a458",
        },
        "cs-sps-title": {
          id: "cs-sps-title",
          name: "Headline",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 76,
          color: "#ffffff",
        },
        "cs-sps-body": {
          id: "cs-sps-body",
          name: "Details",
          fontFamily: "Inter",
          fontSizePt: 18,
          color: "#c7d8e2",
        },
        "cs-sps-date": {
          id: "cs-sps-date",
          name: "Date",
          fontFamily: "Inter",
          fontWeight: 700,
          fontSizePt: 26,
          color: "#e0a458",
        },
        "cs-sps-handle": {
          id: "cs-sps-handle",
          name: "Handle",
          fontFamily: "JetBrains Mono",
          fontSizePt: 14,
          color: "#7fa6b8",
        },
      },
    }),
    stories: {
      "s-sps-kicker": {
        id: "s-sps-kicker",
        paragraphs: [
          paragraph("p-sps-kicker", "RIVERSIDE WORKS PRESENTS", { styleId: "ps-sps-kicker" }),
        ],
      },
      "s-sps-title": {
        id: "s-sps-title",
        paragraphs: [paragraph("p-sps-title", "Open Studio\nWeekend", { styleId: "ps-sps-title" })],
      },
      "s-sps-body": {
        id: "s-sps-body",
        paragraphs: [
          paragraph(
            "p-sps-body",
            "Three days of printmaking, ceramics and letterpress in the old riverside works. Free entry, all ages.",
            { styleId: "ps-sps-body" },
          ),
        ],
      },
      "s-sps-date": {
        id: "s-sps-date",
        paragraphs: [paragraph("p-sps-date", "12–14 OCTOBER 2026", { styleId: "ps-sps-date" })],
      },
      "s-sps-handle": {
        id: "s-sps-handle",
        paragraphs: [
          paragraph("p-sps-handle", "riversideworks.example · @riversideworks", {
            styleId: "ps-sps-handle",
          }),
        ],
      },
    },
    masterPages: {},
    pages: [
      page("pg-sps-1", [
        rect("sh-sps-bg", 0, 0, 810, 810, "#0f1e28"),
        rect("sh-sps-band", 0, 592, 810, 218, "#14313f"),
        rect("sh-sps-rule-top", 0, 0, 810, 10, "#e0a458"),
        rect("sh-sps-mark", 692, 96, 38, 38, "#e0a458"),
        rect("sh-sps-mark-line", 709, 150, 4, 90, "#2a566b"),
        textFrame("tf-sps-kicker", 72, 72, 520, 20, "s-sps-kicker"),
        textFrame("tf-sps-title", 72, 104, 610, 210, "s-sps-title"),
        rect("sh-sps-accent", 72, 320, 150, 6, "#e0a458"),
        textFrame("tf-sps-body", 72, 350, 470, 130, "s-sps-body"),
        textFrame("tf-sps-date", 72, 500, 450, 36, "s-sps-date"),
        textFrame("tf-sps-handle", 72, 702, 660, 24, "s-sps-handle"),
      ]),
    ],
    assets: {},
  };
}
