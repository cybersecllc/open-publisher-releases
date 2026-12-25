/**
 * Mixed-range character resolution (#178, acceptance 2).
 *
 * The controls must report `mixed` when the targeted runs' *resolved* styles disagree, and a
 * concrete value when they agree. The cases below mirror `applyRunFormat`'s targeting: whole story,
 * a character range, a collapsed caret, and a range that resolves no run at all.
 */
import { describe, expect, it } from "vitest";
import type { Document, Paragraph } from "@opub/core";

import {
  CHARACTER_DISPLAY_DEFAULTS,
  characterFormatDisplay,
  isMixed,
} from "../../apps/web/src/components/characterFormatDisplay.js";
import { storyText } from "../../apps/web/src/editing/textEdit.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const BODY_STORY_ID = "story_body";

function body(document: Document): readonly Paragraph[] {
  const story = document.stories[BODY_STORY_ID];
  if (story === undefined) throw new Error("starter document has the body story");
  return story.paragraphs;
}

/** The starter body with the first paragraph's only run made 20 pt, bold and red. */
function emphasised(): { document: Document; paragraphs: readonly Paragraph[] } {
  const document = structuredClone(createStarterDocument());
  const story = document.stories[BODY_STORY_ID]!;
  const paragraph = story.paragraphs[0]!;
  story.paragraphs[0] = {
    ...paragraph,
    runs: [{ ...paragraph.runs[0]!, fontSizePt: 20, fontWeight: 700, color: "#c81e1e" }],
  };
  return { document, paragraphs: story.paragraphs };
}

describe("characterFormatDisplay (#178)", () => {
  it("reads one concrete value per field when every targeted run agrees", () => {
    const document = createStarterDocument();
    const display = characterFormatDisplay(document, body(document));

    expect(display).not.toBeNull();
    expect(display!.runCount).toBe(2);
    expect(display!.fontFamily).toBe("Inter");
    expect(display!.fontSizePt).toBe(12);
    expect(display!.fontWeight).toBe(400);
    expect(display!.italic).toBe(false);
    expect(display!.underline).toBe(false);
    expect(display!.strikethrough).toBe(false);
    expect(display!.color).toBe("#000000");
  });

  it("reports mixed for every field the whole-story runs disagree on", () => {
    const { document, paragraphs } = emphasised();
    const display = characterFormatDisplay(document, paragraphs);

    expect(display!.runCount).toBe(2);
    expect(display!.fontSizePt).toBe("mixed");
    expect(display!.fontWeight).toBe("mixed");
    expect(display!.color).toBe("mixed");
    // Fields the range agrees on stay concrete — mixed is per field, never per selection.
    expect(display!.fontFamily).toBe("Inter");
    expect(display!.italic).toBe(false);
    expect(isMixed(display!.fontWeight)).toBe(true);
  });

  it("resolves only the runs a character range overlaps", () => {
    const { document, paragraphs } = emphasised();
    const text = storyText(paragraphs);
    const start16 = text.indexOf("Start");
    const end16 = start16 + "Start".length;

    const inside = characterFormatDisplay(document, paragraphs, { start16, end16 });
    expect(inside!.runCount).toBe(1);
    expect(inside!.fontWeight).toBe(700);
    expect(inside!.fontSizePt).toBe(20);
    expect(inside!.color).toBe("#c81e1e");

    // A range in the untouched second paragraph is concrete the other way, not mixed with the
    // emphasised run behind it.
    const secondStart = text.indexOf("Add text");
    const second = characterFormatDisplay(document, paragraphs, {
      start16: secondStart,
      end16: secondStart + 3,
    });
    expect(second!.fontWeight).toBe(400);
    expect(second!.fontSizePt).toBe(12);
  });

  it("treats a collapsed caret as the paragraph at the caret", () => {
    const { document, paragraphs } = emphasised();
    const text = storyText(paragraphs);
    const caret = text.indexOf("Start") + 2;

    const display = characterFormatDisplay(document, paragraphs, {
      start16: caret,
      end16: caret,
    });
    expect(display!.runCount).toBe(1);
    expect(display!.fontWeight).toBe(700);

    const secondCaret = text.indexOf("Add text") + 2;
    const second = characterFormatDisplay(document, paragraphs, {
      start16: secondCaret,
      end16: secondCaret,
    });
    expect(second!.fontWeight).toBe(400);
    expect(second!.runCount).toBe(1);
  });

  it("returns null when no run is targeted, so the panel falls back to defaults", () => {
    const document = createStarterDocument();
    const emptyDocument: Document = structuredClone(document);
    emptyDocument.stories[BODY_STORY_ID] = { id: BODY_STORY_ID, paragraphs: [] };

    expect(characterFormatDisplay(emptyDocument, [])).toBeNull();
    // The defaults are the cascade's first layer, not a second copy invented by the panel.
    expect(CHARACTER_DISPLAY_DEFAULTS.fontFamily).toBe("Inter");
    expect(CHARACTER_DISPLAY_DEFAULTS.fontSizePt).toBe(12);
    expect(CHARACTER_DISPLAY_DEFAULTS.color).toBe("#000000");
  });

  it("resolves named character styles through the one cascade", () => {
    const document = createStarterDocument();
    const styled: Document = structuredClone(document);
    styled.styles = {
      paragraph: {},
      character: {
        heading: {
          id: "heading",
          name: "Heading",
          fontFamily: "Merriweather",
          fontSizePt: 28,
          fontWeight: 700,
          italic: true,
        },
      },
    };
    const story = styled.stories[BODY_STORY_ID]!;
    story.paragraphs[0] = {
      ...story.paragraphs[0]!,
      runs: [{ ...story.paragraphs[0]!.runs[0]!, styleId: "heading" }],
    };

    const display = characterFormatDisplay(styled, story.paragraphs);
    // The styled run resolves to the style's values; the plain run stays at the defaults, so the
    // fields they disagree on are mixed while the ones they share are concrete.
    expect(display!.fontWeight).toBe("mixed");
    expect(display!.fontFamily).toBe("mixed");
    expect(display!.italic).toBe("mixed");

    const first = characterFormatDisplay(styled, story.paragraphs, { start16: 0, end16: 5 });
    expect(first!.fontFamily).toBe("Merriweather");
    // The starter body run sets `fontSizePt: 12` on the run itself, and a run override is the first
    // layer of the cascade (packages/core/src/styles.ts resolveRunStyle) - so the character style's
    // 28 pt correctly loses. Family, weight and italic come from the style because the run sets
    // none of them.
    expect(first!.fontSizePt).toBe(12);
    expect(first!.fontWeight).toBe(700);
    expect(first!.italic).toBe(true);
  });
});
