/**
 * Flip Horizontal / Flip Vertical as an editor command (#483, M8.6).
 *
 * `flip.ts` pins the geometry; this file pins the *command* side, which is what the menu dispatches:
 *
 *   - one `SetObjectStyle` per flippable object, naming the axis and nothing else;
 *   - the flag is toggled, so a second Flip returns the object to its unflipped state (and the
 *     toggle never writes the *other* axis);
 *   - a flip is a style, never geometry — `x`/`y`/`width`/`height` come out untouched;
 *   - through the real `DocumentStore`, execute-then-undo restores byte-identical document JSON,
 *     and redo restores the flipped JSON — the flip is one ordinary, reversible step;
 *   - `contextMenuAvailability.flip` offers the action exactly for the object kinds whose Zod
 *     schema carries `flipX`/`flipY` (shapes and image frames), and never for a locked selection.
 */
import {
  CommandError,
  DocumentStore,
  PageObjectSchema,
  parseDocument,
  type Document,
  type PageObject,
  type PageObjectInput,
} from "@opub/core";
import { describe, expect, it } from "vitest";

import { contextMenuAvailability } from "../../apps/web/src/selection/contextMenu.js";
import {
  canFlip,
  flipObjectsCommand,
  type FlipAxis,
} from "../../apps/web/src/selection/objectActions.js";

const PAGE_ID = "page-1";

// ---------------------------------------------------------------------------------------------
// Fixtures — every object is parsed from `PageObjectSchema`, so these are real document objects.
// ---------------------------------------------------------------------------------------------

function object(input: Record<string, unknown>): PageObject {
  return PageObjectSchema.parse({ x: 0, y: 0, ...input });
}

/** One object of each kind the schema knows, keyed by the kind a test asks for. */
function ofKind(kind: string, extra: Record<string, unknown> = {}): PageObject {
  const base = { id: kind, width: 100, height: 60, ...extra };
  switch (kind) {
    case "image":
      return object({ ...base, type: "image", assetId: "asset-logo" });
    case "text":
      return object({ ...base, type: "text", storyId: "story-1" });
    case "table":
      return object({
        ...base,
        type: "table",
        rows: 1,
        cols: 1,
        colWidthsPt: [100],
        rowHeightsPt: [60],
        cells: [[{ text: "" }]],
        borderColor: "#000000",
      });
    case "group":
      return object({ ...base, type: "group", children: [] });
    default:
      // A shape, named by its `shapeKind`: rect, ellipse, polygon, star, line, arrow.
      return object({ ...base, type: "shape", shapeKind: kind });
  }
}

function documentWith(objects: readonly PageObject[]): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "flip-doc",
    title: "Flip command",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: PAGE_ID, objects: objects as unknown as readonly PageObjectInput[] }],
  });
}

/** The document as it is written to `.opub`: field order and presence are part of the claim. */
function json(document: Document | null): string {
  return JSON.stringify(document);
}

function storeWith(objects: readonly PageObject[], clock?: () => number): DocumentStore {
  return new DocumentStore({
    initialDocument: documentWith(objects),
    // A moving clock keeps each flip out of its predecessor's coalescing window, so every step in
    // these tests is its own history entry — the coalescing rule has its own tests.
    ...(clock === undefined ? {} : { now: clock }),
  });
}

/** Executes the first flip command for the page — what one Flip action does to one object. */
function executeFirst(store: DocumentStore, axis: FlipAxis): void {
  const [command] = flipAll(store, axis);
  if (command === undefined) throw new Error(`flipObjectsCommand produced nothing for ${axis}`);
  store.execute(command);
}

/** Every flip command for the whole page, the way the menu would dispatch it. */
function flipAll(
  store: DocumentStore,
  axis: FlipAxis,
  pageId = PAGE_ID,
): ReturnType<typeof flipObjectsCommand> {
  const page = store.getDocument().pages.find((candidate) => candidate.id === pageId);
  return flipObjectsCommand(pageId, page?.objects ?? [], axis);
}

// ---------------------------------------------------------------------------------------------

describe("flipObjectsCommand", () => {
  it("emits one SetObjectStyle per flippable object, naming the axis and nothing else", () => {
    const rect = ofKind("rect");
    const photo = ofKind("image");
    const text = ofKind("text");

    const horizontal = flipObjectsCommand(PAGE_ID, [rect, photo, text], "horizontal");
    expect(horizontal).toEqual([
      { type: "SetObjectStyle", pageId: PAGE_ID, objectId: "rect", style: { flipX: true } },
      { type: "SetObjectStyle", pageId: PAGE_ID, objectId: "image", style: { flipX: true } },
    ]);
    // No text frame: the schema has no `flipX`, so `SetObjectStyle` would refuse the merge.
    expect(horizontal.map((command) => command.objectId)).not.toContain("text");

    expect(flipObjectsCommand(PAGE_ID, [rect], "vertical")).toEqual([
      { type: "SetObjectStyle", pageId: PAGE_ID, objectId: "rect", style: { flipY: true } },
    ]);
  });

  it("returns no commands for an empty selection or a selection it cannot flip", () => {
    expect(flipObjectsCommand(PAGE_ID, [], "horizontal")).toEqual([]);
    expect(
      flipObjectsCommand(PAGE_ID, [ofKind("text"), ofKind("table"), ofKind("group")], "horizontal"),
    ).toEqual([]);
  });

  it("targets the page it was given, so a multi-page document flips the right one", () => {
    const commands = flipObjectsCommand("page-2", [ofKind("rect")], "vertical");
    expect(commands.map((command) => command.pageId)).toEqual(["page-2"]);
  });
});

describe("the flip flag is toggled, not set", () => {
  it("writes true once, false on the second flip, and true again on the third", () => {
    let time = 0;
    const store = storeWith([ofKind("rect")], () => (time += 10_000));

    executeFirst(store, "horizontal");
    expect(store.getDocument().pages[0]?.objects[0]?.type).toBe("shape");
    expect((store.getDocument().pages[0]?.objects[0] as { flipX?: boolean }).flipX).toBe(true);

    executeFirst(store, "horizontal");
    // The toggle writes `false` rather than deleting the field; the schema (and every renderer)
    // reads `false` exactly like an absent flag, so the object is unflipped again.
    expect((store.getDocument().pages[0]?.objects[0] as { flipX?: boolean }).flipX).toBe(false);
    expect(json(store.getDocument())).toContain('"flipX":false');

    executeFirst(store, "horizontal");
    expect((store.getDocument().pages[0]?.objects[0] as { flipX?: boolean }).flipX).toBe(true);
  });

  it("toggles an axis independently of the other one", () => {
    let time = 0;
    const store = storeWith([ofKind("image")], () => (time += 10_000));

    executeFirst(store, "horizontal");
    executeFirst(store, "vertical");
    const flipped = store.getDocument().pages[0]?.objects[0] as {
      flipX?: boolean;
      flipY?: boolean;
    };
    expect([flipped.flipX, flipped.flipY]).toEqual([true, true]);

    // Flipping horizontal again clears only horizontal; the vertical mirror survives.
    executeFirst(store, "horizontal");
    const mixed = store.getDocument().pages[0]?.objects[0] as {
      flipX?: boolean;
      flipY?: boolean;
    };
    expect([mixed.flipX, mixed.flipY]).toEqual([false, true]);
  });

  it("leaves geometry untouched: a flip is a style, not a transform of the frame", () => {
    const rect = ofKind("rect", { x: 40, y: 25, width: 120, height: 70 });
    let time = 0;
    const store = storeWith([rect], () => (time += 10_000));

    executeFirst(store, "horizontal");

    const after = store.getDocument().pages[0]?.objects[0] as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    expect([after.x, after.y, after.width, after.height]).toEqual([40, 25, 120, 70]);
  });
});

describe("execute-then-undo through the DocumentStore", () => {
  it("restores byte-identical document JSON for a single flip", () => {
    const store = storeWith([ofKind("rect", { x: 40, y: 25 })]);
    const before = json(store.getDocument());

    executeFirst(store, "horizontal");
    const flipped = json(store.getDocument());
    expect(flipped).not.toBe(before);
    expect(flipped).toContain('"flipX":true');

    const undone = store.undo();
    expect(json(undone)).toBe(before);
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(true);
  });

  it("is the identity over a whole selection, one undo step per object", () => {
    const objects = [
      ofKind("rect", { id: "rect", x: 10, y: 10 }),
      ofKind("image", { id: "photo", x: 200, y: 10 }),
      ofKind("polygon", { id: "tri", x: 10, y: 200 }),
      ofKind("star", { id: "star", x: 200, y: 200 }),
      ofKind("line", { id: "rule", x: 10, y: 400, height: 0 }),
    ];
    let time = 0;
    const store = storeWith(objects, () => (time += 10_000));
    const before = json(store.getDocument());

    const commands = flipAll(store, "vertical");
    expect(commands).toHaveLength(objects.length);
    for (const command of commands) store.execute(command);
    // Distinct objects never coalesce: each flip is its own undo entry.
    expect(store.historySize).toBe(objects.length);

    const flippedJson = json(store.getDocument());
    for (const object of store.getDocument().pages[0]?.objects ?? []) {
      expect((object as { flipY?: boolean }).flipY).toBe(true);
    }

    // Undo them all, newest first, and the document is byte-identical to before the selection flip.
    while (store.canUndo) store.undo();
    expect(json(store.getDocument())).toBe(before);

    // Redo puts every mirror back.
    while (store.canRedo) store.redo();
    expect(json(store.getDocument())).toBe(flippedJson);
  });

  it("refuses a flip on a locked shape — which is why the menu gate exists", () => {
    const locked = ofKind("rect", { locked: true });
    const store = storeWith([locked]);

    const [command] = flipAll(store, "horizontal");
    expect(command).toBeDefined();
    let error: unknown;
    try {
      store.execute(command as NonNullable<typeof command>);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CommandError);
    expect((error as CommandError).code).toBe("object-locked");
    // A refused command leaves the document and the history exactly as they were.
    expect(store.historySize).toBe(0);
    expect(json(store.getDocument())).toBe(json(documentWith([locked])));
  });
});

describe("canFlip", () => {
  it("is true exactly for the kinds whose schema carries the flip flags", () => {
    for (const kind of ["image", "rect", "ellipse", "polygon", "star", "line"]) {
      expect(canFlip(ofKind(kind)), kind).toBe(true);
    }
    for (const kind of ["text", "table", "group"]) {
      expect(canFlip(ofKind(kind)), kind).toBe(false);
    }
  });
});

describe("contextMenuAvailability.flip", () => {
  /** Flip enablement for a one-object selection on a page holding that object. */
  function flipFor(object: PageObject): boolean {
    return contextMenuAvailability([object], [object]).flip;
  }

  it("is off with nothing selected", () => {
    expect(contextMenuAvailability([], []).flip).toBe(false);
  });

  it("is on for every shape kind and for an image frame", () => {
    for (const kind of ["rect", "ellipse", "polygon", "star", "line", "arrow"]) {
      expect(flipFor(ofKind(kind, { id: `shape-${kind}` })), kind).toBe(true);
    }
    expect(flipFor(ofKind("image"))).toBe(true);
  });

  it("is off for a text frame, a table and a group — the schema has no flags for them", () => {
    for (const kind of ["text", "table", "group"]) {
      expect(flipFor(ofKind(kind)), kind).toBe(false);
    }
  });

  it("is on when a flippable object shares the selection with a text frame", () => {
    const text = ofKind("text");
    const shape = ofKind("rect", { id: "rect" });
    expect(contextMenuAvailability([text, shape], [text, shape]).flip).toBe(true);
    // …and off when the selection holds only kinds that cannot flip.
    expect(contextMenuAvailability([text], [text]).flip).toBe(false);
  });

  it("is off for a locked shape and for a shape inside a locked group", () => {
    const locked = ofKind("rect", { locked: true });
    expect(contextMenuAvailability([locked], [locked]).flip).toBe(false);

    const child = ofKind("rect", { id: "child" });
    const group = object({
      id: "group",
      type: "group",
      width: 100,
      height: 100,
      children: [child],
      locked: true,
    });
    expect(contextMenuAvailability([child], [group]).flip).toBe(false);
  });
});
