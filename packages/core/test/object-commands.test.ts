/**
 * Object creation, z-order, locking and grouping commands (issue #27).
 *
 * Every case goes through the real engine (`applyCommand` / `DocumentStore`), so the properties the
 * architecture asks for are asserted directly: forward + inverse Immer patches are valid, applying
 * the inverse restores the exact starting JSON, the resulting document satisfies
 * `validateDocument`, and locked objects refuse every geometry edit.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  CommandError,
  DocumentStore,
  parseDocument,
  validateDocument,
  type Command,
  type CommandErrorCode,
  type Document,
  type GroupObject,
  type PageObject,
  type ShapeObject,
} from "@opub/core";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Objects",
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

function shape(
  id: string,
  x: number,
  y: number,
  width = 100,
  height = 50,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, type: "shape", x, y, width, height, shapeKind: "rect", ...extra };
}

function objectsDoc(objects: Record<string, unknown>[]): Document {
  return baseDoc({ pages: [{ id: "page-1", objects }] });
}

/** Four stacked rectangles, bottom (a) to top (d), with distinct geometry. */
function stackDoc(): Document {
  return objectsDoc([
    shape("a", 10, 10),
    shape("b", 200, 100),
    shape("c", 400, 200),
    shape("d", 50, 400, 40, 40),
  ]);
}

function ids(doc: Document): string[] {
  return doc.pages[0]!.objects.map((object) => object.id);
}

function objectById(doc: Document, id: string): PageObject {
  const object = doc.pages[0]!.objects.find((candidate) => candidate.id === id);
  if (object === undefined) throw new Error(`no object ${id}`);
  return object;
}

function expectCommandError(code: CommandErrorCode, attempt: () => unknown): void {
  let thrown: unknown;
  try {
    attempt();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `expected a CommandError with code "${code}"`).toBeInstanceOf(CommandError);
  expect((thrown as CommandError).code).toBe(code);
}

/** Asserts the document is invariant-valid and that undo restores the exact starting JSON. */
function expectUndoIdentity(start: Document, command: Command): Document {
  const result = applyCommand(start, command);
  expect(validateDocument(result.document), JSON.stringify(command)).toEqual([]);
  expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  return result.document;
}

// ---------------------------------------------------------------------------------------------
// CreateObject
// ---------------------------------------------------------------------------------------------

describe("CreateObject", () => {
  it("creates every kind with sane defaults and an invariant-valid document", () => {
    const start = baseDoc();
    const kinds = ["rect", "ellipse", "line", "star", "text"] as const;
    for (const kind of kinds) {
      const document = expectUndoIdentity(start, {
        type: "CreateObject",
        pageId: "page-1",
        id: `obj-${kind}`,
        kind,
        x: 32,
        y: 64,
      });
      const object = objectById(document, `obj-${kind}`);
      expect(object.x).toBe(32);
      expect(object.y).toBe(64);
      if (kind === "line") {
        expect(object.width).toBe(180);
        expect(object.height).toBe(0);
      } else {
        expect(object.width).toBe(180);
        expect(object.height).toBe(120);
      }
      expect(object.locked).toBe(false);
      expect(object.visible).toBe(true);
      expect(object.rotationDeg).toBe(0);
    }
  });

  it("fills the kind-specific shape defaults", () => {
    const start = baseDoc();
    const rect = applyCommand(start, {
      type: "CreateObject",
      pageId: "page-1",
      id: "r",
      kind: "rect",
    }).document.pages[0]!.objects[0] as ShapeObject;
    expect(rect.type).toBe("shape");
    expect(rect.shapeKind).toBe("rect");
    expect(rect.fillColor).toBe("#cbd5e1");

    const star = applyCommand(start, {
      type: "CreateObject",
      pageId: "page-1",
      id: "s",
      kind: "star",
    }).document.pages[0]!.objects[0] as ShapeObject;
    expect(star.shapeKind).toBe("star");
    expect(star.starPoints).toBe(5);
    expect(star.starInnerRadiusRatio).toBe(0.5);

    const line = applyCommand(start, {
      type: "CreateObject",
      pageId: "page-1",
      id: "l",
      kind: "line",
    }).document.pages[0]!.objects[0] as ShapeObject;
    expect(line.strokeWidthPt).toBe(1);
    expect(line.fillColor).toBeNull();
  });

  it("creates an arrow as a zero-height line with a stroke and no fill", () => {
    const document = expectUndoIdentity(baseDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "arrow",
      kind: "arrow",
      x: 40,
      y: 80,
    });
    const arrow = objectById(document, "arrow");
    expect(arrow).toMatchObject({ x: 40, y: 80, width: 180, height: 0 });
    expect(arrow.type).toBe("shape");
    if (arrow.type !== "shape") return;
    expect(arrow.shapeKind).toBe("arrow");
    expect(arrow.fillColor).toBeNull();
    expect(arrow.strokeColor).toBe("#111827");
    expect(arrow.strokeWidthPt).toBe(1);
  });

  it("creates a polygon with six sides and a slate fill", () => {
    const document = expectUndoIdentity(baseDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "poly",
      kind: "polygon",
    });
    const polygon = objectById(document, "poly");
    expect(polygon).toMatchObject({ width: 180, height: 120 });
    expect(polygon.type).toBe("shape");
    if (polygon.type !== "shape") return;
    expect(polygon.shapeKind).toBe("polygon");
    expect(polygon.polygonSides).toBe(6);
    expect(polygon.fillColor).toBe("#cbd5e1");
    expect(polygon.strokeWidthPt).toBe(0);
  });

  it("creates a 3 × 3 table with a header row, consistent arrays and undo identity", () => {
    const document = expectUndoIdentity(baseDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "tbl",
      kind: "table",
      x: 72,
      y: 96,
    });
    const table = objectById(document, "tbl");
    expect(table).toMatchObject({ x: 72, y: 96, width: 180, height: 68 });
    expect(table.type).toBe("table");
    if (table.type !== "table") return;
    expect(table.rows).toBe(3);
    expect(table.cols).toBe(3);
    expect(table.colWidthsPt).toEqual([60, 60, 60]);
    // 24 pt header, then two equal body rows: (68 - 24) / 2.
    expect(table.rowHeightsPt).toEqual([24, 22, 22]);
    expect(table.cells).toHaveLength(3);
    for (const row of table.cells) expect(row).toHaveLength(3);
    expect(table.borderWidthPt).toBe(1);
    expect(table.headerRowFill).toBe("#e2e8f0");
  });

  it("keeps the table's column and row arrays in step with a custom box", () => {
    const document = applyCommand(baseDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "wide",
      kind: "table",
      width: 240,
      height: 108,
    }).document;
    const table = objectById(document, "wide");
    if (table.type !== "table") throw new Error("expected a table");
    expect(table.colWidthsPt).toEqual([80, 80, 80]);
    expect(table.rowHeightsPt).toEqual([24, 42, 42]);
    expect(validateDocument(document)).toEqual([]);

    // A table needs one point per column: 3 columns cannot share 2 pt.
    expectCommandError("invalid-geometry", () =>
      applyCommand(baseDoc(), {
        type: "CreateObject",
        pageId: "page-1",
        id: "tiny",
        kind: "table",
        width: 2,
      }),
    );
  });

  it("creates a text frame together with its story in one atomic step", () => {
    const document = expectUndoIdentity(baseDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "tf",
      kind: "text",
      text: "Hello",
      x: 10,
      y: 20,
    });
    const frame = document.pages[0]!.objects[0]!;
    expect(frame.type).toBe("text");
    const storyId = frame.type === "text" ? frame.storyId : "";
    expect(document.stories[storyId]?.paragraphs[0]?.runs[0]?.text).toBe("Hello");
  });

  it("creates an image frame only for an existing asset", () => {
    const asset = {
      id: "asset-1",
      filename: "logo.png",
      mimeType: "image/png",
      sha256: "a".repeat(64),
    };
    const start = baseDoc({ assets: { "asset-1": asset } });
    const document = expectUndoIdentity(start, {
      type: "CreateObject",
      pageId: "page-1",
      id: "img",
      kind: "image",
      assetId: "asset-1",
    });
    const frame = document.pages[0]!.objects[0]!;
    expect(frame.type).toBe("image");
    if (frame.type === "image") {
      expect(frame.assetId).toBe("asset-1");
      expect(frame.fit).toBe("contain");
      expect(frame.scale).toBe(1);
    }

    expectCommandError("missing-asset", () =>
      applyCommand(start, {
        type: "CreateObject",
        pageId: "page-1",
        id: "img-2",
        kind: "image",
      }),
    );
  });

  it("creates an image frame and declares its asset in one undoable step", () => {
    const asset = {
      id: "asset-new",
      filename: "photo.png",
      mimeType: "image/png" as const,
      sha256: "b".repeat(64),
    };
    const document = expectUndoIdentity(baseDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "img",
      kind: "image",
      asset,
    });
    expect(document.assets["asset-new"]).toEqual(asset);
    const frame = document.pages[0]!.objects[0]!;
    expect(frame.type).toBe("image");
    if (frame.type === "image") expect(frame.assetId).toBe("asset-new");

    // A blank id and no metadata is still refused: the frame must name a declared asset.
    expectCommandError("missing-asset", () =>
      applyCommand(baseDoc(), {
        type: "CreateObject",
        pageId: "page-1",
        id: "img-2",
        kind: "image",
      }),
    );
  });

  it("rejects duplicate ids, unknown kinds and impossible geometry without touching the doc", () => {
    const start = stackDoc();
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;
    expectCommandError("object-exists", () =>
      applyCommand(start, { type: "CreateObject", pageId: "page-1", id: "a", kind: "rect" }),
    );
    expectCommandError("invalid-command", () =>
      applyCommand(start, {
        type: "CreateObject",
        pageId: "page-1",
        id: "new",
        kind: "hexagon" as never,
      }),
    );
    expectCommandError("invalid-geometry", () =>
      applyCommand(start, {
        type: "CreateObject",
        pageId: "page-1",
        id: "new",
        kind: "rect",
        width: 0,
      }),
    );
    expect(start).toEqual(snapshot);
  });

  it("inserts at the requested index", () => {
    const document = applyCommand(stackDoc(), {
      type: "CreateObject",
      pageId: "page-1",
      id: "bottom",
      kind: "rect",
      index: 0,
    }).document;
    expect(ids(document)).toEqual(["bottom", "a", "b", "c", "d"]);
  });
});

// ---------------------------------------------------------------------------------------------
// DeleteObjects lock guard
// ---------------------------------------------------------------------------------------------

describe("DeleteObjects and locking", () => {
  it("refuses to delete a locked object", () => {
    const locked = objectsDoc([shape("a", 10, 10, 100, 50, { locked: true })]);
    expectCommandError("object-locked", () =>
      applyCommand(locked, { type: "DeleteObjects", pageId: "page-1", objectIds: ["a"] }),
    );
    expect(locked.pages[0]!.objects).toHaveLength(1);
  });

  it("SetObjectLocked toggles the flag, undoes exactly, and is one undo step per command", () => {
    const start = objectsDoc([shape("a", 10, 10)]);
    const locked = expectUndoIdentity(start, {
      type: "SetObjectLocked",
      pageId: "page-1",
      objectIds: ["a"],
      locked: true,
    });
    expect(locked.pages[0]!.objects[0]!.locked).toBe(true);
    const unlocked = expectUndoIdentity(locked, {
      type: "SetObjectLocked",
      pageId: "page-1",
      objectIds: ["a"],
      locked: false,
    });
    expect(unlocked.pages[0]!.objects[0]!.locked).toBe(false);

    const store = new DocumentStore({ initialDocument: start });
    store.execute({ type: "SetObjectLocked", pageId: "page-1", objectIds: ["a"], locked: true });
    expect(store.getDocument().pages[0]!.objects[0]!.locked).toBe(true);
    store.undo();
    expect(store.getDocument()).toEqual(start);
  });

  it("refuses every geometry and stacking edit on a locked object, but still allows visibility", () => {
    const start = objectsDoc([shape("a", 10, 10, 100, 50, { locked: true }), shape("b", 200, 100)]);
    const attempts: Command[] = [
      { type: "MoveObjects", pageId: "page-1", objects: [{ id: "a", x: 1, y: 1 }] },
      { type: "ResizeObject", pageId: "page-1", objectId: "a", width: 10, height: 10 },
      { type: "SetObjectGeometry", pageId: "page-1", objects: [{ id: "a", x: 5 }] },
      { type: "SetObjectGeometry", pageId: "page-1", objects: [{ id: "a", rotationDeg: 45 }] },
      { type: "SetObjectsZOrder", pageId: "page-1", objectIds: ["a"], operation: "front" },
      { type: "GroupObjects", pageId: "page-1", objectIds: ["a", "b"] },
      {
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "a",
        style: { opacity: 0.5 },
      },
    ];
    for (const command of attempts) {
      expectCommandError("object-locked", () => applyCommand(start, command));
      expect(applyCommand).toBeDefined();
    }
    // The Layers eye keeps working on a locked object.
    const toggled = applyCommand(start, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "a",
      style: { visible: false },
    }).document;
    expect(toggled.pages[0]!.objects[0]!.visible).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// SetObjectsZOrder
// ---------------------------------------------------------------------------------------------

describe("SetObjectsZOrder", () => {
  const operations = [
    ["front", ["b", "c", "d", "a"]],
    ["back", ["a", "b", "c", "d"]],
    ["forward", ["b", "a", "c", "d"]],
    // "a" already sits at the bottom, so backward is a no-op there.
    ["backward", ["a", "b", "c", "d"]],
  ] as const;

  it("moves one object to the front, back and one step either way", () => {
    for (const [operation, expected] of operations) {
      const document = expectUndoIdentity(stackDoc(), {
        type: "SetObjectsZOrder",
        pageId: "page-1",
        objectIds: ["a"],
        operation,
      });
      expect(ids(document), operation).toEqual(expected);
    }
  });

  it("moves a multi-selection as a block, preserving its relative order", () => {
    const toFront = expectUndoIdentity(stackDoc(), {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["b", "a"],
      operation: "front",
    });
    expect(ids(toFront)).toEqual(["c", "d", "a", "b"]);

    const toBack = applyCommand(stackDoc(), {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["d", "b"],
      operation: "back",
    }).document;
    expect(ids(toBack)).toEqual(["b", "d", "a", "c"]);
  });

  it("walks a selection through the stack one neighbour at a time", () => {
    const start = stackDoc();
    const once = applyCommand(start, {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["a"],
      operation: "forward",
    }).document;
    expect(ids(once)).toEqual(["b", "a", "c", "d"]);
    const twice = applyCommand(once, {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["a"],
      operation: "forward",
    }).document;
    expect(ids(twice)).toEqual(["b", "c", "a", "d"]);
    const backAgain = applyCommand(twice, {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["a"],
      operation: "backward",
    }).document;
    expect(ids(backAgain)).toEqual(["b", "a", "c", "d"]);
  });

  it("is a valid no-op when the selection is already where the operation would put it", () => {
    const start = stackDoc();
    const result = applyCommand(start, {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["d"],
      operation: "front",
    });
    expect(result.document).toEqual(start);
    expect(result.patches).toEqual([]);
  });

  it("resolves a group child to its top-level group", () => {
    const grouped = applyCommand(stackDoc(), {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "g",
    }).document;
    const document = applyCommand(grouped, {
      type: "SetObjectsZOrder",
      pageId: "page-1",
      objectIds: ["a"],
      operation: "front",
    }).document;
    expect(ids(document)).toEqual(["c", "d", "g"]);
  });

  it("refuses unknown operations, missing objects and locked targets", () => {
    const start = stackDoc();
    expectCommandError("invalid-command", () =>
      applyCommand(start, {
        type: "SetObjectsZOrder",
        pageId: "page-1",
        objectIds: ["a"],
        operation: "sideways" as never,
      }),
    );
    expectCommandError("missing-object", () =>
      applyCommand(start, {
        type: "SetObjectsZOrder",
        pageId: "page-1",
        objectIds: ["nope"],
        operation: "front",
      }),
    );
    const locked = objectsDoc([shape("a", 0, 0, 50, 50, { locked: true })]);
    expectCommandError("object-locked", () =>
      applyCommand(locked, {
        type: "SetObjectsZOrder",
        pageId: "page-1",
        objectIds: ["a"],
        operation: "back",
      }),
    );
  });
});

// ---------------------------------------------------------------------------------------------
// GroupObjects / UngroupObjects
// ---------------------------------------------------------------------------------------------

describe("GroupObjects / UngroupObjects", () => {
  it("groups siblings into a union box without moving them, and ungroup restores absolute geometry", () => {
    const start = stackDoc();
    const grouped = expectUndoIdentity(start, {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["b", "a"],
      groupId: "g1",
    });
    // The group sits where the topmost member (b) was: a, b removed, g1 at index 1.
    expect(ids(grouped)).toEqual(["g1", "c", "d"]);
    const group = objectById(grouped, "g1") as GroupObject;
    expect(group.type).toBe("group");
    expect(group.x).toBe(10);
    expect(group.y).toBe(10);
    expect(group.width).toBe(290);
    expect(group.height).toBe(140);
    expect(group.children.map((child) => child.id)).toEqual(["a", "b"]);
    // Children keep absolute geometry: a at (10, 10) → relative (0, 0); b at (200, 100) → (190, 90).
    expect(group.children[0]).toMatchObject({ id: "a", x: 0, y: 0, width: 100, height: 50 });
    expect(group.children[1]).toMatchObject({ id: "b", x: 190, y: 90 });

    const ungrouped = expectUndoIdentity(grouped, {
      type: "UngroupObjects",
      pageId: "page-1",
      groupIds: ["g1"],
    });
    expect(ids(ungrouped)).toEqual(["a", "b", "c", "d"]);
    expect(objectById(ungrouped, "a")).toMatchObject({ x: 10, y: 10 });
    expect(objectById(ungrouped, "b")).toMatchObject({ x: 200, y: 100 });
    // The round trip is byte-identical to the starting document.
    expect(ungrouped).toEqual(start);
  });

  it("groups into a nested group and ungroups inner and outer independently", () => {
    const start = objectsDoc([
      shape("a", 0, 0, 100, 50),
      shape("b", 50, 50, 100, 50),
      shape("c", 300, 300, 100, 50),
    ]);
    const inner = applyCommand(start, {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "inner",
    }).document;
    const outer = expectUndoIdentity(inner, {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["inner", "c"],
      groupId: "outer",
    });
    const outerGroup = objectById(outer, "outer") as GroupObject;
    expect(outerGroup.children.map((child) => child.id)).toEqual(["inner", "c"]);
    expect(outerGroup.children[0]!.type).toBe("group");

    const outerUngrouped = applyCommand(outer, {
      type: "UngroupObjects",
      pageId: "page-1",
      groupIds: ["outer"],
    }).document;
    expect(ids(outerUngrouped)).toEqual(["inner", "c"]);
    expect((objectById(outerUngrouped, "inner") as GroupObject).x).toBe(0);

    const fullyUngrouped = expectUndoIdentity(outerUngrouped, {
      type: "UngroupObjects",
      pageId: "page-1",
      groupIds: ["inner"],
    });
    expect(ids(fullyUngrouped)).toEqual(["a", "b", "c"]);
    expect(objectById(fullyUngrouped, "a")).toMatchObject({ x: 0, y: 0 });
    expect(objectById(fullyUngrouped, "b")).toMatchObject({ x: 50, y: 50 });
    expect(objectById(fullyUngrouped, "c")).toMatchObject({ x: 300, y: 300 });
  });

  it("preserves absolute geometry through a rotated group", () => {
    const start = objectsDoc([shape("a", 0, 0, 100, 100), shape("b", 100, 0, 100, 100)]);
    const grouped = applyCommand(start, {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "g",
    }).document;
    const rotated = applyCommand(grouped, {
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [{ id: "g", rotationDeg: 90 }],
    }).document;
    const ungrouped = applyCommand(rotated, {
      type: "UngroupObjects",
      pageId: "page-1",
      groupIds: ["g"],
    }).document;

    // Group centre is (100, 50); a 90° turn maps a's centre (50, 50) to (100, 0) and b's (150, 50)
    // to (100, 100). Each child keeps its own size and inherits the group rotation.
    const a = objectById(ungrouped, "a");
    expect(a.x).toBeCloseTo(50);
    expect(a.y).toBeCloseTo(-50);
    expect(a.rotationDeg).toBe(90);
    const b = objectById(ungrouped, "b");
    expect(b.x).toBeCloseTo(50);
    expect(b.y).toBeCloseTo(50);
    expect(b.rotationDeg).toBe(90);
    expect(validateDocument(ungrouped)).toEqual([]);
  });

  it("propagates a hidden/translucent group's opacity and visibility to its children", () => {
    const grouped = applyCommand(objectsDoc([shape("a", 0, 0), shape("b", 150, 0)]), {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "g",
    }).document;
    const faded = applyCommand(grouped, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "g",
      style: { opacity: 0.5, visible: false },
    }).document;
    const ungrouped = applyCommand(faded, {
      type: "UngroupObjects",
      pageId: "page-1",
      groupIds: ["g"],
    }).document;
    for (const object of ungrouped.pages[0]!.objects) {
      expect(object.opacity).toBeCloseTo(0.5);
      expect(object.visible).toBe(false);
    }
  });

  it("refuses to group fewer than two objects, non-siblings or a locked member", () => {
    const start = stackDoc();
    expectCommandError("invalid-group", () =>
      applyCommand(start, { type: "GroupObjects", pageId: "page-1", objectIds: ["a"] }),
    );
    const grouped = applyCommand(start, {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "g",
    }).document;
    // "a" is now a group child, "c" is top-level: not siblings.
    expectCommandError("invalid-group", () =>
      applyCommand(grouped, { type: "GroupObjects", pageId: "page-1", objectIds: ["a", "c"] }),
    );
    const locked = objectsDoc([shape("a", 0, 0, 50, 50, { locked: true }), shape("b", 60, 0)]);
    expectCommandError("object-locked", () =>
      applyCommand(locked, { type: "GroupObjects", pageId: "page-1", objectIds: ["a", "b"] }),
    );
  });

  it("refuses to ungroup a locked group or a non-group", () => {
    const grouped = applyCommand(objectsDoc([shape("a", 0, 0), shape("b", 150, 0)]), {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "g",
    }).document;
    expectCommandError("invalid-group", () =>
      applyCommand(grouped, { type: "UngroupObjects", pageId: "page-1", groupIds: ["a"] }),
    );
    const locked = applyCommand(grouped, {
      type: "SetObjectLocked",
      pageId: "page-1",
      objectIds: ["g"],
      locked: true,
    }).document;
    expectCommandError("object-locked", () =>
      applyCommand(locked, { type: "UngroupObjects", pageId: "page-1", groupIds: ["g"] }),
    );
  });

  it("derives a deterministic group id when none is supplied", () => {
    const command: Command = {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
    };
    const first = applyCommand(stackDoc(), command).document;
    const second = applyCommand(stackDoc(), command).document;
    expect(ids(first)).toEqual(["a_group", "c", "d"]);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

// ---------------------------------------------------------------------------------------------
// Group resizing — proportional child scaling (issue #27)
// ---------------------------------------------------------------------------------------------

describe("group resize", () => {
  /** A group of two 100 × 50 rects: a at (0, 0), b at (100, 0); the group box is 200 × 50. */
  function grouped(): Document {
    return applyCommand(objectsDoc([shape("a", 0, 0, 100, 50), shape("b", 100, 0, 100, 50)]), {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["a", "b"],
      groupId: "g",
    }).document;
  }

  function groupOf(doc: Document, id = "g"): GroupObject {
    const object = objectById(doc, id);
    if (object.type !== "group") throw new Error("expected a group");
    return object;
  }

  it("scales child offsets and sizes by the same factors on ResizeObject", () => {
    const start = grouped();
    const document = expectUndoIdentity(start, {
      type: "ResizeObject",
      pageId: "page-1",
      objectId: "g",
      width: 400,
      height: 100,
    });
    const group = groupOf(document);
    expect(group.width).toBe(400);
    expect(group.height).toBe(100);
    expect(group.children[0]).toMatchObject({ id: "a", x: 0, y: 0, width: 200, height: 100 });
    expect(group.children[1]).toMatchObject({ id: "b", x: 200, y: 0, width: 200, height: 100 });
    // The resize is proportional, not a reflow: rotation is untouched at every level.
    expect(group.rotationDeg).toBe(0);
    for (const child of group.children) expect(child.rotationDeg).toBe(0);
  });

  it("scales from a SetObjectGeometry box change and keeps the group's rotation", () => {
    const rotated = applyCommand(grouped(), {
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [{ id: "g", rotationDeg: 30 }],
    }).document;
    const document = expectUndoIdentity(rotated, {
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [{ id: "g", width: 400, height: 100 }],
    });
    const group = groupOf(document);
    expect(group.rotationDeg).toBe(30);
    expect(group.children[1]).toMatchObject({ x: 200, width: 200, height: 100 });
    // A width-only patch leaves the vertical scale at 1.
    const wide = applyCommand(grouped(), {
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [{ id: "g", width: 400 }],
    }).document;
    expect(groupOf(wide).children[1]).toMatchObject({ x: 200, width: 200, height: 50 });
  });

  it("scales a nested table's column and row tracks with its group", () => {
    const table = {
      id: "t",
      type: "table",
      x: 0,
      y: 0,
      width: 180,
      height: 68,
      rows: 3,
      cols: 3,
      colWidthsPt: [60, 60, 60],
      rowHeightsPt: [24, 22, 22],
      cells: Array.from({ length: 3 }, () => Array.from({ length: 3 }, () => ({ text: "" }))),
      borderColor: "#111827",
      borderWidthPt: 1,
    };
    const groupedTable = applyCommand(objectsDoc([table, shape("s", 180, 0, 100, 50)]), {
      type: "GroupObjects",
      pageId: "page-1",
      objectIds: ["t", "s"],
      groupId: "gt",
    }).document;
    const document = expectUndoIdentity(groupedTable, {
      type: "ResizeObject",
      pageId: "page-1",
      objectId: "gt",
      width: 560,
      height: 136,
    });
    const inner = groupOf(document, "gt").children.find((child) => child.id === "t");
    if (inner === undefined || inner.type !== "table") throw new Error("expected a table");
    expect(inner.width).toBe(360);
    expect(inner.height).toBe(136);
    expect(inner.colWidthsPt).toEqual([120, 120, 120]);
    expect(inner.rowHeightsPt).toEqual([48, 44, 44]);

    // Shrinking below one point per column would make the table schema-invalid: refused, not clamped.
    expectCommandError("invalid-geometry", () =>
      applyCommand(groupedTable, {
        type: "SetObjectGeometry",
        pageId: "page-1",
        objects: [{ id: "gt", width: 1 }],
      }),
    );
    expect(validateDocument(groupedTable)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Patch / undo / serialisation properties across every new command
// ---------------------------------------------------------------------------------------------

describe("new commands are plain JSON with valid patches", () => {
  const scenarios: { name: string; doc: () => Document; command: () => Command }[] = [
    {
      name: "CreateObject (rect)",
      doc: () => baseDoc(),
      command: () => ({ type: "CreateObject", pageId: "page-1", id: "new", kind: "rect" }),
    },
    {
      name: "CreateObject (text)",
      doc: () => baseDoc(),
      command: () => ({ type: "CreateObject", pageId: "page-1", id: "tf", kind: "text" }),
    },
    {
      name: "SetObjectsZOrder (front)",
      doc: stackDoc,
      command: () => ({
        type: "SetObjectsZOrder",
        pageId: "page-1",
        objectIds: ["a"],
        operation: "front",
      }),
    },
    {
      name: "SetObjectLocked",
      doc: stackDoc,
      command: () => ({
        type: "SetObjectLocked",
        pageId: "page-1",
        objectIds: ["b"],
        locked: true,
      }),
    },
    {
      name: "GroupObjects",
      doc: stackDoc,
      command: () => ({
        type: "GroupObjects",
        pageId: "page-1",
        objectIds: ["a", "b"],
        groupId: "g",
      }),
    },
    {
      name: "UngroupObjects",
      doc: () =>
        applyCommand(stackDoc(), {
          type: "GroupObjects",
          pageId: "page-1",
          objectIds: ["a", "b"],
          groupId: "g",
        }).document,
      command: () => ({ type: "UngroupObjects", pageId: "page-1", groupIds: ["g"] }),
    },
  ];

  it("survives JSON.parse(JSON.stringify(command)) and undoes to the exact starting JSON", () => {
    for (const scenario of scenarios) {
      const start = scenario.doc();
      const command = scenario.command();
      const roundTripped = JSON.parse(JSON.stringify(command)) as Command;
      const direct = applyCommand(start, command);
      const parsed = applyCommand(start, roundTripped);
      expect(parsed.document, scenario.name).toEqual(direct.document);
      expect(parsed.patches, scenario.name).toEqual(direct.patches);
      expect(applyPatches(direct.document, direct.inversePatches), scenario.name).toEqual(start);
      expect(validateDocument(direct.document), scenario.name).toEqual([]);
    }
  });

  it("round-trips through DocumentStore undo/redo", () => {
    for (const scenario of scenarios) {
      const start = scenario.doc();
      const store = new DocumentStore({ initialDocument: start });
      store.execute(scenario.command());
      const after = store.getDocument();
      expect(after, scenario.name).not.toEqual(start);
      store.undo();
      expect(store.getDocument(), scenario.name).toEqual(start);
      store.redo();
      expect(store.getDocument(), scenario.name).toEqual(after);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Text-frame continuation notices (#261)
// ---------------------------------------------------------------------------------------------

describe("Text-frame continuation notice flags", () => {
  const noticesDoc = (flags: Record<string, unknown> = {}): Document =>
    baseDoc({
      stories: {
        s1: { id: "s1", paragraphs: [{ id: "p1", runs: [{ text: "hello" }] }] },
      },
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "t1",
              type: "text",
              x: 0,
              y: 0,
              width: 200,
              height: 100,
              storyId: "s1",
              ...flags,
            },
          ],
        },
      ],
    });

  it("parses a document authored before the flags existed with both off", () => {
    const frame = noticesDoc().pages[0]!.objects[0]!;
    if (frame.type !== "text") throw new Error("expected a text frame");
    expect(frame.showContinuedOn).toBeUndefined();
    expect(frame.showContinuedFrom).toBeUndefined();
  });

  it("toggles both through SetObjectStyle, and undo restores the exact document", () => {
    const start = noticesDoc();
    const toggled = expectUndoIdentity(start, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "t1",
      style: { showContinuedOn: true, showContinuedFrom: true },
    });
    const frame = toggled.pages[0]!.objects[0]!;
    if (frame.type !== "text") throw new Error("expected a text frame");
    expect(frame.showContinuedOn).toBe(true);
    expect(frame.showContinuedFrom).toBe(true);
  });
});
