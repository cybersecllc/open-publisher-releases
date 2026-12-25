/**
 * Starter-document copy contract (#185).
 *
 * The editor opens on a starter document that proves the pipeline end to end, and the first screen
 * a new user sees is that document's text. It used to open with implementation notes ("Every glyph
 * on this page sits at the x and baseline the layout engine computed…"), which is developer copy,
 * not onboarding copy. The text is deliberately ordinary document data, so this test holds both
 * halves of the fix in place:
 *
 *   - the body story reads as user-facing prose and contains none of the engine vocabulary the old
 *     copy leaked;
 *   - the rewrite left the ids, fonts and geometry alone — the layout goldens and the E2E fixtures
 *     (`body-frame`, `story_body`, `title-frame`) address the starter document by those names.
 */
import { describe, expect, it } from "vitest";

import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";

/** Words from the layout implementation that must never reach the opening screen. */
const ENGINE_VOCABULARY = [
  /\bglyphs?\b/i,
  /\bbaselines?\b/i,
  /\blayout engine\b/i,
  /LayoutResult/,
  /\bshaped?\b/i,
  /\brepaints?\b/i,
];

describe("starter document copy (#185)", () => {
  it("opens with user-facing onboarding text, not implementation notes", () => {
    const document = createStarterDocument();
    const body = document.stories.story_body;
    expect(body).toBeDefined();

    const text = body!.paragraphs
      .flatMap((paragraph) => paragraph.runs.map((run) => run.text))
      .join(" ");

    expect(text).toContain("Start typing to make this page your own");
    for (const term of ENGINE_VOCABULARY) {
      expect(text, `starter copy leaked engine vocabulary: ${term}`).not.toMatch(term);
    }
  });

  it("keeps the ids, fonts and geometry the layout goldens assert", () => {
    const document = createStarterDocument();

    expect(Object.keys(document.stories)).toEqual(
      expect.arrayContaining(["story_title", "story_body", "story_footer"]),
    );
    expect(document.pages[0]!.objects.map((object) => object.id)).toEqual([
      "accent-rule",
      "title-frame",
      "body-frame",
    ]);

    const titleFrame = document.pages[0]!.objects.find((object) => object.id === "title-frame");
    const bodyFrame = document.pages[0]!.objects.find((object) => object.id === "body-frame");
    expect(titleFrame).toMatchObject({ x: 54, y: 74, width: 504, height: 48 });
    expect(bodyFrame).toMatchObject({ x: 54, y: 164, width: 504, height: 380 });

    const bodyRuns = document.stories.story_body!.paragraphs.flatMap((paragraph) => paragraph.runs);
    expect(bodyRuns.map((run) => run.fontSizePt)).toEqual([12, 12]);
    expect(document.stories.story_title!.paragraphs[0]!.runs[0]!.fontSizePt).toBe(30);
  });
});
