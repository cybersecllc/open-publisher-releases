/**
 * The Inspector's text-frame layout controls (#189): columns, gutter, padding and vertical
 * alignment — one command, one undo step.
 *
 * The panel's contract is its command builders: each a pure `SetObjectStyle` addressed to the
 * frame's real page, carrying only the field that changes. This test exercises them through the web
 * document store and reads the undo identity back: a single `store.undo()` must restore the
 * document that existed before the command, deep-equal and key-for-key. Markup is asserted
 * separately (which controls the panel mounts, and which are disabled), never used as a proxy for
 * the edit.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  Document,
  ImageFrameObject,
  PageObject,
  ShapeObject,
  TextFrameObject,
} from "@opub/core";

import {
  TextFrameLayoutInspector,
  columnGutterCommand,
  columnsCommand,
  paddingCommand,
  supportsTextLayout,
  verticalAlignCommand,
} from "../../apps/web/src/components/TextFrameLayoutInspector.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** Starter document with the store reset to a clean, undoable-from-here state. */
function selectBodyFrame(): { pageId: string; frame: TextFrameObject; before: string } {
  useDocumentStore.getState().setDocument(createStarterDocument());
  const document = useDocumentStore.getState().document;
  const page = document.pages[0]!;
  return {
    pageId: page.id,
    frame: textFrame(document, "body-frame"),
    before: JSON.stringify(document),
  };
}

function textFrame(document: Document, id: string): TextFrameObject {
  const frame = document.pages[0]!.objects.find(
    (object) => object.type === "text" && object.id === id,
  );
  if (frame === undefined || frame.type !== "text") {
    throw new Error(`${id} is not a text frame on page 1`);
  }
  return frame;
}

/** The starter document's 64 × 6 pt accent rule: a shape, never a text layout target. */
const rect = (): ShapeObject => ({
  id: "rect-1",
  type: "shape",
  shapeKind: "rect",
  x: 0,
  y: 0,
  width: 40,
  height: 20,
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  fillColor: "#ffffff",
  strokeWidthPt: 0,
  shadow: null,
});

const imageFrame = (): ImageFrameObject => ({
  id: "image-1",
  type: "image",
  x: 0,
  y: 0,
  width: 80,
  height: 60,
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  assetId: "asset-1",
  fit: "contain",
  cropOffsetX: 0,
  cropOffsetY: 0,
  scale: 1,
  cornerRadiusPt: 0,
  strokeWidthPt: 0,
  shadow: null,
  maskShape: "none",
});

function render(frame: TextFrameObject, locked = false): string {
  return renderToStaticMarkup(
    createElement(TextFrameLayoutInspector, { frame, pageId: "p1", locked }),
  );
}

/** The opening tag of the first element carrying `data-testid="<testId>"`. */
function tagOf(markup: string, testId: string): string {
  const at = markup.indexOf(`data-testid="${testId}"`);
  expect(at).toBeGreaterThanOrEqual(0);
  const start = markup.lastIndexOf("<", at);
  return markup.slice(start, markup.indexOf(">", at) + 1);
}

describe("TextFrameLayoutInspector markup (#189)", () => {
  it("offers columns 1–6, gutter, four padding sides and vertical alignment for a text frame", () => {
    const { frame } = selectBodyFrame();
    const markup = render(frame);

    expect(markup).toContain('data-testid="inspector-text-layout"');
    expect(markup).toContain('data-testid="text-columns"');
    expect(markup).toContain('aria-label="Text columns"');
    for (const count of [1, 2, 3, 4, 5, 6]) {
      expect(markup).toContain(`<option value="${count}"`);
    }
    expect(markup).toContain('data-testid="text-column-gutter"');
    expect(markup).toContain('aria-label="Column gutter in points"');

    // The schema stores padding per side, so the panel exposes exactly those four fields.
    expect(markup).toContain('data-testid="text-padding"');
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(markup).toContain(`data-testid="text-padding-${side}"`);
      expect(markup).toContain(`aria-label="Padding ${side} in points"`);
    }

    expect(markup).toContain('data-testid="text-vertical-align"');
    expect(markup).toContain('aria-label="Vertical alignment"');
    for (const value of ["top", "middle", "bottom"]) {
      expect(markup).toContain(`value="${value}"`);
    }
  });

  it("disables the gutter behind a single column and enables it once there are several", () => {
    const { frame } = selectBodyFrame();
    // The schema's and the starter document's default is one column.
    expect(frame.columns).toBe(1);
    expect(tagOf(render(frame), "text-column-gutter")).toContain('disabled=""');

    const twoColumns = render({ ...frame, columns: 2 });
    expect(tagOf(twoColumns, "text-column-gutter")).not.toContain('disabled=""');
    // Everything else stays usable on an unlocked frame.
    expect(tagOf(twoColumns, "text-columns")).not.toContain('disabled=""');
    expect(tagOf(twoColumns, "text-vertical-align")).not.toContain('disabled=""');
  });

  it("disables every control on a locked frame instead of silently rejecting the edit", () => {
    const { frame } = selectBodyFrame();
    const markup = render({ ...frame, columns: 2 }, true);

    const testIds = [
      "text-columns",
      "text-column-gutter",
      "text-padding-top",
      "text-padding-right",
      "text-padding-bottom",
      "text-padding-left",
      "text-vertical-align",
    ];
    for (const testId of testIds) {
      expect(tagOf(markup, testId)).toContain("disabled");
    }
  });

  it("only treats text frames as layout targets", () => {
    const { frame } = selectBodyFrame();
    expect(supportsTextLayout(frame)).toBe(true);

    for (const object of [rect(), imageFrame()] as PageObject[]) {
      expect(supportsTextLayout(object)).toBe(false);
    }
  });
});

describe("text layout command builders (#189)", () => {
  it("builds one SetObjectStyle per control and nothing for a no-op", () => {
    const { pageId, frame } = selectBodyFrame();

    expect(columnsCommand(pageId, frame, 3)).toEqual({
      type: "SetObjectStyle",
      pageId,
      objectId: "body-frame",
      style: { columns: 3 },
    });
    // Already one column: no command, so a stray click adds no undo step.
    expect(columnsCommand(pageId, frame, 1)).toBeNull();
    // Clamped to the panel's 1–6 and rounded to the schema's integer.
    expect(columnsCommand(pageId, { ...frame, columns: 2 }, 0)?.style).toEqual({ columns: 1 });
    expect(columnsCommand(pageId, { ...frame, columns: 6 }, 9)).toBeNull();
    expect(columnsCommand(pageId, { ...frame, columns: 1 }, 8)?.style).toEqual({ columns: 6 });
    expect(columnsCommand(pageId, { ...frame, columns: 1 }, 2.6)?.style).toEqual({ columns: 3 });

    expect(columnGutterCommand(pageId, frame, 18)?.style).toEqual({ columnGutterPt: 18 });
    // The schema's default is 12 pt; re-entering it writes nothing.
    expect(columnGutterCommand(pageId, frame, 12)).toBeNull();
    expect(columnGutterCommand(pageId, frame, -4)?.style).toEqual({ columnGutterPt: 0 });
    expect(columnGutterCommand(pageId, frame, 1.234)?.style).toEqual({ columnGutterPt: 1.23 });

    // Padding is one side of the schema's `paddingPt` object; the other sides are copied through.
    expect(paddingCommand(pageId, frame, "top", 9)?.style).toEqual({
      paddingPt: { top: 9, right: 0, bottom: 0, left: 0 },
    });
    expect(paddingCommand(pageId, frame, "top", 0)).toBeNull();
    expect(
      paddingCommand(
        pageId,
        { ...frame, paddingPt: { top: 6, right: 2, bottom: 0, left: 1 } },
        "left",
        4,
      )?.style,
    ).toEqual({
      paddingPt: { top: 6, right: 2, bottom: 0, left: 4 },
    });
    expect(
      paddingCommand(
        pageId,
        { ...frame, paddingPt: { top: 0, right: 0, bottom: 0, left: 3 } },
        "left",
        -2,
      )?.style,
    ).toEqual({ paddingPt: { top: 0, right: 0, bottom: 0, left: 0 } });

    expect(verticalAlignCommand(pageId, frame, "middle")?.style).toEqual({
      verticalAlign: "middle",
    });
    // The schema default is `top`; re-picking it dispatches nothing.
    expect(verticalAlignCommand(pageId, frame, "top")).toBeNull();
  });

  it("applies each change once and one undo restores the identical document", () => {
    const { pageId, frame } = selectBodyFrame();
    const store = () => useDocumentStore.getState();
    expect(store().canUndo).toBe(false);

    const applied = (read: (frame: TextFrameObject) => unknown) =>
      read(textFrame(store().document, "body-frame"));

    const steps = [
      { command: columnsCommand(pageId, frame, 3), check: () => applied((f) => f.columns) },
      {
        command: columnGutterCommand(pageId, frame, 18),
        check: () => applied((f) => f.columnGutterPt),
      },
      {
        command: paddingCommand(pageId, frame, "bottom", 9),
        check: () => applied((f) => f.paddingPt.bottom),
      },
      {
        command: verticalAlignCommand(pageId, frame, "middle"),
        check: () => applied((f) => f.verticalAlign),
      },
    ];

    // The value each command must leave behind, in the order above.
    const expected = [3, 18, 9, "middle"];

    steps.forEach((step, index) => {
      expect(step.command).not.toBeNull();
      if (step.command === null) return;
      const before = JSON.stringify(store().document);

      store().executeCommand(step.command);
      expect(step.check()).toEqual(expected[index]);

      // Exactly one history entry: one undo lands on the pre-command document, key for key.
      store().undo();
      expect(JSON.stringify(store().document)).toBe(before);
      expect(store().canUndo).toBe(false);
    });
  });
});
