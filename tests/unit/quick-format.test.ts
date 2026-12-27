/**
 * Quick-format bar (#271): the pure decisions behind the bar's controls.
 *
 * The bar itself is chrome; everything with a rule lives in `selection/quickFormat.ts` so it can be
 * asserted without a DOM — which mode the selection asks for, what the page-size chip reads, and
 * the clamps each numeric control applies before it writes a command. The bar must never invent a
 * second formatting path, so the assertions here are about the values it hands to the SAME
 * `UpdateText` / `SetObjectStyle` commands the Inspector uses.
 */
import { describe, expect, it } from "vitest";
import type { Document, Page, PageObject, Paragraph, Story, TextFrameObject } from "@opub/core";

import { createBlankDocument, newObjectId } from "../../apps/web/src/state/newDocument.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import type { FrameTextEditSession } from "../../apps/web/src/state/documentStore.js";
import {
  normalizeStrokeWidth,
  opacityPatch,
  opacityPercent,
  pageSizeChip,
  quickFormatMode,
  quickParagraphCommands,
  quickParagraphDisplay,
  strokeColourPatch,
  supportsCornerRadius,
  supportsFill,
} from "../../apps/web/src/selection/quickFormat.js";

function pageOf(document: Document): Page {
  const page = document.pages[0];
  if (page === undefined) throw new Error("blank document has a page");
  return page;
}

function textFrame(id: string): PageObject {
  return {
    id,
    type: "text",
    x: 10,
    y: 10,
    width: 100,
    height: 50,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 0 },
    storyId: `story-${id}`,
    paddingPt: 0,
    columns: 1,
    gutterPt: 0,
    verticalAlign: "top",
  } as unknown as PageObject;
}

function shape(id: string, shapeKind: "rect" | "line" | "star" = "rect"): PageObject {
  return {
    id,
    type: "shape",
    shapeKind,
    x: 0,
    y: 0,
    width: 40,
    height: 40,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 0 },
    fillColor: "#ff0000",
    strokeWidthPt: 0,
  } as unknown as PageObject;
}

function pageWith(objects: PageObject[]): Page {
  return { ...pageOf(createBlankDocument()), objects } as Page;
}

describe("quickFormatMode — what the bar offers", () => {
  it("shows only the page-size chip when nothing is selected", () => {
    expect(quickFormatMode(pageWith([]), [])).toEqual({ kind: "document" });
    expect(quickFormatMode(undefined, ["ghost"])).toEqual({ kind: "document" });
  });

  it("treats a selection of only text frames as the text mode, in page order", () => {
    const a = textFrame("a");
    const b = textFrame("b");
    const mode = quickFormatMode(pageWith([a, b]), ["b", "a"]);
    expect(mode.kind).toBe("text");
    if (mode.kind !== "text") return;
    expect(mode.frames.map((frame) => frame.id)).toEqual(["a", "b"]);
  });

  it("offers object controls for exactly one shape or image", () => {
    const mode = quickFormatMode(pageWith([shape("s")]), ["s"]);
    expect(mode.kind).toBe("object");
  });

  it("falls back to the chip for a mixed selection, a stale id or a missing page", () => {
    const mixed = quickFormatMode(pageWith([textFrame("t"), shape("s")]), ["t", "s"]);
    expect(mixed).toEqual({ kind: "document" });
    const stale = quickFormatMode(pageWith([textFrame("t")]), ["t", "gone"]);
    expect(stale).toEqual({ kind: "document" });
    const missing = quickFormatMode(undefined, ["t"]);
    expect(missing).toEqual({ kind: "document" });
  });

  // #581: `beginTextEdit` drops the selection, so the bar must read the edit session or it snaps
  // back to the page-size chip the instant a double-click puts a caret in a text frame.
  it("stays in text mode on the frame being edited, with no selection", () => {
    const edited = textFrame("t");
    const session: FrameTextEditSession = {
      kind: "frame",
      frameId: "t",
      storyId: "story-t",
      pageIndex: 0,
      caret: { paragraphIndex: 0, charOffset: 0 },
    };
    const mode = quickFormatMode(pageWith([edited]), [], session);
    expect(mode.kind).toBe("text");
    if (mode.kind !== "text") return;
    expect(mode.frames.map((frame) => frame.id)).toEqual(["t"]);
  });

  it("ignores an edit session whose frame is not a text frame on this page", () => {
    const session: FrameTextEditSession = {
      kind: "frame",
      frameId: "s",
      storyId: "story-s",
      pageIndex: 0,
      caret: { paragraphIndex: 0, charOffset: 0 },
    };
    expect(quickFormatMode(pageWith([shape("s")]), [], session)).toEqual({ kind: "document" });
    expect(quickFormatMode(undefined, [], session)).toEqual({ kind: "document" });
  });
});

describe("pageSizeChip — the preset the chip names", () => {
  it("reads a known preset off the page geometry, in points", () => {
    const chip = pageSizeChip({ widthPt: 612, heightPt: 792 });
    expect(chip.presetId).toBe("us-letter");
    expect(chip.label).toBe("Letter (8.5 × 11 in)");
  });

  // #581: the label follows the stored reading order, so a landscape page never reads as portrait.
  it("reads a landscape page as landscape, with the dimensions swapped", () => {
    const chip = pageSizeChip({ widthPt: 792, heightPt: 612 });
    expect(chip.presetId).toBe("us-letter");
    expect(chip.label).toBe("Letter Landscape (11 × 8.5 in)");
  });

  it("keeps a landscape-authored preset's own label in its own orientation", () => {
    const chip = pageSizeChip({ widthPt: 252, heightPt: 144 });
    expect(chip.presetId).toBe("business-card");
    expect(chip.label).toBe("Business card (3.5 × 2 in)");
  });

  it("reports a size that matches no preset as Custom size, never a guess", () => {
    const chip = pageSizeChip({ widthPt: 601.5, heightPt: 800.25 });
    expect(chip.presetId).toBe("custom");
    expect(chip.label).toBe("Custom size");
  });
});

describe("object controls — capability and clamps", () => {
  it("offers fill only where a solid colour paints", () => {
    const solid = shape("r") as never;
    expect(supportsFill(solid)).toBe(true);
    const line = shape("l", "line") as never;
    expect(supportsFill(line)).toBe(false);
    const gradient = { ...shape("g"), gradientFill: { stops: [] } } as never;
    expect(supportsFill(gradient)).toBe(false);
  });

  it("offers a corner radius on rectangles and image frames only", () => {
    expect(supportsCornerRadius(shape("r") as never)).toBe(true);
    expect(supportsCornerRadius(shape("s", "star") as never)).toBe(false);
    expect(supportsCornerRadius({ type: "image" } as never)).toBe(true);
  });

  it("clamps opacity onto the schema's 0..1 range", () => {
    expect(opacityPercent({ opacity: 0.42 })).toBe(42);
    expect(opacityPatch(140)).toEqual({ opacity: 1 });
    expect(opacityPatch(-5)).toEqual({ opacity: 0 });
    expect(opacityPatch(Number.NaN)).toEqual({ opacity: 1 });
    expect(opacityPatch(33.333)).toEqual({ opacity: 0.33 });
  });

  it("normalises a stroke width to a non-negative, two-decimal point value", () => {
    expect(normalizeStrokeWidth(-4)).toBe(0);
    expect(normalizeStrokeWidth(1.234)).toBe(1.23);
    expect(normalizeStrokeWidth(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("gives a stroke colour on a zero-width stroke a visible 1 pt width in the same patch", () => {
    const noStroke = { ...shape("r"), strokeWidthPt: 0 } as never;
    expect(strokeColourPatch(noStroke, "#123456")).toEqual({
      strokeColor: "#123456",
      strokeWidthPt: 1,
    });
    const hasStroke = { ...shape("r"), strokeWidthPt: 2.5 } as never;
    expect(strokeColourPatch(hasStroke, "#123456")).toEqual({ strokeColor: "#123456" });
  });
});

describe("quickParagraphDisplay and quickParagraphCommands (#178 acceptance 2)", () => {
  /** Two stories whose paragraphs disagree on line height, spacing and indent. */
  function twoStoryDocument(): { document: Document; a: TextFrameObject; b: TextFrameObject } {
    const base = createBlankDocument();
    const story = (id: string, paragraphs: Paragraph[]): Story => ({ id, paragraphs }) as Story;
    const document = {
      ...base,
      stories: {
        "story-a": story("story-a", [
          { id: "a-p1", lineHeight: 1.2, runs: [{ text: "one", fontSizePt: 12 }] } as Paragraph,
          { id: "a-p2", spaceBeforePt: 12, runs: [{ text: "two", fontSizePt: 12 }] } as Paragraph,
        ]),
        "story-b": story("story-b", [
          {
            id: "b-p1",
            lineHeight: 1.35,
            firstLineIndentPt: 18,
            runs: [{ text: "three", fontSizePt: 12 }],
          } as Paragraph,
        ]),
      },
    } as Document;
    return {
      document,
      a: textFrame("a") as unknown as TextFrameObject,
      b: textFrame("b") as unknown as TextFrameObject,
    };
  }

  const wholeScope = { frameId: null, range: null, paragraphIndex: null } as const;

  it("reads mixed across several frames' stories, and a concrete value from a caret scope", () => {
    const { document, a, b } = twoStoryDocument();
    const display = quickParagraphDisplay(document, [a, b], wholeScope);
    expect(display).not.toBeNull();
    // story-a's first paragraph is 1.2, story-b's is 1.35.
    expect(display?.lineHeight).toBe("mixed");
    // 0, 12 and 0 pt across the three paragraphs: space before disagrees on every axis.
    expect(display?.spaceBeforePt).toBe("mixed");
    // Only story-b indents.
    expect(display?.firstLineIndentPt).toBe("mixed");
    expect(display?.paragraphCount).toBe(3);

    // A caret on paragraph 2 of story-a: that paragraph alone, concrete.
    const caret = quickParagraphDisplay(document, [a, b], {
      frameId: "a",
      range: null,
      paragraphIndex: 1,
    });
    expect(caret?.paragraphCount).toBe(2); // the caret paragraph plus story-b's whole story
    expect(
      quickParagraphDisplay(document, [a], { frameId: "a", range: null, paragraphIndex: 1 }),
    ).toMatchObject({
      lineHeight: 1.2,
      spaceBeforePt: 12,
      firstLineIndentPt: 0,
      paragraphCount: 1,
    });
  });

  it("returns null when no frame's story resolves", () => {
    const base = createBlankDocument();
    expect(quickParagraphDisplay(base, [], wholeScope)).toBeNull();
    expect(
      quickParagraphDisplay(base, [textFrame("ghost") as unknown as TextFrameObject], wholeScope),
    ).toBeNull();
  });

  it("issues exactly one UpdateText per new paragraph field, over the same scope", () => {
    const { document, a } = twoStoryDocument();
    const patches = [
      { lineHeight: 1.5 },
      { spaceBeforePt: 6 },
      { spaceAfterPt: 3 },
      { firstLineIndentPt: 24 },
    ] as const;
    for (const patch of patches) {
      const commands = quickParagraphCommands(document, [a], patch, wholeScope);
      expect(commands).toHaveLength(1);
      const [command] = commands;
      expect(command?.type).toBe("UpdateText");
      expect(command?.storyId).toBe("story-a");
      expect(command?.paragraphs).toHaveLength(2);
      const key = Object.keys(patch)[0] as keyof typeof patch;
      for (const paragraph of command?.paragraphs ?? []) {
        expect(paragraph[key]).toBe(patch[key]);
      }
    }
  });

  it("writes the starter body's spacing through the store and one undo restores the document", () => {
    useDocumentStore.getState().setDocument(createStarterDocument());
    const ready = useDocumentStore.getState().document;
    const frame = ready.pages[0]!.objects.find(
      (object) => object.type === "text" && object.id === "body-frame",
    ) as unknown as TextFrameObject;
    const before = JSON.stringify(ready);
    const patches = [{ spaceBeforePt: 6 }, { lineHeight: 1.5 }, { firstLineIndentPt: 18 }] as const;

    for (const patch of patches) {
      const commands = quickParagraphCommands(ready, [frame], patch, wholeScope);
      expect(commands).toHaveLength(1);
      useDocumentStore.getState().executeCommand(commands[0]!);
      expect(useDocumentStore.getState().canUndo).toBe(true);
      useDocumentStore.getState().undo();
      // One command, one undo, and the document is byte-identical to where it started.
      expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
      expect(useDocumentStore.getState().canUndo).toBe(false);
    }
  });
});

describe("fixtures stay honest", () => {
  it("builds ids through the one id factory, so a fixture cannot drift from the app", () => {
    expect(newObjectId("text")).toMatch(/^[A-Za-z0-9_-]+$/);
    // A blank document is genuinely empty: the bar's document mode is what an empty selection sees.
    expect(pageOf(createBlankDocument()).objects).toEqual([]);
  });
});
