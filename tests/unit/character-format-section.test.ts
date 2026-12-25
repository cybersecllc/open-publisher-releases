/**
 * Character formatting (issue #190): one typed `UpdateText` per control, one undo step.
 *
 * The panel's contract lives in the pure `runFormatCommand` / `applyRunFormat` helpers — which runs
 * a range targets, how a half-selected run splits, what the next story looks like, and `null` for a
 * no-op — so these tests assert the command payload, the resulting runs and the undo identity
 * through the web document store. Markup is asserted separately, never used as a proxy for an edit.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ParagraphSchema,
  TextRunSchema,
  type Paragraph,
  type TextFrameObject,
  type TextRun,
} from "@opub/core";

import {
  CharacterFormatSection,
  togglePatch,
} from "../../apps/web/src/components/CharacterFormatSection.js";
import {
  applyRunFormat,
  CHARACTER_SIZE_MAX_PT,
  CHARACTER_SIZE_MIN_PT,
  normalizeFontSizePt,
  normalizeRunColour,
  runFormatCommand,
  storyText,
} from "../../apps/web/src/editing/textEdit.js";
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
  return { frame, document, paragraphs: story.paragraphs, before: JSON.stringify(document) };
}

/** Every run of a paragraph list, in order. */
function allRuns(paragraphs: readonly Paragraph[]): TextRun[] {
  return paragraphs.flatMap((paragraph) => paragraph.runs);
}

describe("CharacterFormatSection (#190)", () => {
  it("renders the Inspector controls with the frame's resolved values", () => {
    const { frame, document } = selectBodyFrame();
    const markup = renderToStaticMarkup(
      createElement(CharacterFormatSection, { frame, document, key: "character" }),
    );

    expect(markup).toContain('data-testid="inspector-character"');
    // A press on any control must not end an open inline edit session.
    expect(markup).toContain('data-opub-keep-text-edit="true"');
    expect(markup).toContain('data-testid="character-font-family"');
    expect(markup).toContain('data-testid="character-font-size"');
    expect(markup).toContain('data-testid="character-color"');
    for (const key of ["bold", "italic", "underline", "strike"]) {
      expect(markup).toContain(`data-testid="character-${key}"`);
      expect(markup).toContain('aria-pressed="false"');
    }
    // The starter body runs carry 12 pt; the font select is the bundled families.
    expect(markup).toContain('value="12"');
    expect(markup).toContain(">Inter<");
    expect(markup).toContain(">Merriweather<");
    expect(markup).toContain(">Lora<");
    expect(markup).toContain(">JetBrains Mono<");
    // The resolved default colour, in the one `#rrggbb` format the schema accepts.
    expect(markup).toContain('value="#000000"');
    expect(markup).toContain("Applies to every run in this frame.");
  });

  it("issues one UpdateText for the whole story and one undo restores the document", () => {
    const { frame, paragraphs, before } = selectBodyFrame();
    const store = () => useDocumentStore.getState();
    expect(store().canUndo).toBe(false);

    const command = runFormatCommand(frame.storyId, paragraphs, { fontWeight: 700 });
    expect(command).not.toBeNull();
    expect(command?.type).toBe("UpdateText");
    expect(command?.storyId).toBe(BODY_STORY_ID);
    // Formatting only: paragraph identities and the text survive, every run gains the weight.
    expect(command?.paragraphs.map((paragraph) => paragraph.id)).toEqual(
      paragraphs.map((paragraph) => paragraph.id),
    );
    expect(allRuns(command?.paragraphs ?? []).map((run) => run.text)).toEqual(
      allRuns(paragraphs).map((run) => run.text),
    );
    for (const run of allRuns(command?.paragraphs ?? [])) {
      expect(run.fontWeight).toBe(700);
      expect(TextRunSchema.safeParse(run).success).toBe(true);
    }
    for (const paragraph of command?.paragraphs ?? []) {
      expect(ParagraphSchema.safeParse(paragraph).success).toBe(true);
      expect(paragraph.lineHeight).toBe(1.35); // untouched paragraph formatting
    }

    store().executeCommand(command!);
    expect(allRuns(store().document.stories[BODY_STORY_ID]?.paragraphs ?? [])).toHaveLength(2);
    expect(allRuns(store().document.stories[BODY_STORY_ID]?.paragraphs ?? [])[0]?.fontWeight).toBe(
      700,
    );

    // Exactly one history entry, and undoing lands on the pre-command document byte for byte.
    expect(store().canUndo).toBe(true);
    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
    expect(store().canUndo).toBe(false);

    // A second identical command on the *restored* paragraphs is the same edit, so it is not a no-op.
    expect(
      runFormatCommand(frame.storyId, store().document.stories[frame.storyId]!.paragraphs, {
        fontWeight: 700,
      }),
    ).not.toBeNull();
  });

  it("returns null when the targeted runs already hold the value", () => {
    const { frame, paragraphs } = selectBodyFrame();
    // The starter runs already carry 12 pt inline.
    expect(runFormatCommand(frame.storyId, paragraphs, { fontSizePt: 12 })).toBeNull();
    expect(runFormatCommand(frame.storyId, paragraphs, {})).toBeNull();

    const bold = runFormatCommand(frame.storyId, paragraphs, { fontWeight: 700 })!;
    expect(runFormatCommand(frame.storyId, bold.paragraphs, { fontWeight: 700 }, null)).toBeNull();
  });

  it("splits only the run pieces the character range covers", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const text = storyText(paragraphs);
    const start16 = text.indexOf("typing");
    const end16 = start16 + "typing".length;

    const command = runFormatCommand(
      frame.storyId,
      paragraphs,
      { italic: true },
      {
        start16,
        end16,
      },
    );
    expect(command).not.toBeNull();
    const next = command!.paragraphs;
    // The story text is unchanged; only the selected characters became italic.
    expect(storyText(next)).toBe(text);
    expect(storyText(next).slice(start16, end16)).toBe("typing");
    const italic = allRuns(next).filter((run) => run.italic === true);
    expect(italic).toHaveLength(1);
    expect(italic[0]!.text).toBe("typing");
    // Splitting is lossless: the pieces still concatenate to the paragraph's text.
    expect(next[0]!.runs.map((run) => run.text).join("")).toBe(
      paragraphs[0]!.runs.map((run) => run.text).join(""),
    );
    // The untouched paragraph is a clone, not the same object, and keeps its formatting.
    expect(next[1]!.spaceBeforePt).toBe(12);
    for (const run of allRuns(next)) {
      expect(TextRunSchema.safeParse(run).success).toBe(true);
    }
  });

  it("treats a collapsed range as the paragraph at the caret", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const text = storyText(paragraphs);
    const caret = text.indexOf("Add text") + 3;

    const command = runFormatCommand(
      frame.storyId,
      paragraphs,
      { underline: true },
      {
        start16: caret,
        end16: caret,
      },
    );
    expect(command).not.toBeNull();
    expect(allRuns(command!.paragraphs).map((run) => run.underline ?? false)).toEqual([
      false,
      true,
    ]);
    expect(allRuns(command!.paragraphs)[1]!.text).toBe(
      allRuns(paragraphs)[1]!.text.slice(0, allRuns(paragraphs)[1]!.text.length),
    );
  });

  it("writes the schema's colour format and rejects anything else", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const command = runFormatCommand(frame.storyId, paragraphs, { color: "#c81e1e" });
    expect(command).not.toBeNull();
    expect(allRuns(command!.paragraphs).every((run) => run.color === "#c81e1e")).toBe(true);
    for (const run of allRuns(command!.paragraphs)) {
      expect(TextRunSchema.safeParse(run).success).toBe(true);
    }

    expect(normalizeRunColour("#ABCDEF")).toBe("#abcdef");
    expect(normalizeRunColour("red")).toBeNull();
    expect(normalizeRunColour("#abc")).toBeNull();
    expect(normalizeRunColour("rgba(0,0,0,0.5)")).toBeNull();
    expect(normalizeRunColour("#11223344")).toBeNull();
  });

  it("clamps the size control to the panel's band", () => {
    expect(normalizeFontSizePt(0)).toBe(CHARACTER_SIZE_MIN_PT);
    expect(normalizeFontSizePt(5_000)).toBe(CHARACTER_SIZE_MAX_PT);
    expect(normalizeFontSizePt(23.6)).toBe(24);
    expect(normalizeFontSizePt(Number.NaN)).toBe(CHARACTER_SIZE_MIN_PT);

    const { frame, paragraphs } = selectBodyFrame();
    const command = runFormatCommand(frame.storyId, paragraphs, {
      fontSizePt: normalizeFontSizePt(24),
    });
    expect(allRuns(command!.paragraphs).every((run) => run.fontSizePt === 24)).toBe(true);
  });

  it("maps each toggle to the schema's own values", () => {
    expect(togglePatch("bold", false)).toEqual({ fontWeight: 700 });
    expect(togglePatch("bold", true)).toEqual({ fontWeight: 400 });
    expect(togglePatch("italic", false)).toEqual({ italic: true });
    expect(togglePatch("italic", true)).toEqual({ italic: false });
    expect(togglePatch("underline", false)).toEqual({ underline: true });
    expect(togglePatch("strike", true)).toEqual({ strikethrough: false });
  });

  it("keeps applyRunFormat lossless when no field is set", () => {
    const { paragraphs } = selectBodyFrame();
    expect(JSON.stringify(applyRunFormat(paragraphs, {}))).toBe(JSON.stringify(paragraphs));
    expect(JSON.stringify(applyRunFormat(paragraphs, { italic: undefined }))).toBe(
      JSON.stringify(paragraphs),
    );
  });

  it("ignores a range that lies outside the story", () => {
    const { frame, paragraphs } = selectBodyFrame();
    const beyond = storyText(paragraphs).length + 10;
    expect(
      runFormatCommand(
        frame.storyId,
        paragraphs,
        { italic: true },
        {
          start16: beyond,
          end16: beyond + 4,
        },
      ),
    ).toBeNull();
  });
});
