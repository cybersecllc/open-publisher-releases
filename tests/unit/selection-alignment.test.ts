/**
 * Align / distribute / centre-on-page geometry (#202).
 *
 * These tests pin the numbers a click produces, not the DOM: the deltas, the one `MoveObjects`
 * command they become, and — through the real zustand store — that applying it and undoing is the
 * identity. No Playwright run is involved; the Inspector row is covered by its test ids.
 */
import { DocumentSchema, type Document, type PageObject, type PageSetup } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import { resetEditingForTests } from "../../apps/web/src/editing/editor.js";
import {
  alignDeltas,
  alignmentCommand,
  alignmentDeltas,
  centerOnPageDeltas,
  distributeDeltas,
  pageMarginBox,
  pageTrimBox,
} from "../../apps/web/src/selection/alignment.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

function rect(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  extra: Partial<PageObject> = {},
): PageObject {
  return { id, type: "shape", shapeKind: "rect", x, y, width, height, ...extra } as PageObject;
}

function letterSetup(): PageSetup {
  return {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  };
}

function trimSetup(): PageSetup {
  return {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  };
}

describe("align to the selection bounding box (2+ objects)", () => {
  const setup = trimSetup();
  // Union of the pair: x 10..260, y 10..70; centres x 135, y 40.
  const objects = [rect("a", 10, 10, 100, 50), rect("b", 200, 30, 60, 40)];

  it("aligns left edges to the union's left, moving only what is off it", () => {
    expect(alignDeltas(objects, "align-left", setup)).toEqual([{ id: "b", dx: -190, dy: 0 }]);
  });

  it("aligns right edges, horizontal centres, and both vertical variants", () => {
    expect(alignDeltas(objects, "align-right", setup)).toEqual([{ id: "a", dx: 150, dy: 0 }]);
    expect(alignDeltas(objects, "align-h-center", setup)).toEqual([
      { id: "a", dx: 75, dy: 0 },
      { id: "b", dx: -95, dy: 0 },
    ]);
    expect(alignDeltas(objects, "align-top", setup)).toEqual([{ id: "b", dx: 0, dy: -20 }]);
    expect(alignDeltas(objects, "align-bottom", setup)).toEqual([{ id: "a", dx: 0, dy: 10 }]);
    expect(alignDeltas(objects, "align-v-middle", setup)).toEqual([
      { id: "a", dx: 0, dy: 5 },
      { id: "b", dx: 0, dy: -10 },
    ]);
  });

  it("aligns a rotated frame by the bounds a user sees, not its raw width", () => {
    // A 200×100 box rotated 90° occupies a 100×200 footprint centred on (200, 150):
    // bounds x 150..250, y 50..250.
    const rotated = rect("rot", 100, 100, 200, 100, { rotationDeg: 90 });
    const other = rect("plain", 0, 0, 20, 20);
    expect(alignDeltas([rotated, other], "align-right", setup)).toEqual([
      { id: "plain", dx: 230, dy: 0 },
    ]);
    expect(alignDeltas([rotated, other], "align-top", setup)).toEqual([
      { id: "rot", dx: 0, dy: -50 },
    ]);
  });
});

describe("align a single object to the page box", () => {
  it("uses the trim box when the page has no margins", () => {
    const setup = trimSetup();
    const object = rect("solo", 100, 100, 100, 50);
    expect(alignDeltas([object], "align-left", setup)).toEqual([{ id: "solo", dx: -100, dy: 0 }]);
    expect(alignDeltas([object], "align-right", setup)).toEqual([{ id: "solo", dx: 412, dy: 0 }]);
    expect(alignDeltas([object], "align-h-center", setup)).toEqual([
      { id: "solo", dx: 156, dy: 0 },
    ]);
    expect(alignDeltas([object], "align-top", setup)).toEqual([{ id: "solo", dx: 0, dy: -100 }]);
    expect(alignDeltas([object], "align-bottom", setup)).toEqual([{ id: "solo", dx: 0, dy: 642 }]);
    expect(alignDeltas([object], "align-v-middle", setup)).toEqual([
      { id: "solo", dx: 0, dy: 271 },
    ]);
  });

  it("uses the margin box inside the trim box when margins exist", () => {
    const setup = letterSetup();
    // Margin box: x 54..558 (612 − 54 − 54), y 54..738.
    expect(pageMarginBox(setup)).toEqual({ x: 54, y: 54, width: 504, height: 684 });
    const object = rect("solo", 100, 100, 100, 50);
    expect(alignDeltas([object], "align-left", setup)).toEqual([{ id: "solo", dx: -46, dy: 0 }]);
    expect(alignDeltas([object], "align-right", setup)).toEqual([{ id: "solo", dx: 358, dy: 0 }]);
    expect(alignDeltas([object], "align-bottom", setup)).toEqual([{ id: "solo", dx: 0, dy: 588 }]);
  });

  it("mirrors inside/outside margins on a facing verso page", () => {
    const setup: PageSetup = {
      ...letterSetup(),
      facingPages: true,
      margins: { top: 54, bottom: 54, inside: 36, outside: 72 },
    };
    expect(pageMarginBox(setup, 0)).toEqual({ x: 36, y: 54, width: 504, height: 684 });
    expect(pageMarginBox(setup, 1)).toEqual({ x: 72, y: 54, width: 504, height: 684 });
  });

  it("returns no deltas for an empty selection", () => {
    expect(alignDeltas([], "align-left", trimSetup())).toEqual([]);
    expect(alignmentCommand("pg", [], "align-left", trimSetup())).toBeNull();
  });
});

describe("distribute with equal gaps (3+ objects)", () => {
  const setup = trimSetup();
  // Sorted by leading edge the input is a, c, b. Span 340, occupied 120, so each gap is 110.
  const objects = [rect("a", 0, 0, 50, 10), rect("b", 300, 0, 40, 10), rect("c", 100, 0, 30, 10)];

  it("equalises horizontal gaps and pins the outer two", () => {
    expect(distributeDeltas(objects, "x")).toEqual([{ id: "c", dx: 60, dy: 0 }]);
  });

  it("equalises vertical gaps and pins the outer two", () => {
    const vertical = [
      rect("a", 0, 0, 10, 10),
      rect("b", 0, 300, 10, 10),
      rect("c", 0, 100, 10, 30),
    ];
    // Span 310, occupied 50, gap 130: c's top moves from 100 to 10 + 130 = 140.
    expect(distributeDeltas(vertical, "y")).toEqual([{ id: "c", dx: 0, dy: 40 }]);
  });

  it("leaves fewer than three objects alone", () => {
    expect(distributeDeltas(objects.slice(0, 2), "x")).toEqual([]);
    expect(alignmentCommand("pg", objects.slice(0, 2), "distribute-h", setup)).toBeNull();
  });

  it("reports gaps that repeat exactly after the command", () => {
    const command = alignmentCommand("pg", objects, "distribute-h", setup);
    expect(command).not.toBeNull();
    const moved = new Map(
      (command as { objects: { id: string; x: number }[] }).objects.map((o) => [o.id, o.x]),
    );
    const ordered = objects
      .map((object) => ({ x: moved.get(object.id) ?? object.x, width: object.width }))
      .sort((a, b) => a.x - b.x);
    expect(ordered[1]!.x - (ordered[0]!.x + ordered[0]!.width)).toBeCloseTo(
      ordered[2]!.x - (ordered[1]!.x + ordered[1]!.width),
      9,
    );
    expect(moved.has("a")).toBe(false);
    expect(moved.has("b")).toBe(false);
  });

  it("skips locked objects entirely, so they neither move nor take a gap", () => {
    const locked = rect("locked", 120, 0, 50, 10, { locked: true });
    const four = [
      rect("a", 0, 0, 50, 10),
      locked,
      rect("c", 150, 0, 30, 10),
      rect("d", 300, 0, 40, 10),
    ];
    // Movable (a, c, d): span 340, occupied 120, gap 110 → c's left goes 50 + 110 = 160.
    expect(distributeDeltas(four, "x")).toEqual([{ id: "c", dx: 10, dy: 0 }]);
  });
});

describe("centre on page", () => {
  const setup = trimSetup();

  it("puts each object's bounding-box centre on the trim centre", () => {
    expect(pageTrimBox(setup)).toEqual({ x: 0, y: 0, width: 612, height: 792 });
    const objects = [rect("a", 10, 10, 100, 50), rect("b", 300, 400, 40, 20)];
    // Centres 60,35 → 306,396 and 320,410 → 306,396.
    expect(centerOnPageDeltas(objects, "x", setup)).toEqual([
      { id: "a", dx: 246, dy: 0 },
      { id: "b", dx: -14, dy: 0 },
    ]);
    expect(centerOnPageDeltas(objects, "y", setup)).toEqual([
      { id: "a", dx: 0, dy: 361 },
      { id: "b", dx: 0, dy: -14 },
    ]);
  });

  it("ignores margins: a full-bleed object centres on the sheet", () => {
    expect(centerOnPageDeltas([rect("solo", 0, 0, 200, 100)], "x", letterSetup())).toEqual([
      { id: "solo", dx: 206, dy: 0 },
    ]);
  });
});

describe("one typed command per action", () => {
  it("builds a single MoveObjects with new absolute positions", () => {
    const setup = trimSetup();
    const objects = [rect("a", 10, 10, 100, 50), rect("b", 200, 30, 60, 40)];
    expect(alignmentCommand("pg-1", objects, "align-top", setup)).toEqual({
      type: "MoveObjects",
      pageId: "pg-1",
      objects: [{ id: "b", x: 200, y: 10 }],
    });
    expect(alignmentDeltas(objects, "distribute-v", setup)).toEqual([]);
  });

  it("keeps locked objects out of the payload so the command is not refused", () => {
    const setup = trimSetup();
    const objects = [
      rect("a", 10, 10, 100, 50),
      rect("locked", 500, 10, 20, 20, { locked: true }),
      rect("c", 200, 30, 60, 40),
    ];
    const command = alignmentCommand("pg-1", objects, "align-left", setup);
    expect(command).toEqual({
      type: "MoveObjects",
      pageId: "pg-1",
      objects: [{ id: "c", x: 10, y: 30 }],
    });
    expect(distributeDeltas(objects, "x")).toEqual([]);
  });
});

function buildDocument(): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "doc-align",
    title: "Align fixture",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [
      {
        id: "pg-0",
        objects: [rect("a", 0, 0, 50, 10), rect("b", 300, 20, 40, 10), rect("c", 100, 40, 30, 10)],
      },
    ],
  });
}

describe("apply then undo through the real store is the identity", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildDocument());
  });

  it("moves every object with one command and one undo restores the document", () => {
    const store = useDocumentStore.getState();
    store.setSelection(["a", "b", "c"]);
    const before = JSON.parse(JSON.stringify(useDocumentStore.getState().document)) as Document;
    const page = useDocumentStore.getState().document.pages[0]!;

    const command = alignmentCommand("pg-0", page.objects, "distribute-h", letterSetup(), 0);
    expect(command).not.toBeNull();
    useDocumentStore.getState().executeCommand(command!);

    const after = useDocumentStore.getState();
    expect(after.canUndo).toBe(true);
    const xs = after.document.pages[0]!.objects.map((object) => object.x);
    // Span 0..340, occupied 120, so each gap is 110: c sits at 50 + 110 = 160.
    expect(xs).toEqual([0, 300, 160]);

    after.undo();
    const undone = useDocumentStore.getState();
    expect(undone.document).toEqual(before);
    expect(undone.canUndo).toBe(false);
  });

  it("applies a single-object align to the page margin box and undoes it in one step", () => {
    const store = useDocumentStore.getState();
    store.setSelection(["a"]);
    const before = JSON.parse(JSON.stringify(useDocumentStore.getState().document)) as Document;
    const page = useDocumentStore.getState().document.pages[0]!;
    const selected = page.objects.filter((object) => object.id === "a");

    useDocumentStore
      .getState()
      .executeCommand(alignmentCommand("pg-0", selected, "align-left", letterSetup(), 0)!);

    // One object aligns to the page, not to itself: the margin box's left edge is 54 pt.
    expect(useDocumentStore.getState().document.pages[0]!.objects[0]!.x).toBe(54);
    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document).toEqual(before);
  });
});
