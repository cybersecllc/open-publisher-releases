/**
 * Tracking and text case (#482): one command per change, mixed-safe display, undo identity.
 *
 * What makes #482 hold is (a) each tracking or case change on a text frame is exactly one
 * `UpdateText` built by the bar's own `quickRunCommands`, (b) a named-style edit is exactly one
 * `UpdateNamedStyle`, (c) a selection whose runs disagree reads `mixed` for both fields instead of
 * painting the first run's value, and (d) an edit to part of a story leaves the runs outside the
 * range untouched.
 *
 * Undo identity is asserted through the one web `DocumentStore` the app dispatches through: the
 * document must deep-equal its pre-command JSON after a single undo, and that command must have
 * added exactly one history entry. No browser.
 */
import type { Document, PageObject, Paragraph, TextFrameObject } from "@opub/core";
import { parseDocument } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import {
  characterFormatDisplay,
  isMixed,
} from "../../apps/web/src/components/characterFormatDisplay.js";
import { resetEditingForTests } from "../../apps/web/src/editing/editor.js";
import type { RunFormatPatch, TextRange16 } from "../../apps/web/src/editing/textEdit.js";
import {
  quickRunCommands,
  type QuickTextFormatScope,
} from "../../apps/web/src/selection/quickFormat.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import {
  styleEditorValues,
  styleFieldCommand,
  stylePreview,
} from "../../apps/web/src/styles/stylePanel.js";

function textFrame(id: string, storyId: string, y: number): PageObject {
  return { id, type: "text", x: 0, y, width: 100, height: 80, storyId } as PageObject;
}

/**
 * `main-1` has two runs: a plain run and one carrying the `accent` character style, which sets
 * tracking and case through the cascade rather than on the run. `main-2` is a plain paragraph the
 * partial-range tests use to prove nothing outside the range moves.
 */
function buildDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "tracking-case-doc",
    title: "Tracking and case",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
    },
    styles: {
      paragraph: {
        body: { id: "body", name: "Body", fontSizePt: 11 },
      },
      character: {
        accent: {
          id: "accent",
          name: "Accent",
          letterSpacingPt: 1.5,
          textTransform: "uppercase",
        },
      },
    },
    stories: {
      main: {
        id: "main",
        paragraphs: [
          {
            id: "main-1",
            styleId: "body",
            runs: [{ text: "Hello " }, { text: "world", styleId: "accent" }],
          },
          { id: "main-2", runs: [{ text: "Second paragraph" }] },
        ],
      },
    },
    pages: [{ id: "page-1", objects: [textFrame("frame-main", "main", 0)] }],
  });
}

function mainParagraphs(doc: Document): readonly Paragraph[] {
  const story = doc.stories.main;
  if (story === undefined) throw new Error("document has the main story");
  return story.paragraphs;
}

/** The one text frame the bar formats in these tests. */
function selectedFrames(doc: Document): readonly TextFrameObject[] {
  const page = doc.pages[0];
  if (page === undefined) throw new Error("document has a page");
  return page.objects.filter((object): object is TextFrameObject => object.type === "text");
}

/**
 * A tracking/case change as the bar dispatches it. `range === null` is the frame selection (whole
 * story); a range is a character selection inside `frame-main`, with the caret in paragraph 0 —
 * exactly the scope `quickTextScope` builds for a live edit session.
 */
function commandsFor(patch: RunFormatPatch, range: TextRange16 | null = null) {
  const doc = useDocumentStore.getState().document;
  const frames = selectedFrames(doc);
  const scope: QuickTextFormatScope =
    range === null
      ? { frameId: null, range: null, paragraphIndex: null }
      : { frameId: "frame-main", range, paragraphIndex: 0 };
  return quickRunCommands(doc, frames, patch, scope);
}

describe("#482 a tracking change on a text frame", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildDocument());
  });

  it("dispatches exactly one UpdateText, and one undo restores the document exactly", () => {
    const before = JSON.stringify(useDocumentStore.getState().document);

    const commands = commandsFor({ letterSpacingPt: 0.75 });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: "UpdateText", storyId: "main" });
    for (const run of commands[0]!.paragraphs.flatMap((paragraph) => paragraph.runs)) {
      expect(run.letterSpacingPt).toBe(0.75);
    }

    for (const command of commands) useDocumentStore.getState().executeCommand(command);
    expect(
      useDocumentStore.getState().document.stories.main!.paragraphs[0]!.runs[0]!.letterSpacingPt,
    ).toBe(0.75);
    expect(JSON.stringify(useDocumentStore.getState().document)).not.toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(true);

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    // One visible change, one history entry: a second undo has nothing to do.
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("is a no-op command when the whole frame already carries the value", () => {
    for (const command of commandsFor({ letterSpacingPt: 0.75 })) {
      useDocumentStore.getState().executeCommand(command);
    }
    const once = JSON.stringify(useDocumentStore.getState().document);
    expect(commandsFor({ letterSpacingPt: 0.75 })).toEqual([]);
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(once);
  });
});

describe("#482 a case change on a text frame", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildDocument());
  });

  it("dispatches exactly one UpdateText, and one undo restores the document exactly", () => {
    const before = JSON.stringify(useDocumentStore.getState().document);

    const commands = commandsFor({ textTransform: "lowercase" });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: "UpdateText", storyId: "main" });
    for (const run of commands[0]!.paragraphs.flatMap((paragraph) => paragraph.runs)) {
      expect(run.textTransform).toBe("lowercase");
    }

    for (const command of commands) useDocumentStore.getState().executeCommand(command);
    expect(
      useDocumentStore.getState().document.stories.main!.paragraphs[0]!.runs[1]!.textTransform,
    ).toBe("lowercase");

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});

describe("#482 a named-style edit", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildDocument());
  });

  it("dispatches one single-field UpdateNamedStyle for tracking, undo restoring the style", () => {
    const doc = useDocumentStore.getState().document;
    const before = JSON.stringify(doc);

    const command = styleFieldCommand(doc, "paragraph", "body", "letterSpacingPt", 0.5);
    expect(command).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { letterSpacingPt: 0.5 },
    });

    useDocumentStore.getState().executeCommand(command!);
    expect(useDocumentStore.getState().document.styles.paragraph.body?.letterSpacingPt).toBe(0.5);

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("dispatches one single-field UpdateNamedStyle for case, undo restoring the style", () => {
    const doc = useDocumentStore.getState().document;
    const before = JSON.stringify(doc);

    const command = styleFieldCommand(doc, "paragraph", "body", "textTransform", "uppercase");
    expect(command).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { textTransform: "uppercase" },
    });

    useDocumentStore.getState().executeCommand(command!);
    expect(useDocumentStore.getState().document.styles.paragraph.body?.textTransform).toBe(
      "uppercase",
    );

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("reads both fields back through the cascade, and an unchanged value is no command", () => {
    const doc = buildDocument();
    expect(stylePreview(doc, "character", "accent")).toMatchObject({
      letterSpacingPt: 1.5,
      textTransform: "uppercase",
    });
    const values = styleEditorValues(doc, "paragraph", "body")!;
    expect(values.letterSpacingPt).toBe(0);
    expect(values.textTransform).toBe("none");
    expect(
      styleFieldCommand(doc, "paragraph", "body", "letterSpacingPt", values.letterSpacingPt),
    ).toBeNull();
    expect(
      styleFieldCommand(doc, "paragraph", "body", "textTransform", values.textTransform),
    ).toBeNull();
  });
});

describe("#482 a mixed selection", () => {
  it("reads mixed for tracking and case, concrete once the runs agree, and writes nothing", () => {
    const doc = buildDocument();
    const before = JSON.stringify(doc);
    const paragraphs = mainParagraphs(doc);

    // Run 1 inherits 0 / "none"; run 2's `accent` style gives it 1.5 / "uppercase".
    const mixed = characterFormatDisplay(doc, paragraphs)!;
    expect(mixed.letterSpacingPt).toBe("mixed");
    expect(mixed.textTransform).toBe("mixed");
    expect(isMixed(mixed.letterSpacingPt)).toBe(true);
    expect(isMixed(mixed.textTransform)).toBe(true);
    // Reading a mixed range is a pure read: no run is rewritten to the first run's value.
    expect(JSON.stringify(doc)).toBe(before);

    // Pin the same explicit value on both runs: the display now reports one concrete value.
    const agreed = structuredClone(doc);
    const story = agreed.stories.main!;
    story.paragraphs[0] = {
      ...story.paragraphs[0]!,
      runs: story.paragraphs[0]!.runs.map((run) => ({
        ...run,
        letterSpacingPt: 1.5,
        textTransform: "uppercase" as const,
      })),
    };
    // Scope the read to paragraph 0 so the still-plain `main-2` run does not keep it mixed.
    const same = characterFormatDisplay(agreed, story.paragraphs, { start16: 0, end16: 11 })!;
    expect(same.letterSpacingPt).toBe(1.5);
    expect(same.textTransform).toBe("uppercase");
    expect(isMixed(same.letterSpacingPt)).toBe(false);
    expect(isMixed(same.textTransform)).toBe(false);
  });
});

describe("#482 an edit to a partial range", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildDocument());
  });

  it("changes tracking for only the selected characters and leaves the rest intact", () => {
    const untouchedParagraph = structuredClone(
      mainParagraphs(useDocumentStore.getState().document)[1]!,
    );

    // "Hello" is offsets 0-5; the trailing space and "world" are outside the selection.
    const commands = commandsFor({ letterSpacingPt: 2 }, { start16: 0, end16: 5 });
    expect(commands).toHaveLength(1);
    for (const command of commands) useDocumentStore.getState().executeCommand(command);

    const after = useDocumentStore.getState().document;
    const runs = after.stories.main!.paragraphs[0]!.runs;
    expect(runs[0]).toEqual({ text: "Hello", letterSpacingPt: 2 });
    expect(runs.slice(1).every((run) => run.letterSpacingPt === undefined)).toBe(true);
    // The styled run keeps its named style, so its tracking still resolves from the cascade.
    expect(runs[runs.length - 1]!.styleId).toBe("accent");
    expect(after.stories.main!.paragraphs[1]).toEqual(untouchedParagraph);
  });

  it("changes case for only the selected characters and leaves the rest intact", () => {
    const commands = commandsFor({ textTransform: "lowercase" }, { start16: 6, end16: 11 });
    expect(commands).toHaveLength(1);
    for (const command of commands) useDocumentStore.getState().executeCommand(command);

    const runs = useDocumentStore.getState().document.stories.main!.paragraphs[0]!.runs;
    expect(runs.find((run) => run.text === "world")!.textTransform).toBe("lowercase");
    expect(runs.find((run) => run.text === "Hello ")!.textTransform).toBeUndefined();
    expect(
      useDocumentStore.getState().document.stories.main!.paragraphs[1]!.runs[0]!.textTransform,
    ).toBeUndefined();
  });
});
