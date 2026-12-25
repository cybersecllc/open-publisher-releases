/**
 * The Inspector's appearance controls (#187): one command, one undo step.
 *
 * The panel's contract is its command builders — each a pure `SetObjectStyle` addressed to the
 * object's real page, carrying only the fields that change. This test exercises them through the
 * web document store and reads the undo identity back: a single `store.undo()` must restore the
 * document that existed before the command, deep-equal and key-for-key. Markup is asserted
 * separately (which controls the panel mounts for which object type), never used as a proxy for the
 * edit.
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
  AppearanceInspector,
  cornerRadiusCommand,
  maskShapeCommand,
  opacityCommand,
  strokeClearCommand,
  strokeColourCommand,
  strokeDashCommand,
  strokeDashModeOf,
  strokeWidthCommand,
} from "../../apps/web/src/components/AppearanceInspector.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** The starter document's 64 × 6 pt accent rule: a rect with no stroke and no corner radius. */
function starterRule(): { pageId: string; rule: ShapeObject; before: string } {
  useDocumentStore.getState().setDocument(createStarterDocument());
  const document = useDocumentStore.getState().document;
  const page = document.pages[0]!;
  return {
    pageId: page.id,
    rule: shape(document, "accent-rule"),
    before: JSON.stringify(document),
  };
}

function shape(document: Document, id: string): ShapeObject {
  const object = document.pages[0]!.objects.find((candidate) => candidate.id === id);
  if (object === undefined || object.type !== "shape") throw new Error(`${id} is not a shape`);
  return object;
}

/** A synthetic object of `object`: the markup tests only care about type-dependent control sets. */
function render(object: PageObject, locked = false): string {
  return renderToStaticMarkup(
    createElement(AppearanceInspector, { object: object as ShapeObject, pageId: "p1", locked }),
  );
}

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
  // Defaulted by the #223 schema; a typed fixture must carry it.
  shadow: null,
});

const textFrame = (): TextFrameObject => ({
  id: "frame-1",
  type: "text",
  x: 0,
  y: 0,
  width: 120,
  height: 40,
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  storyId: "story-1",
  paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
  columns: 1,
  columnGutterPt: 12,
  verticalAlign: "top",
  strokeWidthPt: 0,
  // Defaulted by the #223 schema; a typed fixture must carry it.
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
  // Defaulted by the #223 schema; a typed fixture must carry it.
  shadow: null,
  // Defaulted by the #211 schema; a typed fixture must carry it.
  maskShape: "none",
});

describe("AppearanceInspector markup (#187)", () => {
  it("offers stroke, dash, opacity and corner radius for a rect shape", () => {
    const markup = render(rect());
    expect(markup).toContain('data-testid="inspector-appearance"');
    expect(markup).toContain("<legend");
    expect(markup).toContain('data-testid="stroke-colour"');
    expect(markup).toContain('data-testid="stroke-none"');
    expect(markup).toContain('data-testid="stroke-width"');
    expect(markup).toContain('data-testid="stroke-dash"');
    expect(markup).toContain('data-testid="object-opacity"');
    expect(markup).toContain('data-testid="object-opacity-value"');
    expect(markup).toContain('data-testid="corner-radius"');
    expect(markup).toContain("100%");
    // Nothing is locked, so no control carries the `disabled` attribute.
    expect(markup).not.toMatch(/ disabled=""/);
  });

  it("hides corner radius for a text frame and dash for anything but a shape", () => {
    const markup = render(textFrame());
    expect(markup).toContain('data-testid="stroke-colour"');
    expect(markup).toContain('data-testid="object-opacity"');
    // The schema has no `cornerRadiusPt` on a text frame and no `strokeDash` outside shapes.
    expect(markup).not.toContain('data-testid="corner-radius"');
    expect(markup).not.toContain('data-testid="stroke-dash"');
  });

  it("offers corner radius on an image frame but never dash", () => {
    const markup = render(imageFrame());
    expect(markup).toContain('data-testid="corner-radius"');
    expect(markup).not.toContain('data-testid="stroke-dash"');
  });

  it("offers all three mask shapes on an image frame and none on a text frame", () => {
    const markup = render(imageFrame());
    expect(markup).toContain('data-testid="mask-shape"');
    expect(markup).toContain('aria-label="Image mask shape"');
    for (const value of ["none", "circle", "rounded"]) {
      expect(markup).toContain(`value="${value}"`);
    }

    // A text frame has no `maskShape` in the schema, so the control is not mounted at all.
    expect(render(textFrame())).not.toContain('data-testid="mask-shape"');
    expect(render(rect())).not.toContain('data-testid="mask-shape"');
  });

  it("disables corner radius behind a circle mask, which sets its own radius", () => {
    const markup = render({ ...imageFrame(), maskShape: "circle" });
    const tag = markup.slice(markup.indexOf('data-testid="corner-radius"'));
    expect(tag.slice(0, tag.indexOf(">"))).toContain('disabled=""');
    // The mask picker itself stays usable.
    const maskTag = markup.slice(markup.indexOf('data-testid="mask-shape"'));
    expect(maskTag.slice(0, maskTag.indexOf(">"))).not.toContain('disabled=""');
  });

  it("hides corner radius from a line, which has no area to round", () => {
    const markup = render({ ...rect(), shapeKind: "line" });
    expect(markup).toContain('data-testid="stroke-width"');
    expect(markup).not.toContain('data-testid="corner-radius"');
  });

  it("disables every control on a locked object instead of silently rejecting the edit", () => {
    const markup = render(rect(), true);
    for (const testId of ["stroke-colour", "stroke-none", "stroke-width", "stroke-dash"]) {
      const tag = markup.slice(markup.indexOf(`data-testid="${testId}"`));
      expect(tag.slice(0, tag.indexOf(">"))).toContain("disabled");
    }
  });

  it("disables the mask picker on a locked image frame", () => {
    const markup = render(imageFrame(), true);
    const tag = markup.slice(markup.indexOf('data-testid="mask-shape"'));
    expect(tag.slice(0, tag.indexOf(">"))).toContain('disabled=""');
  });
});

describe("appearance command builders (#187)", () => {
  it("builds one SetObjectStyle per control and nothing for a no-op", () => {
    const { pageId, rule } = starterRule();

    expect(strokeWidthCommand(pageId, rule, 2)).toEqual({
      type: "SetObjectStyle",
      pageId,
      objectId: "accent-rule",
      style: { strokeWidthPt: 2 },
    });
    // Already 0 pt: no command, so a stray click adds no undo step.
    expect(strokeWidthCommand(pageId, rule, 0)).toBeNull();
    // Clamped and rounded through the quick-format bar's normaliser, never a second copy.
    expect(strokeWidthCommand(pageId, { ...rule, strokeWidthPt: 2 }, -4)?.style).toEqual({
      strokeWidthPt: 0,
    });
    expect(strokeWidthCommand(pageId, rule, 1.234)?.style).toEqual({ strokeWidthPt: 1.23 });

    expect(opacityCommand(pageId, rule, 40)?.style).toEqual({ opacity: 0.4 });
    expect(opacityCommand(pageId, rule, 100)).toBeNull();
    expect(opacityCommand(pageId, { ...rule, opacity: 0.5 }, 140)?.style).toEqual({ opacity: 1 });

    expect(cornerRadiusCommand(pageId, rule, 6)?.style).toEqual({ cornerRadiusPt: 6 });
    expect(cornerRadiusCommand(pageId, rule, 0)).toBeNull();

    // A colour on a zero-width stroke brings the default 1 pt width in the same command.
    expect(strokeColourCommand(pageId, rule, "#ff0000")).toEqual({
      type: "SetObjectStyle",
      pageId,
      objectId: "accent-rule",
      style: { strokeColor: "#ff0000", strokeWidthPt: 1 },
    });
    // Already cleared: nothing to undo.
    expect(strokeClearCommand(pageId, rule)).toBeNull();

    expect(strokeDashCommand(pageId, rule, "dashed")?.style).toEqual({ strokeDash: [4, 2] });
    expect(strokeDashCommand(pageId, rule, "solid")).toBeNull();
    expect(strokeDashCommand(pageId, rule, "custom")).toBeNull();
  });

  it("reads the stored dash back as the preset it matches", () => {
    const { rule } = starterRule();
    expect(strokeDashModeOf(rule)).toBe("solid");
    expect(strokeDashModeOf({ ...rule, strokeDash: [] })).toBe("solid");
    expect(strokeDashModeOf({ ...rule, strokeDash: [4, 2] })).toBe("dashed");
    expect(strokeDashModeOf({ ...rule, strokeDash: [1, 2] })).toBe("dotted");
    // A page-border template's own pattern stays recognisable rather than being rewritten.
    expect(strokeDashModeOf({ ...rule, strokeDash: [3, 3] })).toBe("custom");
  });

  it("applies once and one undo restores the identical document", () => {
    const { pageId, rule } = starterRule();
    const store = () => useDocumentStore.getState();
    expect(store().canUndo).toBe(false);

    const applied = (read: (shape: ShapeObject) => unknown) =>
      read(shape(store().document, "accent-rule"));

    const steps = [
      {
        command: strokeWidthCommand(pageId, rule, 2.5),
        check: () => applied((s) => s.strokeWidthPt),
      },
      {
        command: strokeColourCommand(pageId, rule, "#ff0000"),
        check: () => applied((s) => s.strokeColor),
      },
      {
        command: strokeDashCommand(pageId, rule, "dashed"),
        check: () => applied((s) => s.strokeDash),
      },
      { command: opacityCommand(pageId, rule, 55), check: () => applied((s) => s.opacity) },
      {
        command: cornerRadiusCommand(pageId, rule, 4),
        check: () => applied((s) => s.cornerRadiusPt),
      },
    ];

    // The value each command must leave behind, in the order above.
    const expected = [2.5, "#ff0000", [4, 2], 0.55, 4];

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

  it("builds one SetObjectStyle for a mask change and nothing for a no-op", () => {
    const image = imageFrame();
    expect(maskShapeCommand("p1", image, "circle")).toEqual({
      type: "SetObjectStyle",
      pageId: "p1",
      objectId: "image-1",
      style: { maskShape: "circle" },
    });
    // Already `none` (the schema default): no command, so re-picking adds no undo step.
    expect(maskShapeCommand("p1", image, "none")).toBeNull();
    expect(maskShapeCommand("p1", { ...image, maskShape: "circle" }, "circle")).toBeNull();
  });

  it("applies a mask once and one undo restores the identical document", () => {
    const starter = createStarterDocument();
    const page = starter.pages[0]!;
    const image = imageFrame();
    // `setDocument` adopts a document without inventing a CommandStore edit; the mask change below
    // is the only history entry.
    useDocumentStore.getState().setDocument({
      ...starter,
      pages: [{ ...page, objects: [...page.objects, image] }, ...starter.pages.slice(1)],
    });

    const store = () => useDocumentStore.getState();
    const applied = () => {
      const found = store().document.pages[0]!.objects.find((object) => object.id === image.id);
      if (found === undefined || found.type !== "image") throw new Error("image frame is gone");
      return found.maskShape;
    };
    const before = JSON.stringify(store().document);
    expect(store().canUndo).toBe(false);

    const command = maskShapeCommand(page.id, image, "circle");
    expect(command).not.toBeNull();
    if (command === null) return;

    store().executeCommand(command);
    expect(applied()).toBe("circle");

    // Exactly one history entry: one undo lands on the pre-command document, key for key.
    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
    expect(store().canUndo).toBe(false);
  });

  it("writes a text frame's stroke through the same command shape", () => {
    const { pageId } = starterRule();
    const store = () => useDocumentStore.getState();
    const frame = store().document.pages[0]!.objects.find(
      (object): object is TextFrameObject => object.type === "text",
    )!;
    const before = JSON.stringify(store().document);

    const command = strokeColourCommand(pageId, frame, "#00ff00");
    expect(command?.style).toEqual({ strokeColor: "#00ff00", strokeWidthPt: 1 });
    if (command === null) return;

    store().executeCommand(command);
    const applied = store().document.pages[0]!.objects.find(
      (object): object is TextFrameObject => object.type === "text",
    )!;
    expect(applied.strokeColor).toBe("#00ff00");
    expect(applied.strokeWidthPt).toBe(1);

    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
  });
});
