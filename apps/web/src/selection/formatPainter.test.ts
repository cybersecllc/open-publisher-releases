import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  parseDocument,
  type Command,
  type Document,
  type PageObject,
  type Paragraph,
} from "@opub/core";

import {
  formatPainterApplies,
  formatPainterCapture,
  formatPainterCommand,
} from "./formatPainter.js";

// ---------------------------------------------------------------------------------------------
// Fixtures — every document goes through `parseDocument`, so the schema's defaults are the ones
// the command engine sees, exactly like the editor.
// ---------------------------------------------------------------------------------------------

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Untitled",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    ...overrides,
  });
}

const SHADOW = { offsetXPt: 2, offsetYPt: 3, blurPt: 4, color: "#000000" };

function shape(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: "shape", x: 10, y: 10, width: 100, height: 50, shapeKind: "rect", ...extra };
}

function image(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: "image", x: 10, y: 10, width: 120, height: 80, assetId: "asset-1", ...extra };
}

function textFrame(
  id: string,
  storyId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, type: "text", x: 54, y: 54, width: 200, height: 100, storyId, ...extra };
}

function paragraph(id: string, run: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id, runs: [run], ...extra };
}

function objectOnPage(doc: Document, id: string, pageIndex = 0): PageObject {
  const object = doc.pages[pageIndex]!.objects.find((candidate) => candidate.id === id);
  if (object === undefined) throw new Error(`missing fixture object ${id}`);
  return object;
}

function paragraphsOf(doc: Document, storyId: string): readonly Paragraph[] {
  const story = doc.stories[storyId];
  if (story === undefined) throw new Error(`missing fixture story ${storyId}`);
  return story.paragraphs;
}

/** Apply-then-undo is the identity: the inverse patches restore the exact input document. */
function roundTrips(doc: Document, command: Command): Document {
  const result = applyCommand(doc, command);
  expect(result.patches.length).toBeGreaterThan(0);
  return applyPatches(result.document, result.inversePatches);
}

// ---------------------------------------------------------------------------------------------
// Shape / image pairs
// ---------------------------------------------------------------------------------------------

describe("format painter: shape and image styles", () => {
  it("copies fill, stroke, opacity, shadow and radius onto another shape in one SetObjectStyle", () => {
    const doc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            shape("source", {
              fillColor: "#ff0000",
              strokeColor: "#0000ff",
              strokeWidthPt: 2,
              strokeDash: [4, 2],
              opacity: 0.5,
              cornerRadiusPt: 6,
              shadow: SHADOW,
            }),
            shape("target", { fillColor: "#ffffff" }),
          ],
        },
      ],
    });

    const source = objectOnPage(doc, "source");
    const target = objectOnPage(doc, "target");
    const capture = formatPainterCapture(doc, source);
    expect(capture).not.toBeNull();
    if (capture === null) return;
    expect(formatPainterApplies(capture, target)).toBe(true);

    const command = formatPainterCommand(capture, target, { pageId: "page-1" });
    expect(command).toEqual({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "target",
      style: {
        fillColor: "#ff0000",
        strokeColor: "#0000ff",
        strokeWidthPt: 2,
        strokeDash: [4, 2],
        opacity: 0.5,
        cornerRadiusPt: 6,
        shadow: SHADOW,
      },
    });
    if (command === null) return;

    // ONE command, and the applied style is exactly the source's.
    const applied = applyCommand(doc, command).document;
    const painted = objectOnPage(applied, "target");
    expect(painted).toMatchObject({
      fillColor: "#ff0000",
      strokeColor: "#0000ff",
      strokeWidthPt: 2,
      strokeDash: [4, 2],
      opacity: 0.5,
      cornerRadiusPt: 6,
      shadow: SHADOW,
    });
    expect(roundTrips(doc, command)).toEqual(doc);
  });

  it("paints a shape onto an image over the fields an image has, never inventing a fill", () => {
    const doc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            shape("source", {
              fillColor: "#ff0000",
              strokeColor: "#00ff00",
              strokeWidthPt: 3,
              shadow: SHADOW,
            }),
            image("target"),
          ],
        },
      ],
    });

    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("shape capture missing");
    const target = objectOnPage(doc, "target");
    expect(formatPainterApplies(capture, target)).toBe(true);

    const command = formatPainterCommand(capture, target, { pageId: "page-1" });
    expect(command).not.toBeNull();
    if (command === null) return;
    expect(command).toMatchObject({ type: "SetObjectStyle", objectId: "target" });
    const style = (command as { style: Record<string, unknown> }).style;
    // An image has no fill: the shape's colour is simply not part of the pair's shared fields.
    expect(style).not.toHaveProperty("fillColor");
    expect(style).toMatchObject({ strokeColor: "#00ff00", strokeWidthPt: 3, shadow: SHADOW });

    expect(roundTrips(doc, command)).toEqual(doc);
  });

  it("paints an image onto a shape without carrying an image-only mask", () => {
    const doc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            image("source", { maskShape: "circle", cornerRadiusPt: 12, strokeWidthPt: 2 }),
            shape("target"),
          ],
        },
      ],
    });

    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("image capture missing");
    const command = formatPainterCommand(capture, objectOnPage(doc, "target"), {
      pageId: "page-1",
    });
    expect(command).not.toBeNull();
    if (command === null) return;
    const style = (command as { style: Record<string, unknown> }).style;
    expect(style).not.toHaveProperty("maskShape");
    expect(style).toMatchObject({ strokeWidthPt: 2, cornerRadiusPt: 12 });
  });

  it("records no command when the target already holds the captured style", () => {
    const doc = baseDoc({
      pages: [{ id: "page-1", objects: [shape("source"), shape("target")] }],
    });
    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("shape capture missing");
    expect(
      formatPainterCommand(capture, objectOnPage(doc, "target"), { pageId: "page-1" }),
    ).toBeNull();
  });

  it("never captures a group or a frame with no style of its own", () => {
    const doc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "group",
              type: "group",
              x: 0,
              y: 0,
              width: 100,
              height: 100,
              children: [shape("child", { fillColor: "#ff0000" })],
            },
          ],
        },
      ],
    });
    expect(formatPainterCapture(doc, objectOnPage(doc, "group"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Text pairs
// ---------------------------------------------------------------------------------------------

function textDoc(): Document {
  return baseDoc({
    stories: {
      "story-source": {
        id: "story-source",
        paragraphs: [
          paragraph(
            "p-source",
            {
              text: "Heading",
              fontFamily: "Georgia",
              fontSizePt: 24,
              fontWeight: 700,
              italic: true,
              underline: true,
              color: "#123456",
            },
            { align: "center", lineHeight: 1.5, spaceAfterPt: 8, listType: "bullet" },
          ),
        ],
      },
      "story-target": {
        id: "story-target",
        paragraphs: [
          { id: "p-a", runs: [{ text: "one" }] },
          { id: "p-b", runs: [{ text: "two" }] },
        ],
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [textFrame("source", "story-source"), textFrame("target", "story-target")],
      },
    ],
  });
}

describe("format painter: text styles", () => {
  it("captures the resolved character and paragraph style of the source story", () => {
    const doc = textDoc();
    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    expect(capture).toMatchObject({
      kind: "text",
      sourceId: "source",
      run: {
        fontFamily: "Georgia",
        fontSizePt: 24,
        fontWeight: 700,
        italic: true,
        underline: true,
        color: "#123456",
      },
      paragraph: {
        align: "center",
        lineHeight: 1.5,
        spaceAfterPt: 8,
        listType: "bullet",
      },
    });
  });

  it("applies the character and paragraph style to the target story as ONE UpdateText", () => {
    const doc = textDoc();
    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("text capture missing");
    const target = objectOnPage(doc, "target");
    expect(formatPainterApplies(capture, target)).toBe(true);

    const command = formatPainterCommand(capture, target, {
      pageId: "page-1",
      paragraphs: paragraphsOf(doc, "story-target"),
    });
    expect(command).not.toBeNull();
    if (command === null) return;
    expect(command.type).toBe("UpdateText");
    expect((command as { storyId: string }).storyId).toBe("story-target");

    const applied = applyCommand(doc, command).document;
    // Every paragraph of the story is the frame's scope — the same rule the quick-format bar uses.
    for (const paragraphId of ["p-a", "p-b"]) {
      const next = paragraphsOf(applied, "story-target").find((p) => p.id === paragraphId);
      expect(next).toMatchObject({
        align: "center",
        lineHeight: 1.5,
        spaceAfterPt: 8,
        listType: "bullet",
      });
      expect(next?.runs[0]).toMatchObject({
        fontFamily: "Georgia",
        fontSizePt: 24,
        fontWeight: 700,
        italic: true,
        underline: true,
        color: "#123456",
      });
    }
    // The text itself is untouched, and one undo restores the original document exactly.
    expect(paragraphsOf(applied, "story-target")[0]?.runs[0]?.text).toBe("one");
    expect(roundTrips(doc, command)).toEqual(doc);
  });
});

// ---------------------------------------------------------------------------------------------
// Incompatible pairs
// ---------------------------------------------------------------------------------------------

describe("format painter: incompatible pairs", () => {
  it("refuses text onto a shape and a shape onto text", () => {
    const doc = baseDoc({
      stories: {
        "story-source": { id: "story-source", paragraphs: [paragraph("p", { text: "x" })] },
      },
      pages: [
        {
          id: "page-1",
          objects: [textFrame("source", "story-source"), shape("target")],
        },
      ],
    });
    const textCapture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (textCapture === null) throw new Error("text capture missing");
    expect(formatPainterApplies(textCapture, objectOnPage(doc, "target"))).toBe(false);
    expect(
      formatPainterCommand(textCapture, objectOnPage(doc, "target"), { pageId: "page-1" }),
    ).toBeNull();

    const shapeDoc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [shape("source", { fillColor: "#ff0000" }), textFrame("target", "story-target")],
        },
      ],
      stories: {
        "story-target": { id: "story-target", paragraphs: [paragraph("p", { text: "x" })] },
      },
    });
    const shapeCapture = formatPainterCapture(shapeDoc, objectOnPage(shapeDoc, "source"));
    if (shapeCapture === null) throw new Error("shape capture missing");
    expect(formatPainterApplies(shapeCapture, objectOnPage(shapeDoc, "target"))).toBe(false);
    expect(
      formatPainterCommand(shapeCapture, objectOnPage(shapeDoc, "target"), { pageId: "page-1" }),
    ).toBeNull();
  });

  it("refuses a locked text frame, whose UpdateText has no lock guard of its own", () => {
    const doc = textDoc();
    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("text capture missing");
    const target = objectOnPage(doc, "target") as PageObject & { locked: boolean };
    expect(
      formatPainterCommand(
        capture,
        { ...target, locked: true },
        {
          pageId: "page-1",
          paragraphs: paragraphsOf(doc, "story-target"),
        },
      ),
    ).toBeNull();
    // A locked ancestor group answers through the caller's `targetLocked`, not the frame's own flag.
    expect(
      formatPainterCommand(capture, target, {
        pageId: "page-1",
        paragraphs: paragraphsOf(doc, "story-target"),
        targetLocked: true,
      }),
    ).toBeNull();
  });

  it("refuses a text pair without the target story's paragraphs", () => {
    const doc = textDoc();
    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("text capture missing");
    expect(
      formatPainterCommand(capture, objectOnPage(doc, "target"), { pageId: "page-1" }),
    ).toBeNull();
  });

  it("records no command when the target story already holds the style", () => {
    const doc = baseDoc({
      stories: {
        "story-source": {
          id: "story-source",
          paragraphs: [paragraph("p", { text: "x", fontFamily: "Arial", fontSizePt: 12 })],
        },
        "story-target": {
          id: "story-target",
          paragraphs: [
            {
              id: "p",
              align: "left",
              lineHeight: 1.2,
              spaceBeforePt: 0,
              spaceAfterPt: 0,
              firstLineIndentPt: 0,
              listType: "none",
              runs: [
                {
                  text: "y",
                  fontFamily: "Arial",
                  fontSizePt: 12,
                  fontWeight: 400,
                  italic: false,
                  underline: false,
                  strikethrough: false,
                  color: "#000000",
                },
              ],
            },
          ],
        },
      },
      pages: [
        {
          id: "page-1",
          objects: [textFrame("source", "story-source"), textFrame("target", "story-target")],
        },
      ],
    });
    const capture = formatPainterCapture(doc, objectOnPage(doc, "source"));
    if (capture === null) throw new Error("text capture missing");
    expect(
      formatPainterCommand(capture, objectOnPage(doc, "target"), {
        pageId: "page-1",
        paragraphs: paragraphsOf(doc, "story-target"),
      }),
    ).toBeNull();
  });

  it("cannot capture an empty text story", () => {
    const doc = baseDoc({
      stories: { "story-empty": { id: "story-empty", paragraphs: [] } },
      pages: [{ id: "page-1", objects: [textFrame("frame", "story-empty")] }],
    });
    expect(formatPainterCapture(doc, objectOnPage(doc, "frame"))).toBeNull();
  });
});
