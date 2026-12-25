/**
 * Issue #192 (b): one named-style edit reaches every linked run on every page, reflows the linked
 * chain through the real layout engine, and undoes to the exact document.
 *
 * `stylePanel.ts` builds the command; `styles.ts resolveRunStyle` is the only place a run's style is
 * resolved; `layoutDocument` is the only place it is measured. This test walks that whole path on
 * the bundled 4-page newsletter (11 named styles, one story chained across four frames on two
 * pages) rather than on a fixture that would let the panel and the engine drift together:
 *
 *   1. lay the newsletter out and record the line count of every frame in the body chain;
 *   2. dispatch the single-field `UpdateNamedStyle` the drawer would send for a size change;
 *   3. assert every run on every page resolves the new size and the chain re-wraps (line counts move
 *      from the head frames to the tail frames, so the reflow is user-visible, not internal);
 *   4. undo once and assert the document JSON and every frame's lines are byte-for-byte the original.
 *
 * The colour half does the same for `color`, which changes no measurement: it proves the edit
 * reaches every run without any layout movement, so a "passes because everything got bigger" result
 * cannot hide a run the edit missed.
 */
import { DocumentStore, parseDocument, resolveRunStyle, type Document } from "@opub/core";
import { layoutDocument, type FrameLayout } from "@opub/layout";
import { buildNewsletter } from "@opub/templates";
import { describe, expect, it } from "vitest";

import { styleFieldCommand } from "../../apps/web/src/styles/stylePanel.js";
import { loadTestRegistry } from "../../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();

/**
 * The newsletter pairs every paragraph style with a character style (`ps-x` ↔ `cs-x`) and puts the
 * character style on each paragraph's run. `resolveRunStyle` ranks the run's own character style
 * above the paragraph style, so the character style is the one every body run actually resolves —
 * editing the paragraph style's character fields would be shadowed and could not move the layout.
 * That is why the edit below targets "Body" in the character list; it is the same
 * `styleFieldCommand`/`UpdateNamedStyle` path the drawer dispatches.
 */
const BODY_STYLE_ID = "cs-news-body";
const BODY_STYLE_KIND = "character";
const BODY_STORY_ID = "s-news-body";
/** The chain in `newsletter.ts`: two frames on page 1, two on page 2. */
const BODY_FRAME_IDS = ["tf-news-body-1", "tf-news-body-2", "tf-news-body-3", "tf-news-body-4"];

/** A fresh, independent engine — never the app's single store. */
function newsletter(): { store: DocumentStore; document: Document } {
  const document = parseDocument(buildNewsletter());
  return { store: new DocumentStore({ initialDocument: document }), document };
}

/** Line count per body frame, in chain order — the layout half of "the frames reflowed". */
function bodyLines(document: Document): Record<string, number> {
  const layout = layoutDocument(document, registry);
  const counts: Record<string, number> = {};
  for (const frame of layout.frames as readonly FrameLayout[]) {
    if (BODY_FRAME_IDS.includes(frame.frameId)) counts[frame.frameId] = frame.lines.length;
  }
  return counts;
}

/** Every (page, frame) that paints the body story, so "all pages" is asserted, not assumed. */
function bodyFrames(document: Document): { pageIndex: number; frameId: string; storyId: string }[] {
  const found: { pageIndex: number; frameId: string; storyId: string }[] = [];
  document.pages.forEach((page, pageIndex) => {
    for (const object of page.objects) {
      if (object.type === "text" && object.storyId === BODY_STORY_ID) {
        found.push({ pageIndex, frameId: object.id, storyId: object.storyId });
      }
    }
  });
  return found;
}

describe("#192 (b) one named-style edit updates every linked run across all pages", () => {
  it("carries the newsletter's 11 named styles and chains the body story over two pages", () => {
    const { document } = newsletter();
    const named =
      Object.keys(document.styles.paragraph).length + Object.keys(document.styles.character).length;
    expect(named).toBe(11);
    expect(document.styles.character[BODY_STYLE_ID]?.name).toBe("Body");
    // Four body frames on pages 1 and 2, all sharing one story.
    expect(bodyFrames(document).map((frame) => frame.frameId)).toEqual(BODY_FRAME_IDS);
    expect([...new Set(bodyFrames(document).map((frame) => frame.pageIndex))]).toEqual([0, 1]);
  });

  it("changes Body's font size once, re-wraps every frame, and undo restores the exact document", () => {
    const { store, document } = newsletter();
    const linesBefore = bodyLines(document);
    // Body's character style sets 10.5 pt; 16 pt is a real edit the drawer would send, and it must
    // be the *only* command in the history.
    const command = styleFieldCommand(document, BODY_STYLE_KIND, BODY_STYLE_ID, "fontSizePt", 16);
    expect(command).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "character",
      styleId: BODY_STYLE_ID,
      style: { fontSizePt: 16 },
    });
    store.execute(command!);

    const edited = store.getDocument();
    expect(edited.styles.character[BODY_STYLE_ID]?.fontSizePt).toBe(16);
    // Every run of every body frame, on every page, resolves through the one cascade.
    const pagesTouched = new Set<number>();
    for (const frame of bodyFrames(edited)) {
      const story = edited.stories[frame.storyId]!;
      for (const paragraph of story.paragraphs) {
        for (const run of paragraph.runs) {
          expect(resolveRunStyle(edited, paragraph, run).fontSizePt).toBe(16);
        }
      }
      pagesTouched.add(frame.pageIndex);
    }
    expect([...pagesTouched].sort()).toEqual([0, 1]);

    // Reflow: bigger type on the same frames moves text down the chain. The head frame can hold
    // fewer lines and the tail frame picks them up, so the counts are not all equal to before.
    const linesAfter = bodyLines(edited);
    expect(linesAfter).not.toEqual(linesBefore);
    expect(linesAfter["tf-news-body-1"]).toBeLessThan(linesBefore["tf-news-body-1"]!);
    expect(BODY_FRAME_IDS.reduce((total, id) => total + (linesAfter[id] ?? 0), 0)).toBeGreaterThan(
      BODY_FRAME_IDS.reduce((total, id) => total + (linesBefore[id] ?? 0), 0),
    );
  });

  it("undoes that one edit to the identical document and the identical layout", () => {
    const { store, document } = newsletter();
    const before = JSON.stringify(store.getDocument());
    const linesBefore = bodyLines(document);

    store.execute(styleFieldCommand(document, BODY_STYLE_KIND, BODY_STYLE_ID, "fontSizePt", 16)!);
    expect(JSON.stringify(store.getDocument())).not.toBe(before);
    store.undo();

    expect(JSON.stringify(store.getDocument())).toBe(before);
    expect(bodyLines(store.getDocument())).toEqual(linesBefore);
    // The style's original 10.5 pt is back, not left at the edited 16: the undo is the inverse
    // patch, so redo would re-apply exactly the one field.
    expect(store.getDocument().styles.character[BODY_STYLE_ID]?.fontSizePt).toBe(10.5);
  });

  it("recolours every body run with one command and leaves the layout untouched", () => {
    const { store, document } = newsletter();
    const before = JSON.stringify(store.getDocument());
    const linesBefore = bodyLines(document);

    store.execute(styleFieldCommand(document, BODY_STYLE_KIND, BODY_STYLE_ID, "color", "#8a1c1c")!);
    const edited = store.getDocument();
    for (const frame of bodyFrames(edited)) {
      const story = edited.stories[frame.storyId]!;
      for (const paragraph of story.paragraphs) {
        for (const run of paragraph.runs) {
          expect(resolveRunStyle(edited, paragraph, run).color).toBe("#8a1c1c");
        }
      }
    }
    // Colour changes no measurement: the same lines, in the same frames, before and after.
    expect(bodyLines(edited)).toEqual(linesBefore);

    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(before);
  });
});
