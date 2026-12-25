import { DocumentSchema, type Document } from "@opub/core";

import { createBlankDocument } from "./newDocument.js";

/**
 * The document the editor opens with: a blank US-Letter sheet that already carries a little real
 * content, so the canvas proves the #24 pipeline end to end on first paint (document → layout →
 * SVG page). A completely empty document renders as white pages and hides every regression in the
 * wiring — text that never reaches the engine, a page index that never resolves, a font that never
 * loads — until someone types.
 *
 * Content is deliberately ordinary document data: a title story, a body story, a master page with a
 * rule and a `{{pageNumber}} of {{pageCount}}` footer, and three objects on page 1. Nothing here is
 * a canvas concern; `createBlankDocument` stays blank for tests and for "New Document".
 */

/** 0.75 in — matches the default margin in `newDocument.ts`. */
const MARGIN_PT = 54;

const TITLE_STORY_ID = "story_title";
const BODY_STORY_ID = "story_body";
const FOOTER_STORY_ID = "story_footer";
const WATERMARK_STORY_ID = "story_watermark";
const MASTER_PAGE_ID = "master_default";
const WATERMARK_MASTER_ID = "master_watermark";

export interface StarterDocumentOptions {
  /** Page count; `?pages=16` in the URL drives the multi-page E2E fixture. */
  pageCount?: number;
  title?: string;
  /**
   * Adds an unassigned watermark master; `?watermark=1` drives the watermark-badge E2E fixture.
   * The flag is schema-shaped (a real `watermark: true` master), so the panel and Layers badges
   * are exercised against the same value a loaded `.opub` would carry.
   */
  watermark?: boolean;
  /**
   * Adds an image frame that points at `img_missing`, which no asset declares or backs;
   * `?missingImage=1` drives the preflight E2E fixture (#169). The editor can reach this state at
   * runtime (an undone or rejected image replace leaves a frame whose bytes are gone), but a saved
   * `.opub` cannot carry it — the loader rejects the missing reference — so the fixture starts the
   * editor on the state the panel is for.
   */
  missingImage?: boolean;
}

/**
 * A parsed US-Letter document with starter content on page 1 and a footer master page applied to
 * every page. Built through `DocumentSchema.parse`, so every default comes from the schema.
 */
export function createStarterDocument(options: StarterDocumentOptions = {}): Document {
  const base = createBlankDocument({ pageCount: options.pageCount, title: options.title });
  const { widthPt, heightPt } = base.pageSetup;
  const contentWidthPt = widthPt - 2 * MARGIN_PT;

  return DocumentSchema.parse({
    ...base,
    stories: {
      [TITLE_STORY_ID]: {
        id: TITLE_STORY_ID,
        paragraphs: [
          {
            id: "title-p1",
            runs: [{ text: options.title ?? "Untitled", fontSizePt: 30, fontWeight: 700 }],
          },
        ],
      },
      [BODY_STORY_ID]: {
        id: BODY_STORY_ID,
        paragraphs: [
          {
            id: "body-p1",
            lineHeight: 1.35,
            runs: [
              {
                text: "Start typing to make this page your own. Everything you add stays on your machine.",
                fontSizePt: 12,
              },
            ],
          },
          {
            id: "body-p2",
            spaceBeforePt: 12,
            lineHeight: 1.35,
            runs: [
              {
                text: "Add text, images and shapes from the toolbar, arrange them on the page, then save your work as a .opub file.",
                fontSizePt: 12,
              },
            ],
          },
        ],
      },
      [FOOTER_STORY_ID]: {
        id: FOOTER_STORY_ID,
        paragraphs: [
          {
            id: "footer-p1",
            runs: [{ text: "Page {{pageNumber}} of {{pageCount}}", fontSizePt: 9 }],
          },
        ],
      },
      ...(options.watermark === true
        ? {
            [WATERMARK_STORY_ID]: {
              id: WATERMARK_STORY_ID,
              paragraphs: [
                {
                  id: "watermark-p1",
                  align: "center" as const,
                  runs: [{ text: "CONFIDENTIAL", fontSizePt: 48, fontWeight: 700 }],
                },
              ],
            },
          }
        : {}),
    },
    masterPages: {
      [MASTER_PAGE_ID]: {
        id: MASTER_PAGE_ID,
        name: "Default",
        objects: [
          {
            id: "master-rule",
            type: "shape",
            shapeKind: "rect",
            x: MARGIN_PT,
            y: heightPt - MARGIN_PT + 6,
            width: contentWidthPt,
            // Core invariants require every object >= 1 pt in both dimensions (#48 adds the
            // assertValidDocument check on the write path); a 1 pt rule reads the same as 0.75.
            height: 1,
            fillColor: "#94a3b8",
            strokeColor: null,
            strokeWidthPt: 0,
          },
          {
            id: "master-footer",
            type: "text",
            x: MARGIN_PT,
            y: heightPt - MARGIN_PT + 12,
            width: contentWidthPt,
            height: 18,
            storyId: FOOTER_STORY_ID,
          },
        ],
      },
      ...(options.watermark === true
        ? {
            [WATERMARK_MASTER_ID]: {
              id: WATERMARK_MASTER_ID,
              name: "Confidential",
              watermark: true as const,
              objects: [
                {
                  id: "master-watermark-text",
                  type: "text" as const,
                  x: MARGIN_PT,
                  y: heightPt / 2 - 60,
                  width: contentWidthPt,
                  height: 120,
                  storyId: WATERMARK_STORY_ID,
                },
              ],
            },
          }
        : {}),
    },
    pages: base.pages.map((page, index) => ({
      ...page,
      masterPageId: MASTER_PAGE_ID,
      guides:
        index === 0 ? [{ id: "guide-centre", axis: "x" as const, positionPt: widthPt / 2 }] : [],
      objects:
        index === 0
          ? [
              {
                id: "accent-rule",
                type: "shape",
                shapeKind: "rect",
                x: MARGIN_PT,
                y: MARGIN_PT,
                width: 64,
                height: 6,
                fillColor: "#6366f1",
                strokeColor: null,
                strokeWidthPt: 0,
              },
              {
                id: "title-frame",
                type: "text",
                x: MARGIN_PT,
                y: MARGIN_PT + 20,
                width: contentWidthPt,
                height: 48,
                storyId: TITLE_STORY_ID,
              },
              {
                id: "body-frame",
                type: "text",
                x: MARGIN_PT,
                y: MARGIN_PT + 110,
                width: contentWidthPt,
                height: 380,
                storyId: BODY_STORY_ID,
              },
              ...(options.missingImage === true
                ? [
                    {
                      id: "frame_preflight_missing",
                      type: "image" as const,
                      name: "Cover photo",
                      x: 100,
                      y: 100,
                      width: 120,
                      height: 80,
                      assetId: "img_missing",
                    },
                  ]
                : []),
            ]
          : [],
    })),
  });
}
