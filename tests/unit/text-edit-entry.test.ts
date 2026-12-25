import { parseDocument, type Document } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  isEditableTextFrame,
  selectedTextFrameId,
  textEditSeedFor,
  TEXT_EDIT_KEYS,
} from "../../apps/web/src/editing/textEditEntry.js";

/**
 * Keyboard entry into canvas text editing (#40, audit items A8/A15).
 *
 * The rule lives in `apps/web/src/editing/textEditEntry.ts` precisely so this file can prove it
 * without a browser: which frames may be opened from the keyboard, and from where the caret
 * starts. `PageView` only wires the result to a key event.
 */
function documentWithObjects(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-entry",
    title: "Entry",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      "story-body": { id: "story-body", paragraphs: [{ id: "p1", runs: [{ text: "Hello" }] }] },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "text-open",
            type: "text",
            x: 40,
            y: 40,
            width: 200,
            height: 80,
            storyId: "story-body",
          },
          {
            id: "text-locked",
            type: "text",
            x: 40,
            y: 200,
            width: 200,
            height: 80,
            storyId: "story-body",
            locked: true,
          },
          {
            id: "text-dangling",
            type: "text",
            x: 40,
            y: 300,
            width: 200,
            height: 80,
            storyId: "story-missing",
          },
          {
            id: "rect-1",
            type: "shape",
            shapeKind: "rect",
            x: 300,
            y: 40,
            width: 100,
            height: 100,
          },
        ],
      },
      {
        id: "page-2",
        objects: [
          {
            id: "text-page-2",
            type: "text",
            x: 40,
            y: 40,
            width: 200,
            height: 80,
            storyId: "story-body",
          },
        ],
      },
    ],
  });
}

describe("textEditEntry", () => {
  it("names Enter and F2 as the keyboard entry keys", () => {
    expect(TEXT_EDIT_KEYS).toEqual(["Enter", "F2"]);
  });

  it("opens an unlocked text frame whose story exists, from the story start", () => {
    const document = documentWithObjects();
    expect(textEditSeedFor(document, 0, "text-open")).toEqual({
      frameId: "text-open",
      storyId: "story-body",
      pageIndex: 0,
      caret: { paragraphIndex: 0, charOffset: 0 },
    });
  });

  it("refuses a locked frame, a shape, a dangling story and an unknown page", () => {
    const document = documentWithObjects();
    expect(textEditSeedFor(document, 0, "text-locked")).toBeNull();
    expect(textEditSeedFor(document, 0, "rect-1")).toBeNull();
    expect(textEditSeedFor(document, 0, "text-dangling")).toBeNull();
    expect(textEditSeedFor(document, 9, "text-open")).toBeNull();
  });

  it("treats a frame on another page as not editable from this page", () => {
    const document = documentWithObjects();
    expect(textEditSeedFor(document, 0, "text-page-2")).toBeNull();
    expect(textEditSeedFor(document, 1, "text-page-2")?.storyId).toBe("story-body");
    expect(isEditableTextFrame(document.pages[1], "text-page-2")).toBe(true);
    expect(isEditableTextFrame(document.pages[0], "text-page-2")).toBe(false);
  });

  it("selects a single selected text frame and nothing for a multi-selection", () => {
    const document = documentWithObjects();
    expect(selectedTextFrameId(document, 0, ["text-open"])).toBe("text-open");
    expect(selectedTextFrameId(document, 0, ["text-open", "rect-1"])).toBeNull();
    expect(selectedTextFrameId(document, 0, [])).toBeNull();
    expect(selectedTextFrameId(document, 0, ["rect-1"])).toBeNull();
    expect(selectedTextFrameId(document, 0, ["text-locked"])).toBeNull();
  });

  it("keeps a caret the caller supplies (a double-click's point-derived position)", () => {
    const document = documentWithObjects();
    const seed = textEditSeedFor(document, 0, "text-open", {
      paragraphIndex: 0,
      charOffset: 3,
    });
    expect(seed?.caret).toEqual({ paragraphIndex: 0, charOffset: 3 });
  });
});
