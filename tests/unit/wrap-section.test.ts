import { exclusionRects } from "@opub/layout";
import type { SetObjectStyle, ShapeObject } from "@opub/core";
import { describe, expect, it } from "vitest";

import { wrapMarginCommand, wrapModeCommand } from "../../apps/web/src/components/WrapSection.js";
import { wrapExclusionBox } from "../../apps/web/src/selection/wrapOutline.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** The starter document's 64 × 6 pt accent rule, reset onto the shared store. */
function starterRule(): { pageId: string; rule: ShapeObject; before: string } {
  useDocumentStore.getState().setDocument(createStarterDocument());
  const document = useDocumentStore.getState().document;
  const rule = document.pages[0]!.objects.find((candidate) => candidate.id === "accent-rule");
  if (rule === undefined || rule.type !== "shape") throw new Error("accent-rule is not a shape");
  return { pageId: document.pages[0]!.id, rule, before: JSON.stringify(document) };
}

/** A standalone rect whose wrap fields the tests can set without touching the store. */
function wrappedShape(wrap: ShapeObject["wrap"], visible = true): ShapeObject {
  return {
    id: "rect-1",
    type: "shape",
    shapeKind: "rect",
    x: 100,
    y: 120,
    width: 80,
    height: 40,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible,
    wrap,
    fillColor: "#ffffff",
    strokeWidthPt: 0,
    shadow: null,
  };
}

function wrapOf(command: SetObjectStyle | null): { mode: string; marginPt: number } {
  if (command === null) throw new Error("expected a command");
  const style = command.style as { wrap?: { mode: string; marginPt: number } };
  if (style.wrap === undefined) throw new Error("expected the wrap field");
  return style.wrap;
}

describe("wrap controls edit exactly two schema fields through one command (#188)", () => {
  it("sets the mode, keeping the margin, and undo is the identity", () => {
    const { pageId, rule, before } = starterRule();
    const command = wrapModeCommand(pageId, rule, "bounding-box");
    expect(wrapOf(command)).toEqual({ mode: "bounding-box", marginPt: rule.wrap.marginPt });

    useDocumentStore.getState().executeCommand(command!);
    const after = useDocumentStore
      .getState()
      .document.pages[0]!.objects.find((candidate) => candidate.id === "accent-rule");
    expect(after!.wrap).toEqual({ mode: "bounding-box", marginPt: 6 });

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);

    useDocumentStore.getState().redo();
    const redone = useDocumentStore
      .getState()
      .document.pages[0]!.objects.find((candidate) => candidate.id === "accent-rule");
    expect(redone!.wrap.mode).toBe("bounding-box");
  });

  it("is null when the mode already matches, so no empty undo step is pushed", () => {
    const { pageId, rule } = starterRule();
    expect(wrapModeCommand(pageId, rule, "none")).toBeNull();
  });

  it("normalises the margin and carries the current mode", () => {
    const { pageId, rule, before } = starterRule();
    const command = wrapMarginCommand(pageId, rule, 12.345);
    expect(wrapOf(command)).toEqual({ mode: "none", marginPt: 12.35 });

    useDocumentStore.getState().executeCommand(command!);
    const after = useDocumentStore
      .getState()
      .document.pages[0]!.objects.find((candidate) => candidate.id === "accent-rule");
    expect(after!.wrap.marginPt).toBe(12.35);
    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("never emits a negative margin, which the schema would reject", () => {
    const { pageId, rule } = starterRule();
    const command = wrapMarginCommand(pageId, rule, -4);
    if (command !== null) expect(wrapOf(command).marginPt).toBeGreaterThanOrEqual(0);
  });
});

describe("the canvas exclusion rect is the engine's own rect (#188)", () => {
  it("agrees with @opub/layout exclusionRects for an axis-aligned object", () => {
    const object = wrappedShape({ mode: "bounding-box", marginPt: 12 });
    const pageSetup = createStarterDocument().pageSetup;
    const [engine] = exclusionRects([object], pageSetup);
    const canvas = wrapExclusionBox(object);
    expect(engine).toBeDefined();
    expect(canvas).not.toBeNull();
    expect(canvas!.x).toBeCloseTo(engine!.x, 1);
    expect(canvas!.y).toBeCloseTo(engine!.y, 1);
    expect(canvas!.width).toBeCloseTo(engine!.width, 1);
    expect(canvas!.height).toBeCloseTo(engine!.height, 1);
  });

  it("agrees with the engine for a rotated object (rotated bounds, then margin)", () => {
    const object: ShapeObject = {
      ...wrappedShape({ mode: "top-and-bottom", marginPt: 6 }),
      rotationDeg: 30,
    };
    const pageSetup = createStarterDocument().pageSetup;
    const [engine] = exclusionRects([object], pageSetup);
    const canvas = wrapExclusionBox(object);
    expect(canvas).not.toBeNull();
    expect(canvas!.x).toBeCloseTo(engine!.x, 1);
    expect(canvas!.width).toBeCloseTo(engine!.width, 1);
  });

  it("reserves nothing for mode none or a hidden object", () => {
    expect(wrapExclusionBox(wrappedShape({ mode: "none", marginPt: 12 }))).toBeNull();
    expect(
      wrapExclusionBox(wrappedShape({ mode: "bounding-box", marginPt: 12 }, false)),
    ).toBeNull();
  });
});
