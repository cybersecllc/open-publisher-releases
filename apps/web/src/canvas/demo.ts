/**
 * A tiny in-memory document for the app shell's page canvas.
 *
 * The editor's document/state lives in `apps/web/src/state` (another slice); until it lands, the
 * shell renders this one-page fixture so the canvas proves the #24 pipeline end to end: document →
 * `layoutDocument` → `PageCanvas`. It exercises body text, a master-page footer with a dynamic
 * page token, and shapes, all from the real engine.
 */
import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;
const MARGIN_PT = 54;

/** The demo document, fully parsed (defaults applied). */
export function createDemoDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "demo-doc",
    title: "Untitled",
    displayUnit: "pt",
    pageSetup: {
      widthPt: PAGE_WIDTH_PT,
      heightPt: PAGE_HEIGHT_PT,
      facingPages: false,
      margins: { top: MARGIN_PT, bottom: MARGIN_PT, inside: MARGIN_PT, outside: MARGIN_PT },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      title: {
        id: "title",
        paragraphs: [
          {
            id: "title-p1",
            runs: [{ text: "Open Publisher", fontSizePt: 30, fontWeight: 700 }],
          },
        ],
      },
      body: {
        id: "body",
        paragraphs: [
          {
            id: "body-p1",
            lineHeight: 1.35,
            runs: [
              {
                text: "The canvas draws the layout engine's output. Every glyph below sits at the x and baseline the engine computed; the browser never measures or wraps this text.",
                fontSizePt: 12,
              },
            ],
          },
          {
            id: "body-p2",
            spaceBeforePt: 12,
            lineHeight: 1.35,
            runs: [
              { text: "Edit the document, re-run layout, and the page repaints.", fontSizePt: 12 },
            ],
          },
        ],
      },
      footer: {
        id: "footer",
        paragraphs: [
          {
            id: "footer-p1",
            runs: [{ text: "Page {{pageNumber}} of {{pageCount}}", fontSizePt: 9 }],
          },
        ],
      },
    },
    masterPages: {
      master: {
        id: "master",
        name: "Default",
        objects: [
          {
            id: "master-rule",
            type: "shape",
            shapeKind: "rect",
            x: MARGIN_PT,
            y: PAGE_HEIGHT_PT - MARGIN_PT + 12,
            width: PAGE_WIDTH_PT - 2 * MARGIN_PT,
            // 1 pt minimum per core invariants (#48); 0.75 failed assertValidDocument on save.
            height: 1,
            fillColor: "#94a3b8",
            strokeColor: null,
            strokeWidthPt: 0,
            opacity: 1,
          },
          {
            id: "master-footer",
            type: "text",
            x: MARGIN_PT,
            y: PAGE_HEIGHT_PT - MARGIN_PT + 18,
            width: PAGE_WIDTH_PT - 2 * MARGIN_PT,
            height: 18,
            storyId: "footer",
          },
        ],
      },
    },
    pages: [
      {
        id: "page-1",
        masterPageId: "master",
        guides: [{ id: "guide-center", axis: "x", positionPt: PAGE_WIDTH_PT / 2 }],
        objects: [
          {
            id: "accent",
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
            width: PAGE_WIDTH_PT - 2 * MARGIN_PT,
            height: 48,
            storyId: "title",
          },
          {
            id: "body-frame",
            type: "text",
            x: MARGIN_PT,
            y: MARGIN_PT + 110,
            width: PAGE_WIDTH_PT - 2 * MARGIN_PT,
            height: 380,
            storyId: "body",
            paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
          },
        ],
      },
    ],
  });
}

/** The demo document plus its layout, ready for {@link PageCanvas}. */
export interface DemoCanvasModel {
  readonly document: Document;
  readonly layout: LayoutResult;
  /** The registry the layout ran with; `PageCanvas` recovers run sizes from it. */
  readonly registry: FontRegistry;
}

/** Lays the demo document out with the caller's registry. */
export function buildDemoCanvas(registry: FontRegistry): DemoCanvasModel {
  const document = createDemoDocument();
  return { document, layout: layoutDocument(document, registry), registry };
}
