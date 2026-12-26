/**
 * 4-Page Newsletter — US Letter, facing pages, one story linked across two pages, and a master
 * page carrying the running head plus `{{pageNumber}} / {{pageCount}}`.
 *
 * The chain is deliberately a single story (`s-news-body`) shared by four frames, two per page:
 * `tf-news-body-1 → 2 → 3 → 4`. Because every frame names the same story, reflowing any frame moves
 * text through the whole chain — the linked-frame behaviour the template exists to demonstrate.
 */
import type { DocumentInput } from "@opub/core";

import { linkStyleTwins, page, paragraph, rect, textFrame, type TemplateObject } from "./shared.js";

export const NEWSLETTER_ID = "newsletter";

const COLUMN_LEFT = 54;
const COLUMN_RIGHT = 318;
const COLUMN_WIDTH = 240;

const masterObjects: TemplateObject[] = [
  rect("sh-news-rule", 54, 42, 504, 1, "#c9c2b6"),
  textFrame("tf-news-running-head", 54, 22, 360, 14, "s-news-running-head"),
  rect("sh-news-footer-rule", 54, 738, 504, 1, "#c9c2b6"),
  textFrame("tf-news-page-number", 366, 744, 192, 16, "s-news-page-number", {
    verticalAlign: "top",
  }),
];

/** Builds a framed page bound to the newsletter master. */
function newsPage(id: string, objects: readonly TemplateObject[]): DocumentInput["pages"][number] {
  return { ...page(id, objects), masterPageId: "mp-newsletter" };
}

export function buildNewsletter(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "tpl-newsletter",
    title: "4-Page Newsletter",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: true,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      bleedPt: 0,
      columns: { count: 2, gutterPt: 18 },
    },
    styles: linkStyleTwins({
      paragraph: {
        "ps-news-title": {
          id: "ps-news-title",
          name: "Masthead",
          lineHeight: 1.05,
          spaceAfterPt: 6,
        },
        "ps-news-deck": { id: "ps-news-deck", name: "Deck", lineHeight: 1.3, spaceAfterPt: 12 },
        "ps-news-body": {
          id: "ps-news-body",
          name: "Body",
          align: "justify",
          lineHeight: 1.35,
          spaceAfterPt: 7,
          firstLineIndentPt: 10,
        },
        "ps-news-heading": {
          id: "ps-news-heading",
          name: "Heading",
          lineHeight: 1.2,
          spaceBeforePt: 10,
          spaceAfterPt: 6,
        },
        "ps-news-list": {
          id: "ps-news-list",
          name: "List item",
          lineHeight: 1.35,
          spaceAfterPt: 4,
          listType: "bullet",
        },
        "ps-news-meta": { id: "ps-news-meta", name: "Meta", lineHeight: 1.2, spaceAfterPt: 4 },
      },
      character: {
        "cs-news-title": {
          id: "cs-news-title",
          name: "Masthead",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 34,
          color: "#1c1c1c",
        },
        "cs-news-deck": {
          id: "cs-news-deck",
          name: "Deck",
          fontFamily: "Merriweather",
          italic: true,
          fontSizePt: 12,
          color: "#4a4a4a",
        },
        "cs-news-body": {
          id: "cs-news-body",
          name: "Body",
          fontFamily: "Merriweather",
          fontSizePt: 10.5,
          color: "#202020",
        },
        "cs-news-heading": {
          id: "cs-news-heading",
          name: "Heading",
          fontFamily: "Lora",
          fontWeight: 700,
          fontSizePt: 16,
          color: "#1c1c1c",
        },
        "cs-news-meta": {
          id: "cs-news-meta",
          name: "Meta",
          fontFamily: "JetBrains Mono",
          fontSizePt: 8,
          color: "#6b6b6b",
        },
      },
    }),
    stories: {
      "s-news-running-head": {
        id: "s-news-running-head",
        paragraphs: [
          paragraph("p-news-running-head", "THE RIVERSIDE GAZETTE", { styleId: "ps-news-meta" }),
        ],
      },
      "s-news-page-number": {
        id: "s-news-page-number",
        paragraphs: [
          paragraph("p-news-page-number", "PAGE {{pageNumber}} OF {{pageCount}}", {
            styleId: "ps-news-meta",
            align: "right",
          }),
        ],
      },
      "s-news-head": {
        id: "s-news-head",
        paragraphs: [
          paragraph("p-news-title", "Riverside Gazette", { styleId: "ps-news-title" }),
          paragraph(
            "p-news-deck",
            "The park is approved, the market moves, and the bridge opens in the spring.",
            { styleId: "ps-news-deck" },
          ),
        ],
      },
      "s-news-body": {
        id: "s-news-body",
        paragraphs: [
          paragraph(
            "p-news-b1",
            "The council voted six to one on Tuesday to approve the riverside park plan, ending a two-year campaign that began with a petition outside the library. The scheme keeps the old boathouse, adds a footbridge to the east bank and sets aside a third of the site as open lawn.",
            { styleId: "ps-news-body" },
          ),
          paragraph(
            "p-news-b2",
            "Work is scheduled to begin in spring, weather permitting, and the first phase — paths, lighting and the bridge — should be finished before the end of the year. The boathouse will reopen as a café and boat-hire point once the restoration is complete.",
            { styleId: "ps-news-body" },
          ),
          paragraph(
            "p-news-b3",
            "Residents can still comment on the planting plan until the end of the month. Comments may be left at the town hall, sent by post, or submitted through the consultation page. Every response is published alongside the final design.",
            { styleId: "ps-news-body" },
          ),
          paragraph(
            "p-news-b4",
            "The parks department has also confirmed that the summer events programme will move to the new lawn, giving the market room to spread out and freeing the High Street on Saturday mornings.",
            { styleId: "ps-news-body" },
          ),
          paragraph(
            "p-news-b5",
            "Traders welcomed the move, though several asked for clearer signs from the station. The council says a wayfinding review will report back before the first market of the season, and that stall fees will stay unchanged for a year.",
            { styleId: "ps-news-body" },
          ),
          paragraph(
            "p-news-b6",
            "Funding for the bridge comes from a regional transport grant matched by the town's reserves. The grant requires the crossing to be open to pedestrians and cyclists all year, which ruled out the seasonal footbridge considered in the first draft.",
            { styleId: "ps-news-body" },
          ),
        ],
      },
      "s-news-classifieds": {
        id: "s-news-classifieds",
        paragraphs: [
          paragraph("p-news-classifieds-head", "Notices and classifieds", {
            styleId: "ps-news-heading",
          }),
          paragraph(
            "p-news-classifieds-1",
            "Volunteers wanted for the riverside litter pick on the first Saturday of each month. Gloves and bags provided; meet at the boathouse at nine.",
            { styleId: "ps-news-body", listType: "bullet" },
          ),
          paragraph(
            "p-news-classifieds-2",
            "The allotment association has three half-plots available. Write to the secretary before the end of the month.",
            { styleId: "ps-news-body", listType: "bullet" },
          ),
          paragraph(
            "p-news-classifieds-3",
            "Free piano to a good home. Tuned last year, collection only from Mill Lane.",
            { styleId: "ps-news-body", listType: "bullet" },
          ),
          paragraph(
            "p-news-classifieds-4",
            "Library story hour moves to Thursdays at ten while the children's room is decorated.",
            { styleId: "ps-news-body", listType: "bullet" },
          ),
        ],
      },
      "s-news-closing": {
        id: "s-news-closing",
        paragraphs: [
          paragraph("p-news-closing-head", "From the editor", { styleId: "ps-news-heading" }),
          paragraph(
            "p-news-closing-body",
            "This is the last issue of the year. The next Gazette lands on the second Friday of January, with the council's budget proposals and a first look at the bridge lighting.",
            { styleId: "ps-news-body" },
          ),
          paragraph(
            "p-news-closing-body2",
            "Letters are always welcome. Send them to the address on the back page, or leave them in the box by the library door.",
            { styleId: "ps-news-body" },
          ),
          paragraph("p-news-closing-contact", "editor@riversidegazette.example", {
            styleId: "ps-news-meta",
          }),
        ],
      },
    },
    masterPages: {
      "mp-newsletter": {
        id: "mp-newsletter",
        name: "Newsletter",
        objects: masterObjects,
      },
    },
    pages: [
      newsPage("pg-news-1", [
        textFrame("tf-news-head", 54, 54, 504, 88, "s-news-head"),
        textFrame("tf-news-body-1", COLUMN_LEFT, 160, COLUMN_WIDTH, 400, "s-news-body", {
          nextFrameId: "tf-news-body-2",
        }),
        textFrame("tf-news-body-2", COLUMN_RIGHT, 160, COLUMN_WIDTH, 400, "s-news-body", {
          prevFrameId: "tf-news-body-1",
          nextFrameId: "tf-news-body-3",
        }),
      ]),
      newsPage("pg-news-2", [
        textFrame("tf-news-body-3", COLUMN_LEFT, 54, COLUMN_WIDTH, 560, "s-news-body", {
          prevFrameId: "tf-news-body-2",
          nextFrameId: "tf-news-body-4",
        }),
        textFrame("tf-news-body-4", COLUMN_RIGHT, 54, COLUMN_WIDTH, 560, "s-news-body", {
          prevFrameId: "tf-news-body-3",
        }),
      ]),
      newsPage("pg-news-3", [
        textFrame("tf-news-classifieds", 54, 54, 504, 400, "s-news-classifieds"),
      ]),
      newsPage("pg-news-4", [
        textFrame("tf-news-closing", 54, 54, 504, 360, "s-news-closing"),
        rect("sh-news-back-band", 54, 440, 504, 4, "#20313f"),
      ]),
    ],
    assets: {},
  };
}
