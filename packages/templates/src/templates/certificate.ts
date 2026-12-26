/**
 * Certificate of Achievement — one US Letter landscape page (792 × 612 pt) with a double-rule
 * border, a centred title, a name line and two signature rules.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, rect, textFrame, uniformMargins } from "./shared.js";

export const CERTIFICATE_ID = "certificate";

export function buildCertificate(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-certificate",
    title: "Certificate of Achievement",
    displayUnit: "in",
    pageSetup: {
      widthPt: 792,
      heightPt: 612,
      facingPages: false,
      margins: uniformMargins(48),
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-cert-title": {
          id: "ps-cert-title",
          name: "Title",
          align: "center",
          lineHeight: 1.1,
          spaceAfterPt: 10,
        },
        "ps-cert-intro": {
          id: "ps-cert-intro",
          name: "Intro",
          align: "center",
          lineHeight: 1.4,
          spaceAfterPt: 8,
        },
        "ps-cert-name": {
          id: "ps-cert-name",
          name: "Name",
          align: "center",
          lineHeight: 1.1,
          spaceAfterPt: 10,
        },
        "ps-cert-body": {
          id: "ps-cert-body",
          name: "Body",
          align: "center",
          lineHeight: 1.5,
          spaceAfterPt: 0,
        },
        "ps-cert-caption": {
          id: "ps-cert-caption",
          name: "Caption",
          align: "center",
          lineHeight: 1.3,
          spaceAfterPt: 0,
        },
      },
      character: {
        "cs-cert-title": {
          id: "cs-cert-title",
          name: "Title",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 30,
          color: "#3d2f1f",
        },
        "cs-cert-intro": {
          id: "cs-cert-intro",
          name: "Intro",
          fontFamily: "Inter",
          fontSizePt: 11,
          color: "#6b6257",
        },
        "cs-cert-name": {
          id: "cs-cert-name",
          name: "Name",
          fontFamily: "Lora",
          italic: true,
          fontSizePt: 38,
          color: "#1c1c1c",
        },
        "cs-cert-body": {
          id: "cs-cert-body",
          name: "Body",
          fontFamily: "Merriweather",
          fontSizePt: 11,
          color: "#2d2d2d",
        },
        "cs-cert-caption": {
          id: "cs-cert-caption",
          name: "Caption",
          fontFamily: "Inter",
          fontSizePt: 8.5,
          color: "#6b6257",
        },
      },
    }),
    stories: {
      "s-cert-title": {
        id: "s-cert-title",
        paragraphs: [
          paragraph("p-cert-title", "Certificate of Achievement", { styleId: "ps-cert-title" }),
          paragraph("p-cert-intro", "This certificate is presented to", {
            styleId: "ps-cert-intro",
          }),
        ],
      },
      "s-cert-name": {
        id: "s-cert-name",
        paragraphs: [paragraph("p-cert-name", "Jordan A. Rivera", { styleId: "ps-cert-name" })],
      },
      "s-cert-body": {
        id: "s-cert-body",
        paragraphs: [
          paragraph(
            "p-cert-body",
            "for three years of patient teaching, for keeping the studio open through the quiet months, and for showing a generation of students that a clean print is worth the wait.",
            { styleId: "ps-cert-body" },
          ),
        ],
      },
      "s-cert-date": {
        id: "s-cert-date",
        paragraphs: [
          paragraph("p-cert-date", "Awarded 21 December 2026", { styleId: "ps-cert-caption" }),
        ],
      },
      "s-cert-sign-left": {
        id: "s-cert-sign-left",
        paragraphs: [
          paragraph("p-cert-sign-left", "Mara Ellison, Director", { styleId: "ps-cert-caption" }),
        ],
      },
      "s-cert-sign-right": {
        id: "s-cert-sign-right",
        paragraphs: [
          paragraph("p-cert-sign-right", "Sam Okafor, Board Chair", { styleId: "ps-cert-caption" }),
        ],
      },
    },
    masterPages: {},
    pages: [
      page("pg-cert-1", [
        rect("sh-cert-outer", 36, 36, 720, 540, null, {
          strokeColor: "#8a6d3b",
          strokeWidthPt: 3,
        }),
        rect("sh-cert-inner", 48, 48, 696, 516, null, {
          strokeColor: "#c9b48a",
          strokeWidthPt: 1,
        }),
        textFrame("tf-cert-title", 96, 96, 600, 90, "s-cert-title"),
        textFrame("tf-cert-name", 96, 208, 600, 70, "s-cert-name"),
        textFrame("tf-cert-body", 156, 292, 480, 96, "s-cert-body"),
        textFrame("tf-cert-date", 96, 400, 600, 18, "s-cert-date"),
        rect("sh-cert-sign-left", 140, 466, 200, 1, "#8a8a8a"),
        rect("sh-cert-sign-right", 452, 466, 200, 1, "#8a8a8a"),
        textFrame("tf-cert-sign-left", 140, 474, 200, 18, "s-cert-sign-left"),
        textFrame("tf-cert-sign-right", 452, 474, 200, 18, "s-cert-sign-right"),
      ]),
    ],
    assets: {},
  };
}
