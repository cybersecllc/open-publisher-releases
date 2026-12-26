/**
 * Tracking and text case reach the web canvas as *paint*, not as a second measurement (#481).
 *
 * The contract:
 *
 *   - A `<text>` run element carries `letter-spacing` equal to the run's `letterSpacingPt` — the
 *     same value the breaker measured with, so the painted run occupies the width the layout
 *     reserved. The canvas does not re-measure; it reads the number off the run.
 *   - A run whose `textTransform` the engine already applied is painted as-is. Applying CSS
 *     `text-transform` on top would uppercase (or capitalize) twice, and would also disagree with
 *     the glyphs whose advances the layout measured.
 *   - A run with no tracking emits no `letter-spacing` at all, so untracked pages paint exactly as
 *     before the feature.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, beforeAll } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { PageCanvas } from "../apps/web/src/canvas/PageCanvas.js";
import { layoutToSvgModel, type SvgTextModel } from "../apps/web/src/canvas/model.js";

import { loadTestRegistry } from "../packages/layout/test/helpers.js";

/** One frame, one paragraph, two runs: one tracked, one case-transformed. */
function trackedDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "web-tracking",
    title: "Web tracking",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            runs: [
              { text: "Tracked", fontSizePt: 12, letterSpacingPt: 1.5 },
              { text: "shout", fontSizePt: 12, textTransform: "uppercase" },
              { text: "calm", fontSizePt: 12 },
            ],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [{ id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 300, storyId: "s" }],
      },
    ],
  });
}

function textModel(layout: LayoutResult, doc: Document): SvgTextModel {
  const model = layoutToSvgModel(doc, layout);
  const object = model.pages[0]?.objects.find((candidate) => candidate.kind === "text");
  if (object === undefined || object.kind !== "text") throw new Error("no text object modelled");
  return object;
}

describe("letter spacing on the web canvas (#481)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = trackedDoc();
    layout = layoutDocument(doc, registry);
  });

  it("keeps the run's tracking and shaped text on the SVG model", () => {
    const model = textModel(layout, doc);
    const runs = model.lines.flatMap((line) => line.runs);
    expect(runs.map((run) => run.text)).toEqual(["Tracked", "SHOUT", "calm"]);
    expect(runs.map((run) => run.letterSpacingPt)).toEqual([1.5, 0, 0]);
  });

  it("paints letter-spacing on the run text node and never transforms the shape twice", () => {
    const markup = renderToStaticMarkup(
      createElement(PageCanvas, { document: doc, layout, registry }),
    );

    expect(markup).toContain('letter-spacing="1.5"');
    // The layout already shaped this run's glyphs; a CSS transform would apply it a second time.
    expect(markup).toContain(">SHOUT<");
    expect(markup).not.toContain("text-transform");
    // The untracked runs carry no attribute at all.
    expect(markup).not.toContain('letter-spacing="0"');
  });
});
