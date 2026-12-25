/**
 * Paragraph formatting section (issue #191): one typed `UpdateText` per edit, one undo step.
 *
 * The panel's contract lives in the pure `paragraphFormatCommand` — which paragraphs are targeted,
 * what the next story looks like, and `null` for a no-op — so these tests assert the command
 * payload, the story after it, and the undo identity through the web document store. Markup is
 * asserted separately, never used as a proxy for the edit.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ParagraphSchema, type Paragraph, type TextFrameObject } from "@opub/core";

import {
  LINE_HEIGHT_MAX,
  LINE_HEIGHT_MIN,
  PARAGRAPH_DROP_CAP_LINES,
  ParagraphFormatSection,
  normalizeLineHeight,
  normalizeSpacing,
  paragraphDropCapCommand,
  paragraphFormatCommand,
  paragraphFormatDisplay,
} from "../../apps/web/src/components/ParagraphFormatSection.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const BODY_STORY_ID = "story_body";

/** Starter document with the store reset to a clean, undoable-from-here state. */
function selectBodyFrame(): {
  frame: TextFrameObject;
  document: ReturnType<typeof useDocumentStore.getState>["document"];
  paragraphs: readonly Paragraph[];
  before: string;
} {
  useDocumentStore.getState().setDocument(createStarterDocument());
  const document = useDocumentStore.getState().document;
  const frame = document.pages[0]!.objects.find(
    (object) => object.type === "text" && object.id === "body-frame",
  );
  if (frame === undefined || frame.type !== "text")
    throw new Error("body-frame is not a text frame");
  const story = document.stories[frame.storyId];
  if (story === undefined) throw new Error("body-frame has no story");
  return {
    frame,
    document,
    paragraphs: story.paragraphs,
    before: JSON.stringify(document),
  };
}

describe("ParagraphFormatSection (#191)", () => {
  it("renders the Inspector controls with the frame's resolved values", () => {
    const { frame, document } = selectBodyFrame();
    const markup = renderToStaticMarkup(
      createElement(ParagraphFormatSection, { frame, document, key: "paragraph" }),
    );

    expect(markup).toContain('data-testid="inspector-paragraph"');
    for (const align of ["left", "center", "right", "justify"]) {
      expect(markup).toContain(`data-testid="paragraph-align-${align}"`);
    }
    expect(markup).toContain('data-testid="paragraph-line-height"');
    expect(markup).toContain('data-testid="paragraph-space-before"');
    expect(markup).toContain('data-testid="paragraph-space-after"');
    expect(markup).toContain('data-testid="paragraph-first-line-indent"');
    expect(markup).toContain('data-testid="paragraph-list-type"');
    // Drop cap (#265) is offered as Off / 2 / 3 (/ 4) lines and starts at the engine default, 0.
    expect(markup).toContain('data-testid="paragraph-drop-cap"');
    for (const option of PARAGRAPH_DROP_CAP_LINES) {
      expect(markup).toContain(`>${option.label}</option>`);
    }
    expect(markup).toContain('<option value="2">2 lines</option>');
    expect(markup).toContain('<option value="3">3 lines</option>');
    // The first body paragraph has no inline alignment, so the engine default is the active button.
    expect(markup).toContain('aria-pressed="true"');
    // The inline line height the starter story carries is what the input shows.
    expect(markup).toContain('value="1.35"');
  });

  it("issues one UpdateText for the whole story and one undo restores the document", () => {
    const { frame, paragraphs, before } = selectBodyFrame();
    const store = () => useDocumentStore.getState();
    expect(store().canUndo).toBe(false);

    const command = paragraphFormatCommand(frame.storyId, paragraphs, { align: "center" });
    expect(command).not.toBeNull();
    expect(command?.type).toBe("UpdateText");
    expect(command?.storyId).toBe(BODY_STORY_ID);
    // Formatting only: identities and runs survive, and the story gains every paragraph.
    expect(command?.paragraphs.map((paragraph) => paragraph.id)).toEqual(
      paragraphs.map((paragraph) => paragraph.id),
    );
    for (const paragraph of command?.paragraphs ?? []) {
      expect(paragraph.align).toBe("center");
      expect(ParagraphSchema.safeParse(paragraph).success).toBe(true);
    }
    expect(command?.paragraphs.map((paragraph) => paragraph.runs)).toEqual(
      paragraphs.map((paragraph) => paragraph.runs),
    );

    store().executeCommand(command!);
    expect(store().document.stories[BODY_STORY_ID]?.paragraphs.map((p) => p.align)).toEqual([
      "center",
      "center",
    ]);

    // Exactly one history entry: one undo is enough, and it lands on the pre-command document.
    expect(store().canUndo).toBe(true);
    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
    expect(store().canUndo).toBe(false);
  });

  it("scopes to the caret paragraph while a text edit session targets one", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const command = paragraphFormatCommand(frame.storyId, paragraphs, { listType: "bullet" }, 1);
    expect(command).not.toBeNull();
    expect(command?.paragraphs[0]!.listType).toBeUndefined();
    expect(command?.paragraphs[1]!.listType).toBe("bullet");
    expect(command?.paragraphs[0]!.runs).toEqual(paragraphs[0]!.runs);

    // A caret index outside the story is a no-op, never a whole-story rewrite from a stale index.
    expect(paragraphFormatCommand(frame.storyId, paragraphs, { listType: "bullet" }, 9)).toBeNull();
  });

  it("returns null when the target already holds the requested value", () => {
    const { frame, paragraphs } = selectBodyFrame();
    expect(paragraphFormatCommand(frame.storyId, paragraphs, { lineHeight: 1.35 })).toBeNull();
    expect(paragraphFormatCommand(frame.storyId, paragraphs, {}, 0)).toBeNull();
  });

  it("clamps and snaps line height to the panel's 1.0–3.0 band", () => {
    expect(normalizeLineHeight(0.5)).toBe(LINE_HEIGHT_MIN);
    expect(normalizeLineHeight(9)).toBe(LINE_HEIGHT_MAX);
    expect(normalizeLineHeight(1.234)).toBe(1.25);
    expect(normalizeLineHeight(1.2)).toBe(1.2);
    expect(normalizeSpacing(-4)).toBe(0);
  });
});

describe("paragraphFormatDisplay (#178 acceptance 2)", () => {
  it("resolves one concrete reading over the paragraphs a frame selection writes", () => {
    const { document, paragraphs } = selectBodyFrame();
    const display = paragraphFormatDisplay(document, paragraphs, null);
    expect(display).not.toBeNull();
    // Both starter paragraphs carry 1.35 inline, so the shared field is concrete, not mixed.
    expect(display?.lineHeight).toBe(1.35);
    // The engine default for anything the story does not set.
    expect(display?.align).toBe("left");
    expect(display?.spaceAfterPt).toBe(0);
    expect(display?.firstLineIndentPt).toBe(0);
    // Paragraph 1 has no space before, paragraph 2 has 12 pt: the field the scope disagrees on.
    expect(display?.spaceBeforePt).toBe("mixed");
    expect(display?.paragraphCount).toBe(2);
  });

  it("scopes to the caret's paragraph while a text edit session targets one", () => {
    const { document, paragraphs } = selectBodyFrame();
    const caret = paragraphFormatDisplay(document, paragraphs, 1);
    expect(caret?.paragraphCount).toBe(1);
    // Only paragraph 2 is in scope, so its 12 pt is a concrete value rather than a mixed one.
    expect(caret?.spaceBeforePt).toBe(12);
    expect(caret?.lineHeight).toBe(1.35);

    // A caret index outside the story is no reading at all — never the first paragraph's.
    expect(paragraphFormatDisplay(document, paragraphs, 9)).toBeNull();
  });

  it("returns null for an empty story", () => {
    const { document } = selectBodyFrame();
    expect(paragraphFormatDisplay(document, [], null)).toBeNull();
    expect(paragraphFormatDisplay(document, [], 0)).toBeNull();
  });

  it("renders a mixed field as an empty, data-mixed input and a Mixed list option", () => {
    const { frame, document } = selectBodyFrame();
    const markup = renderToStaticMarkup(
      createElement(ParagraphFormatSection, { frame, document, key: "paragraph" }),
    );
    // Line height agrees, so the input keeps its value; space before disagrees, so it goes blank.
    expect(markup).toContain('value="1.35"');
    expect(markup).toMatch(/data-testid="paragraph-space-before"[^>]*data-mixed="true"/);
    expect(markup).toMatch(/data-testid="paragraph-space-before"[^>]*placeholder="Mixed"/);
    // Neither paragraph carries a list, so that select keeps its concrete "None".
    expect(markup).not.toMatch(/data-testid="paragraph-list-type"[^>]*data-mixed/);
    // Alignment agrees across both paragraphs, so no button claims to be mixed.
    expect(markup).not.toContain('aria-pressed="mixed"');
  });

  it("reports mixed alignment and list state and writes through the same scope", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const document = useDocumentStore.getState().document;
    const disagreeing = [
      { ...paragraphs[0]!, align: "center" as const, listType: "bullet" as const },
      { ...paragraphs[1]!, align: "right" as const },
    ];
    const display = paragraphFormatDisplay(document, disagreeing, null);
    expect(display?.align).toBe("mixed");
    expect(display?.listType).toBe("mixed");
    expect(display?.paragraphCount).toBe(2);

    const mixedDocument = {
      ...document,
      stories: {
        ...document.stories,
        [frame.storyId]: { ...document.stories[frame.storyId]!, paragraphs: disagreeing },
      },
    };
    const markup = renderToStaticMarkup(
      createElement(ParagraphFormatSection, { frame, document: mixedDocument, key: "paragraph" }),
    );
    expect(markup).toContain('aria-pressed="mixed"');
    expect(markup).toMatch(/data-testid="paragraph-list-type"[^>]*data-mixed="true"/);
    expect(markup).toContain('<option value="" disabled="" selected="">Mixed</option>');
  });
});

describe("ParagraphFormatSection drop cap (#265)", () => {
  it("issues one SetParagraphDropCapLines for the shown paragraph, and one undo restores it", () => {
    const { frame, paragraphs, before } = selectBodyFrame();
    const store = () => useDocumentStore.getState();

    // A frame selection edits the paragraph the panel shows (the first one), never the whole story.
    const command = paragraphDropCapCommand(frame.storyId, paragraphs, null, 3);
    expect(command).toEqual({
      type: "SetParagraphDropCapLines",
      storyId: BODY_STORY_ID,
      paragraphId: paragraphs[0]!.id,
      lines: 3,
    });

    store().executeCommand(command!);
    const after = store().document.stories[BODY_STORY_ID]!.paragraphs;
    expect(after[0]!.dropCapLines).toBe(3);
    expect(after[1]!.dropCapLines).toBeUndefined();

    // The schema accepts what the control wrote, and undo is the exact identity.
    expect(ParagraphSchema.safeParse(after[0]).success).toBe(true);
    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
  });

  it("scopes to the caret paragraph", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const command = paragraphDropCapCommand(frame.storyId, paragraphs, 1, 2);
    expect(command?.paragraphId).toBe(paragraphs[1]!.id);
    expect(command?.lines).toBe(2);

    // Out-of-range caret and an empty story are no-ops rather than stale-index commands.
    expect(paragraphDropCapCommand(frame.storyId, paragraphs, 9, 2)).toBeNull();
    expect(paragraphDropCapCommand(frame.storyId, [], null, 2)).toBeNull();
  });

  it("is a no-op when the paragraph already holds the requested state", () => {
    const { frame, paragraphs } = selectBodyFrame();
    // `0` and an unset field mean the same thing, so picking Off on an uncapped paragraph is a
    // no-op — otherwise every visit would push an undo step that changes nothing.
    expect(paragraphs[0]!.dropCapLines).toBeUndefined();
    expect(paragraphDropCapCommand(frame.storyId, paragraphs, null, 0)).toBeNull();
    expect(
      paragraphDropCapCommand(
        frame.storyId,
        [paragraphs[0]!, { ...paragraphs[1]!, dropCapLines: 2 }],
        1,
        2,
      ),
    ).toBeNull();
  });
});
