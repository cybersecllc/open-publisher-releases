/**
 * Golden fixture documents for M1 and beyond.
 *
 * These are the documents the layout (M2), PDF (M3) and editor (M4) gates render, so they are
 * deliberately structural: real page setups, real linked chains, real mail-merge data. Keep them
 * valid — `fixtures.test.ts` validates, checks invariants and round-trips every one of them, and
 * writes the `.opub` artifacts when `UPDATE_GOLDEN=1`.
 */
import type { DocumentInput } from "@opub/core";

const margins = { top: 54, bottom: 54, inside: 54, outside: 54 };

function paragraph(id: string, text: string, extra: Record<string, unknown> = {}) {
  return { id, runs: [{ text }], ...extra };
}

/** 4-page newsletter: facing pages, master page numbers, one story flowing across two pages. */
export const newsletter: DocumentInput = {
  schemaVersion: 1,
  id: "fx-newsletter",
  title: "Community Newsletter",
  displayUnit: "in",
  pageSetup: {
    widthPt: 612,
    heightPt: 792,
    facingPages: true,
    margins,
    bleedPt: 0,
    columns: { count: 2, gutterPt: 18 },
  },
  styles: {
    paragraph: {
      body: {
        id: "body",
        name: "Body",
        align: "justify",
        lineHeight: 1.3,
        spaceAfterPt: 6,
        firstLineIndentPt: 12,
      },
    },
    character: {},
  },
  stories: {
    "s-lead": {
      id: "s-lead",
      paragraphs: [
        paragraph("p-1", "Council approves the new riverside park after a two-year campaign.", {
          styleId: "body",
        }),
        paragraph(
          "p-2",
          "Work begins in spring. The plan keeps the old boathouse and adds a footbridge to the east bank.",
          { styleId: "body" },
        ),
        paragraph(
          "p-3",
          "Residents can comment until the end of the month at the town hall or by post.",
          { styleId: "body" },
        ),
      ],
    },
    "s-masthead": {
      id: "s-masthead",
      paragraphs: [
        paragraph("p-mast", "The Riverside Gazette — {{pageNumber}}", { align: "center" }),
      ],
    },
  },
  masterPages: {
    "mp-default": {
      id: "mp-default",
      name: "Default",
      objects: [
        {
          id: "m-foot",
          type: "text",
          x: 54,
          y: 720,
          width: 504,
          height: 18,
          storyId: "s-masthead",
        },
      ],
    },
  },
  pages: [
    {
      id: "pg-1",
      masterPageId: "mp-default",
      guides: [],
      objects: [
        {
          id: "tf-1",
          type: "text",
          x: 54,
          y: 54,
          width: 240,
          height: 300,
          storyId: "s-lead",
          nextFrameId: "tf-2",
        },
        {
          id: "img-1",
          type: "image",
          x: 312,
          y: 54,
          width: 246,
          height: 180,
          assetId: "a-photo",
          wrap: { mode: "bounding-box", marginPt: 6 },
        },
      ],
    },
    {
      id: "pg-2",
      masterPageId: "mp-default",
      guides: [],
      objects: [
        {
          id: "tf-2",
          type: "text",
          x: 54,
          y: 54,
          width: 504,
          height: 300,
          storyId: "s-lead",
          prevFrameId: "tf-1",
        },
      ],
    },
    { id: "pg-3", masterPageId: "mp-default", guides: [], objects: [] },
    { id: "pg-4", masterPageId: "mp-default", guides: [], objects: [] },
  ],
  assets: {
    "a-photo": {
      id: "a-photo",
      filename: "river.png",
      mimeType: "image/png",
      widthPx: 800,
      heightPx: 600,
      sha256: "1".repeat(64),
    },
  },
};

/** Tri-fold brochure: two pages, three columns, fold guides at the panel boundaries. */
export const brochure: DocumentInput = {
  schemaVersion: 1,
  id: "fx-brochure",
  title: "Tri-Fold Brochure",
  displayUnit: "in",
  pageSetup: {
    widthPt: 792,
    heightPt: 612,
    facingPages: false,
    margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    bleedPt: 9,
    columns: { count: 3, gutterPt: 12 },
  },
  styles: { paragraph: {}, character: {} },
  stories: {
    "s-panel": {
      id: "s-panel",
      paragraphs: [
        paragraph("b-1", "Three panels, one idea: what we build, why it lasts, how to start.", {
          align: "left",
        }),
      ],
    },
  },
  masterPages: {},
  pages: [
    {
      id: "pg-outside",
      guides: [
        { id: "g-1", axis: "x", positionPt: 264 },
        { id: "g-2", axis: "x", positionPt: 528 },
      ],
      objects: [
        { id: "panel-3", type: "text", x: 528, y: 36, width: 228, height: 540, storyId: "s-panel" },
      ],
    },
    {
      id: "pg-inside",
      guides: [
        { id: "g-3", axis: "x", positionPt: 264 },
        { id: "g-4", axis: "x", positionPt: 528 },
      ],
      objects: [
        { id: "panel-1", type: "text", x: 36, y: 36, width: 228, height: 540, storyId: "s-panel" },
      ],
    },
  ],
  assets: {},
};

/** Postcard with a mail-merge data set bound to a {{Field}} token. */
export const mailMerge: DocumentInput = {
  schemaVersion: 1,
  id: "fx-mail-merge",
  title: "Postcard Merge",
  displayUnit: "in",
  pageSetup: {
    widthPt: 432,
    heightPt: 288,
    facingPages: false,
    margins: { top: 24, bottom: 24, inside: 24, outside: 24 },
    bleedPt: 9,
    columns: { count: 1, gutterPt: 12 },
  },
  styles: { paragraph: {}, character: {} },
  stories: {
    "s-address": {
      id: "s-address",
      paragraphs: [
        paragraph("mm-1", "{{FirstName}} {{LastName}}"),
        paragraph("mm-2", "{{Address}}"),
        paragraph("mm-3", "{{City}}, {{State}} {{Zip}}"),
      ],
    },
  },
  masterPages: {},
  pages: [
    {
      id: "pg-front",
      objects: [
        { id: "addr", type: "text", x: 216, y: 120, width: 192, height: 120, storyId: "s-address" },
      ],
    },
  ],
  assets: {},
  mailMerge: {
    headers: ["FirstName", "LastName", "Address", "City", "State", "Zip"],
    rows: [
      {
        FirstName: "Ada",
        LastName: "Lovelace",
        Address: "12 Analytical Way",
        City: "London",
        State: "LDN",
        Zip: "N1",
      },
      {
        FirstName: "Grace",
        LastName: "Hopper",
        Address: "1 Compiler Court",
        City: "Arlington",
        State: "VA",
        Zip: "22201",
      },
      {
        FirstName: "Katherine",
        LastName: "Johnson",
        Address: "5 Orbit Road",
        City: "Hampton",
        State: "VA",
        Zip: "23666",
      },
    ],
    activePreviewRowIndex: 1,
  },
};

/** One small frame with far more text than fits — the overflow case for M2. */
export const overflow: DocumentInput = {
  schemaVersion: 1,
  id: "fx-overflow",
  title: "Overflow",
  displayUnit: "pt",
  pageSetup: {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins,
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  },
  styles: { paragraph: {}, character: {} },
  stories: {
    "s-long": {
      id: "s-long",
      paragraphs: Array.from({ length: 24 }, (_, index) =>
        paragraph(
          `p-${index}`,
          `Paragraph ${index + 1}. ` +
            "Text keeps arriving and the frame is far too small to hold it, which is exactly the case the layout engine has to report as overflow rather than silently dropping.",
        ),
      ),
    },
  },
  masterPages: {},
  pages: [
    {
      id: "pg-1",
      objects: [
        { id: "tiny", type: "text", x: 54, y: 54, width: 200, height: 60, storyId: "s-long" },
      ],
    },
  ],
  assets: {},
};

export const FIXTURES = { newsletter, brochure, mailMerge, overflow } as const;

export type FixtureName = keyof typeof FIXTURES;
