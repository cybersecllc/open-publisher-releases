import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  type Command,
  type CommandErrorCode,
  type StoreEvent,
  applyCommand,
  CommandError,
  DocumentStore,
} from "./commands.js";
import { validateDocument } from "./invariants.js";
import {
  parseDocument,
  type Document,
  type Paragraph,
  type ShapeObject,
  type Story,
} from "./schema.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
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

function paragraph(id: string, texts: string[], extra: Partial<Paragraph> = {}): Paragraph {
  return { id, runs: texts.map((text) => ({ text })), ...extra };
}

function story(id: string, paragraphs: Paragraph[]): Story {
  return { id, paragraphs };
}

function textFrame(
  id: string,
  storyId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, type: "text", x: 54, y: 54, width: 200, height: 100, storyId, ...extra };
}

function shape(
  id: string,
  x = 10,
  y = 10,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, type: "shape", x, y, width: 100, height: 50, shapeKind: "rect", ...extra };
}

function tableObject(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: "table",
    x: 100,
    y: 120,
    width: 120,
    height: 44,
    rows: 2,
    cols: 2,
    colWidthsPt: [60, 60],
    rowHeightsPt: [22, 22],
    cells: [
      [
        { text: "A", style: {}, align: "left" },
        { text: "B", style: {}, align: "left" },
      ],
      [
        { text: "C", style: {}, align: "left" },
        { text: "D", style: {}, align: "left" },
      ],
    ],
    borderColor: "#000000",
    borderWidthPt: 1,
    ...extra,
  };
}

/** Two text frames on one page sharing one story, linked frame-1 -> frame-2. */
function linkedFramesDoc(): Document {
  return baseDoc({
    stories: { "story-1": story("story-1", [paragraph("p-1", ["hello"])]) },
    pages: [
      {
        id: "page-1",
        objects: [
          textFrame("frame-1", "story-1", { nextFrameId: "frame-2" }),
          textFrame("frame-2", "story-1", { x: 300, prevFrameId: "frame-1" }),
        ],
      },
    ],
  });
}

/** The same linked chain split across two pages (page-1 -> page-2). */
function crossPageLinkedDoc(): Document {
  return baseDoc({
    stories: { "story-1": story("story-1", [paragraph("p-1", ["flow"])]) },
    pages: [
      { id: "page-1", objects: [textFrame("frame-1", "story-1", { nextFrameId: "frame-2" })] },
      { id: "page-2", objects: [textFrame("frame-2", "story-1", { prevFrameId: "frame-1" })] },
    ],
  });
}

/**
 * Page 1 carries a guide, a master page and a group with a linked frame chain inside it, plus a
 * frame whose `nextFrameId` points at a frame on page 2 — the external link a duplicate must drop.
 */
function duplicateFixture(): Document {
  return baseDoc({
    masterPages: { "master-1": { id: "master-1", name: "Default", objects: [] } },
    stories: {
      "story-1": story("story-1", [paragraph("p-1", ["first"]), paragraph("p-2", ["second"])]),
    },
    pages: [
      {
        id: "page-1",
        masterPageId: "master-1",
        guides: [{ id: "guide-1", axis: "x", positionPt: 90 }],
        objects: [
          {
            id: "group-1",
            type: "group",
            x: 20,
            y: 30,
            width: 400,
            height: 300,
            children: [
              textFrame("frame-1", "story-1", { nextFrameId: "frame-2" }),
              textFrame("frame-2", "story-1", { x: 40, prevFrameId: "frame-1" }),
              shape("shape-1"),
            ],
          },
          textFrame("frame-3", "story-1", { x: 300 }),
        ],
      },
      {
        id: "page-2",
        objects: [textFrame("frame-ext", "story-1", { prevFrameId: "frame-3" })],
      },
    ],
  });
}

/** Three pages, `frame-3` on page 1 linking forward to page 2 (a valid cross-page chain). */
function duplicateFixtureDoc(): Document {
  const doc = duplicateFixture();
  const page1 = doc.pages[0]!;
  const frame3 = page1.objects.find((object) => object.type === "text" && object.id === "frame-3");
  if (frame3?.type === "text") frame3.nextFrameId = "frame-ext";
  return doc;
}

/** One page and one master page, so `AssignMasterPage` has a valid target. */
function masterDoc(): Document {
  return baseDoc({
    masterPages: {
      "master-1": { id: "master-1", name: "Primary", objects: [] },
    },
  });
}

/** A page that assigns `master-1`, so `DeleteMasterPage` has a master in use to refuse. */
function assignedMasterDoc(): Document {
  return baseDoc({
    masterPages: {
      "master-1": { id: "master-1", name: "Primary", objects: [], watermark: true },
    },
    pages: [{ id: "page-1", masterPageId: "master-1", objects: [] }],
  });
}

/** Two named styles and a story, so the issue-#51 style commands have something to edit. */
function styledDoc(): Document {
  return baseDoc({
    styles: {
      paragraph: { body: { id: "body", name: "Body", fontSizePt: 18 } },
      character: {
        accent: { id: "accent", name: "Accent", color: "#ff0000" },
        // Unreferenced, so DeleteStyle has something it may remove.
        spare: { id: "spare", name: "Spare" },
      },
    },
    stories: { "story-1": story("story-1", [paragraph("p-1", ["styled"], { styleId: "body" })]) },
  });
}

// ---------------------------------------------------------------------------------------------
// Command-kind scenarios: one per kind, several small fixtures in total
// ---------------------------------------------------------------------------------------------

interface Scenario {
  name: string;
  doc: () => Document;
  command: () => Command;
}

const scenarios: Scenario[] = [
  {
    name: "AddPage (append)",
    doc: () => baseDoc({ stories: { "story-2": story("story-2", [paragraph("p-2", ["fresh"])]) } }),
    command: () => ({
      type: "AddPage",
      page: { id: "page-2", objects: [textFrame("frame-9", "story-2")] },
    }),
  },
  {
    name: "AddPage (insert in the middle)",
    doc: () =>
      baseDoc({
        stories: { "story-2": story("story-2", [paragraph("p-2", ["mid"])]) },
        pages: [
          { id: "page-1", objects: [] },
          { id: "page-3", objects: [] },
        ],
      }),
    command: () => ({
      type: "AddPage",
      page: { id: "page-2", objects: [textFrame("frame-8", "story-2")] },
      index: 1,
    }),
  },
  {
    name: "DuplicatePage",
    doc: duplicateFixtureDoc,
    command: () => ({ type: "DuplicatePage", pageId: "page-1" }),
  },
  {
    name: "DeletePage",
    doc: () =>
      baseDoc({
        stories: { "story-1": story("story-1", [paragraph("p-1", ["stay"])]) },
        pages: [
          { id: "page-1", objects: [textFrame("frame-1", "story-1")] },
          { id: "page-2", objects: [shape("shape-2")] },
        ],
      }),
    command: () => ({ type: "DeletePage", pageId: "page-2" }),
  },
  {
    name: "ReorderPage",
    doc: () =>
      baseDoc({
        pages: [
          { id: "page-1", objects: [] },
          { id: "page-2", objects: [] },
          { id: "page-3", objects: [] },
        ],
      }),
    command: () => ({ type: "ReorderPage", pageId: "page-3", toIndex: 0 }),
  },
  {
    name: "DeletePage (splices a cross-page chain)",
    doc: crossPageLinkedDoc,
    command: () => ({ type: "DeletePage", pageId: "page-1" }),
  },
  {
    name: "MoveObjects (single object)",
    doc: () => baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] }),
    command: () => ({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x: 120.5, y: 33 }],
    }),
  },
  {
    name: "MoveObjects (several objects)",
    doc: () =>
      baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1"), shape("shape-2", 200)] }] }),
    command: () => ({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [
        { id: "shape-1", x: 5, y: 6 },
        { id: "shape-2", x: 7, y: 8 },
      ],
    }),
  },
  {
    name: "ResizeObject",
    doc: () => baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] }),
    command: () => ({
      type: "ResizeObject",
      pageId: "page-1",
      objectId: "shape-1",
      width: 150,
      height: 75,
    }),
  },
  {
    name: "SetObjectStyle",
    doc: () =>
      baseDoc({
        pages: [{ id: "page-1", objects: [shape("shape-1", 10, 10, { fillColor: "#ffffff" })] }],
      }),
    command: () => ({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: { opacity: 0.5, visible: false, fillColor: "#abcdef" },
    }),
  },
  {
    name: "UpdateText",
    doc: linkedFramesDoc,
    command: () => ({
      type: "UpdateText",
      storyId: "story-1",
      paragraphs: [paragraph("p-9", ["updated ", "text"], { align: "center" })],
    }),
  },
  {
    name: "SetTableCellText",
    doc: () => baseDoc({ pages: [{ id: "page-1", objects: [tableObject("table-1")] }] }),
    command: () => ({
      type: "SetTableCellText",
      pageId: "page-1",
      objectId: "table-1",
      row: 1,
      column: 1,
      text: "edited",
    }),
  },
  {
    name: "SetParagraphStyleCharacterStyle",
    doc: styledDoc,
    command: () => ({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: "accent",
    }),
  },
  {
    name: "UpdateNamedStyle (character)",
    doc: styledDoc,
    command: () => ({
      type: "UpdateNamedStyle",
      styleKind: "character",
      styleId: "accent",
      style: { color: "#00ff00", italic: true },
    }),
  },
  {
    name: "CreateStyle (character)",
    doc: styledDoc,
    command: () => ({
      type: "CreateStyle",
      styleKind: "character",
      style: { id: "fresh", name: "Fresh", fontFamily: "FreshFace", fontSizePt: 11 },
    }),
  },
  {
    name: "DeleteStyle (unreferenced character style)",
    doc: styledDoc,
    command: () => ({ type: "DeleteStyle", styleKind: "character", styleId: "spare" }),
  },
  {
    name: "LinkFrames (two standalone frames)",
    doc: () =>
      baseDoc({
        stories: {
          "story-1": story("story-1", [paragraph("p-1", ["a"])]),
          "story-2": story("story-2", [paragraph("p-2", ["b"])]),
        },
        pages: [
          {
            id: "page-1",
            objects: [textFrame("frame-1", "story-1"), textFrame("frame-2", "story-2", { x: 300 })],
          },
        ],
      }),
    command: () => ({ type: "LinkFrames", fromFrameId: "frame-1", toFrameId: "frame-2" }),
  },
  {
    name: "UnlinkFrames",
    doc: linkedFramesDoc,
    command: () => ({ type: "UnlinkFrames", frameId: "frame-1" }),
  },
  {
    name: "AssignMasterPage",
    doc: masterDoc,
    command: () => ({ type: "AssignMasterPage", pageId: "page-1", masterPageId: "master-1" }),
  },
  {
    name: "CreateMasterPage",
    doc: masterDoc,
    command: () => ({
      type: "CreateMasterPage",
      masterPage: { id: "master-2", name: "Watermark", watermark: true, objects: [] },
    }),
  },
  {
    name: "UpdateMasterPage",
    doc: masterDoc,
    command: () => ({
      type: "UpdateMasterPage",
      masterPageId: "master-1",
      patch: { name: "Renamed", watermark: false },
    }),
  },
  {
    name: "DeleteMasterPage (unreferenced)",
    doc: masterDoc,
    command: () => ({ type: "DeleteMasterPage", masterPageId: "master-1" }),
  },
  {
    name: "AddObjects (frame + its story)",
    doc: () => baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] }),
    command: () => ({
      type: "AddObjects",
      pageId: "page-1",
      objects: [textFrame("frame-9", "story-9")],
      stories: { "story-9": story("story-9", [paragraph("p-9", ["pasted"])]) },
    }),
  },
  {
    name: "DeleteObjects (middle frame of a chain)",
    doc: chainDoc,
    command: () => ({ type: "DeleteObjects", pageId: "page-1", objectIds: ["f2"] }),
  },
  {
    name: "SetPageSetup (toggle facingPages)",
    doc: () => baseDoc(),
    command: () => ({ type: "SetPageSetup", pageSetup: { facingPages: true } }),
  },
  {
    name: "SetDocumentTitle",
    doc: () => baseDoc(),
    command: () => ({ type: "SetDocumentTitle", title: "Field Notes" }),
  },
  {
    name: "AddGuide",
    doc: () => baseDoc(),
    command: () => ({
      type: "AddGuide",
      pageId: "page-1",
      guide: { id: "guide-new", axis: "x", positionPt: 144 },
    }),
  },
  {
    name: "MoveGuide",
    doc: () =>
      baseDoc({
        pages: [
          { id: "page-1", guides: [{ id: "guide-1", axis: "x", positionPt: 90 }], objects: [] },
        ],
      }),
    command: () => ({ type: "MoveGuide", pageId: "page-1", guideId: "guide-1", positionPt: 216 }),
  },
  {
    name: "RemoveGuide",
    doc: () =>
      baseDoc({
        pages: [
          { id: "page-1", guides: [{ id: "guide-1", axis: "y", positionPt: 72 }], objects: [] },
        ],
      }),
    command: () => ({ type: "RemoveGuide", pageId: "page-1", guideId: "guide-1" }),
  },
];

/** A document with a 3-frame chain (f1 -> f2 -> f3) plus one standalone frame (f4). */
function chainDoc(): Document {
  return baseDoc({
    stories: { "story-1": story("story-1", [paragraph("p-1", ["a", "b", "c"])]) },
    pages: [
      {
        id: "page-1",
        objects: [
          textFrame("f1", "story-1", { nextFrameId: "f2" }),
          textFrame("f2", "story-1", { x: 150, prevFrameId: "f1", nextFrameId: "f3" }),
          textFrame("f3", "story-1", { x: 250, prevFrameId: "f2" }),
          textFrame("f4", "story-1", { x: 400 }),
        ],
      },
    ],
  });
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

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("applyCommand (pure function)", () => {
  it("undo symmetry: applying the inverse patches restores the starting document, for every command kind", () => {
    for (const scenario of scenarios) {
      const start = scenario.doc();
      const { document, inversePatches } = applyCommand(start, scenario.command());
      expect(applyPatches(document, inversePatches), `failed for ${scenario.name}`).toEqual(start);
    }
  });

  it("never mutates the document it is applied to", () => {
    for (const scenario of scenarios) {
      const start = scenario.doc();
      const snapshot = JSON.parse(JSON.stringify(start)) as Document;
      applyCommand(start, scenario.command());
      expect(start, `mutated the input for ${scenario.name}`).toEqual(snapshot);
    }
  });

  it("returns the new document plus forward and inverse patches", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    const result = applyCommand(doc, {
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x: 42, y: 24 }],
    });
    expect(result.document).not.toBe(doc);
    expect(result.document.pages[0]!.objects[0]!.x).toBe(42);
    expect(result.document.pages[0]!.objects[0]!.y).toBe(24);
    expect(doc.pages[0]!.objects[0]!.x).toBe(10);
    expect(result.patches.length).toBeGreaterThan(0);
    expect(result.inversePatches.length).toBeGreaterThan(0);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(doc);
  });

  it("rejects a command with an unknown kind without touching the document", () => {
    const doc = baseDoc();
    const snapshot = JSON.parse(JSON.stringify(doc)) as Document;
    expectCommandError("unknown-command", () =>
      applyCommand(doc, { type: "Explode" } as unknown as Command),
    );
    expect(doc).toEqual(snapshot);
  });

  it("DeletePage splices a cross-page chain and undo restores the link", () => {
    const start = crossPageLinkedDoc();
    const { document } = applyCommand(start, { type: "DeletePage", pageId: "page-1" });
    expect(document.pages.map((page) => page.id)).toEqual(["page-2"]);
    const survivingFrame = document.pages[0]!.objects[0]!;
    expect(survivingFrame.type).toBe("text");
    if (survivingFrame.type === "text") {
      expect(survivingFrame.prevFrameId ?? null).toBeNull();
    }
    const restored = applyPatches(
      document,
      applyCommand(start, { type: "DeletePage", pageId: "page-1" }).inversePatches,
    );
    expect(restored).toEqual(start);
  });
});

describe("DocumentStore", () => {
  it("undo symmetry: execute then undo yields a document deep-equal to the starting one, for every command kind", () => {
    for (const scenario of scenarios) {
      const start = scenario.doc();
      const store = new DocumentStore({ initialDocument: start, now: () => 0 });
      store.execute(scenario.command());
      expect(store.canUndo, `canUndo for ${scenario.name}`).toBe(true);
      const reverted = store.undo();
      expect(reverted, `undo for ${scenario.name}`).toEqual(start);
      expect(store.canUndo, `canUndo after undo for ${scenario.name}`).toBe(false);
    }
  });

  it("redo after undo reapplies the identical change, for every command kind", () => {
    for (const scenario of scenarios) {
      const start = scenario.doc();
      const store = new DocumentStore({ initialDocument: start, now: () => 0 });
      store.execute(scenario.command());
      const after = JSON.parse(JSON.stringify(store.getDocument())) as Document;
      store.undo();
      expect(store.getDocument()).toEqual(start);
      expect(store.canRedo, `canRedo for ${scenario.name}`).toBe(true);
      const redone = store.redo();
      expect(redone, `redo for ${scenario.name}`).toEqual(after);
      expect(store.canRedo, `canRedo after redo for ${scenario.name}`).toBe(false);
    }
  });

  it("tracks canUndo/canRedo/historySize, and a new execute after undo clears the redo stack", () => {
    const doc = baseDoc({
      pages: [{ id: "page-1", objects: [shape("shape-1"), shape("shape-2", 300)] }],
    });
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(false);
    expect(store.historySize).toBe(0);
    expect(store.undo()).toBeNull();
    expect(store.redo()).toBeNull();

    store.execute({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x: 1, y: 1 }],
    });
    expect(store.canUndo).toBe(true);
    expect(store.canRedo).toBe(false);
    expect(store.historySize).toBe(1);

    store.undo();
    expect(store.canRedo).toBe(true);
    expect(store.getDocument()).toEqual(doc);

    store.execute({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-2", x: 2, y: 2 }],
    });
    expect(store.canRedo).toBe(false);
    expect(store.historySize).toBe(1);
    expect(store.undo()).not.toBeNull();
    expect(store.getDocument()).toEqual(doc);
  });

  it("sets an image frame's maskShape in one undoable step", () => {
    const start = baseDoc({
      assets: {
        "asset-1": {
          id: "asset-1",
          filename: "headshot.png",
          mimeType: "image/png",
          sha256: "a".repeat(64),
        },
      },
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "img-1",
              type: "image",
              x: 10,
              y: 10,
              width: 100,
              height: 100,
              assetId: "asset-1",
            },
          ],
        },
      ],
    });
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "img-1",
      style: { maskShape: "circle" },
    });
    const image = store.getDocument().pages[0]!.objects[0];
    expect(image?.type === "image" ? image.maskShape : undefined).toBe("circle");
    expect(store.historySize).toBe(1);

    // One Ctrl+Z restores the frame to the default mask…
    expect(store.undo()).toEqual(start);
    const restored = store.getDocument().pages[0]!.objects[0];
    expect(restored?.type === "image" ? restored.maskShape : undefined).toBe("none");
    // …and redo reapplies it as the same single step.
    expect(store.redo()).not.toBeNull();
    const redone = store.getDocument().pages[0]!.objects[0];
    expect(redone?.type === "image" ? redone.maskShape : undefined).toBe("circle");
  });

  it("coalesces 20 moves of one object within the window into one undo step; a 400 ms gap splits it", () => {
    let nowMs = 0;
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1", 50, 20)] }] });
    const store = new DocumentStore({ initialDocument: doc, now: () => nowMs });
    const move = (x: number): Command => ({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x, y: 20 }],
    });

    store.execute(move(50));
    for (let i = 1; i < 20; i += 1) {
      nowMs += 15;
      store.execute(move(50 + i));
    }
    expect(store.historySize).toBe(1);
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(69);

    nowMs += 400;
    store.execute(move(71));
    store.execute(move(72));
    expect(store.historySize).toBe(2);
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(72);

    store.undo();
    expect(store.historySize).toBe(1);
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(69);
    store.undo();
    expect(store.historySize).toBe(0);
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(50);

    store.redo();
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(69);
    store.redo();
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(72);
  });

  it("treats a 300 ms gap as inside the window and a 301 ms gap as outside", () => {
    let nowMs = 0;
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1", 50, 20)] }] });
    const store = new DocumentStore({ initialDocument: doc, now: () => nowMs });
    const move = (x: number): Command => ({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x, y: 20 }],
    });
    store.execute(move(51));
    nowMs += 300;
    store.execute(move(52));
    expect(store.historySize).toBe(1);
    nowMs += 301;
    store.execute(move(53));
    expect(store.historySize).toBe(2);
  });

  it("does not coalesce the same kind when the targeted objects differ", () => {
    let nowMs = 0;
    const doc = baseDoc({
      pages: [{ id: "page-1", objects: [shape("shape-1"), shape("shape-2", 300)] }],
    });
    const store = new DocumentStore({ initialDocument: doc, now: () => nowMs });
    const move = (id: string, x: number): Command => ({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id, x, y: 10 }],
    });
    store.execute(move("shape-1", 1));
    nowMs += 10;
    store.execute(move("shape-2", 1));
    nowMs += 10;
    store.execute(move("shape-1", 2));
    expect(store.historySize).toBe(3);
  });

  it("does not coalesce two different style fields on one object into one undo step", () => {
    let nowMs = 0;
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1", 50, 20)] }] });
    const store = new DocumentStore({ initialDocument: doc, now: () => nowMs });
    const style = (styleFields: Record<string, unknown>): Command => ({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: styleFields,
    });

    // Two Inspector controls, one after the other inside the coalescing window: a stroke colour is
    // one mutation and a stroke width is another, so each is its own history step. Repeating ONE
    // field (a colour picker dragged across swatches) still collapses, which is what the window is
    // for — the whole point of the atomic-history promise in `docs/SPEC.md`.
    store.execute(style({ strokeColor: "#ff0000", strokeWidthPt: 1 }));
    nowMs += 20;
    store.execute(style({ strokeWidthPt: 4 }));
    expect(store.historySize).toBe(2);

    // Read through the style-bearing face: `PageObject` is a union and a group has no stroke.
    const styled = () =>
      store.getDocument().pages[0]!.objects[0] as unknown as {
        strokeColor?: string;
        strokeWidthPt?: number;
      };

    store.undo();
    expect(styled().strokeWidthPt).toBe(1);
    store.undo();
    expect(styled().strokeColor).toBeUndefined();

    store.redo();
    store.execute(style({ strokeWidthPt: 2 }));
    nowMs += 20;
    store.execute(style({ strokeWidthPt: 3 }));
    expect(store.historySize).toBe(2);
    expect(styled().strokeWidthPt).toBe(3);
  });

  it("never coalesces page-structural or frame-link commands", () => {
    const store = new DocumentStore({ initialDocument: crossPageLinkedDoc(), now: () => 0 });
    store.execute({ type: "UnlinkFrames", frameId: "frame-1" });
    store.execute({ type: "LinkFrames", fromFrameId: "frame-1", toFrameId: "frame-2" });
    expect(store.historySize).toBe(2);
  });

  it("retains only patches in undo steps, never Document references", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1", 50, 20)] }] });
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    for (let i = 0; i < 5; i += 1) {
      store.execute({
        type: "MoveObjects",
        pageId: "page-1",
        objects: [{ id: "shape-1", x: 51 + i, y: 20 }],
      });
    }
    // A continuous drag coalesces into one entry, but every step is still retained.
    expect(store.historySize).toBe(1);
    const steps = (
      store as unknown as { undoStack: Array<{ steps: Array<Record<string, unknown>> }> }
    ).undoStack.flatMap((entry) => entry.steps);
    expect(steps).toHaveLength(5);
    for (const step of steps) {
      expect(Object.keys(step).sort()).toEqual(["inversePatches", "patches"]);
      expect(step).not.toHaveProperty("document");
    }
    // The retained patches alone still restore the starting document.
    expect(store.undo()).toEqual(doc);
    expect(store.getDocument()).toEqual(doc);
  });

  it("caps history at maxHistory, trimming the oldest entries while keeping undo/redo symmetry", () => {
    let nowMs = 0;
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1", 50, 20)] }] });
    const store = new DocumentStore({
      initialDocument: doc,
      now: () => nowMs,
      coalesceWindowMs: 0,
      maxHistory: 3,
    });
    const move = (x: number): Command => ({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x, y: 20 }],
    });
    for (let i = 0; i < 5; i += 1) {
      store.execute(move(51 + i));
      nowMs += 1;
    }
    expect(store.historySize).toBe(3);

    // Only the three newest entries remain; the document state after the two trimmed
    // commands is the oldest state undo can reach.
    expect(store.undo()).not.toBeNull();
    expect(store.undo()).not.toBeNull();
    expect(store.undo()).not.toBeNull();
    expect(store.undo()).toBeNull();
    expect(store.historySize).toBe(0);
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(52);

    expect(store.redo()).not.toBeNull();
    expect(store.redo()).not.toBeNull();
    expect(store.redo()).not.toBeNull();
    expect(store.redo()).toBeNull();
    expect(store.getDocument().pages[0]!.objects[0]!.x).toBe(55);
  });

  it("notifies subscribers on execute, undo and redo, and stops after unsubscribe", () => {
    const seen: Array<StoreEvent["kind"]> = [];
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    const unsubscribe = store.subscribe((event) => {
      seen.push(event.kind);
    });
    store.execute({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x: 9, y: 9 }],
    });
    store.undo();
    store.redo();
    expect(seen).toEqual(["execute", "undo", "redo"]);
    unsubscribe();
    store.undo();
    expect(seen).toEqual(["execute", "undo", "redo"]);
  });

  it("UpdateText on a story shared by two linked frames changes exactly one story object", () => {
    const before = linkedFramesDoc();
    const store = new DocumentStore({ initialDocument: before, now: () => 0 });
    const newParagraphs = [paragraph("p-9", ["only"], { align: "right" })];
    store.execute({ type: "UpdateText", storyId: "story-1", paragraphs: newParagraphs });
    const after = store.getDocument();

    expect(after.stories["story-1"]).toEqual({ id: "story-1", paragraphs: newParagraphs });
    // the two linked frames themselves are untouched
    expect(after.pages[0]!.objects).toEqual(before.pages[0]!.objects);
    // exactly one story object changed
    const allIds = new Set([...Object.keys(before.stories), ...Object.keys(after.stories)]);
    const changed = [...allIds].filter(
      (id) => JSON.stringify(after.stories[id]) !== JSON.stringify(before.stories[id]),
    );
    expect(changed).toEqual(["story-1"]);
  });
});

describe("AddObjects / DeleteObjects", () => {
  it("AddObjects inserts objects and their stories at the requested index", () => {
    const start = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    const { document } = applyCommand(start, {
      type: "AddObjects",
      pageId: "page-1",
      index: 0,
      objects: [textFrame("frame-9", "story-9")],
      stories: { "story-9": story("story-9", [paragraph("p-9", ["pasted"])]) },
    });
    expect(document.pages[0]!.objects.map((object) => object.id)).toEqual(["frame-9", "shape-1"]);
    expect(document.stories["story-9"]).toEqual({
      id: "story-9",
      paragraphs: [paragraph("p-9", ["pasted"])],
    });
  });

  it("AddObjects refuses an id that is already used on the page", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    expectCommandError("object-exists", () =>
      applyCommand(doc, { type: "AddObjects", pageId: "page-1", objects: [shape("shape-1")] }),
    );
  });

  it("AddObjects refuses a text frame whose story is nowhere", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [] }] });
    expectCommandError("missing-story", () =>
      applyCommand(doc, {
        type: "AddObjects",
        pageId: "page-1",
        objects: [textFrame("frame-9", "story-9")],
      }),
    );
  });

  it("AddObjects never overwrites an existing story", () => {
    const doc = linkedFramesDoc();
    const { document } = applyCommand(doc, {
      type: "AddObjects",
      pageId: "page-1",
      objects: [textFrame("frame-9", "story-1", { x: 400 })],
      stories: { "story-1": story("story-1", [paragraph("p-other", ["clobbered"])]) },
    });
    expect(document.stories["story-1"]).toEqual(doc.stories["story-1"]);
  });

  it("AddObjects registers the asset entry an image frame references", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [] }] });
    const entry = {
      id: "asset-1",
      filename: "logo.png",
      mimeType: "image/png" as const,
      sha256: "a".repeat(64),
    };
    const { document } = applyCommand(doc, {
      type: "AddObjects",
      pageId: "page-1",
      objects: [
        { id: "img-1", type: "image", x: 0, y: 0, width: 10, height: 10, assetId: "asset-1" },
      ],
      assets: { "asset-1": entry },
    });
    expect(document.assets["asset-1"]).toEqual(entry);
    expect(validateDocument(document)).toEqual([]);
  });

  it("DeleteObjects rejoins the chain around a removed middle frame", () => {
    const start = chainDoc();
    const { document } = applyCommand(start, {
      type: "DeleteObjects",
      pageId: "page-1",
      objectIds: ["f2"],
    });
    expect(document.pages[0]!.objects.map((object) => object.id)).toEqual(["f1", "f3", "f4"]);
    const frames = document.pages[0]!.objects.filter((object) => object.type === "text");
    const f1 = frames[0]!;
    const f3 = frames[1]!;
    expect(f1.type === "text" ? f1.nextFrameId : undefined).toBe("f3");
    expect(f3.type === "text" ? f3.prevFrameId : undefined).toBe("f1");
  });

  it("DeleteObjects removes a group child without touching its siblings", () => {
    const doc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "group-1",
              type: "group",
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              children: [shape("child-1", 0, 0, { width: 5, height: 5 })],
            },
          ],
        },
      ],
    });
    const { document } = applyCommand(doc, {
      type: "DeleteObjects",
      pageId: "page-1",
      objectIds: ["child-1"],
    });
    const group = document.pages[0]!.objects[0]!;
    expect(group.type === "group" ? group.children : []).toEqual([]);
  });
});

describe("DocumentStore.rebase", () => {
  it("reflects an out-of-band change without losing undo history", () => {
    const start = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x: 42, y: 24 }],
    });
    store.rebase({ ...store.getDocument(), displayUnit: "mm" });
    expect(store.canUndo).toBe(true);
    const reverted = store.undo();
    expect(reverted?.displayUnit).toBe("mm");
    expect(reverted?.pages[0]!.objects[0]!.x).toBe(10);
  });
});

describe("DuplicatePage", () => {
  /** Ids of every page object, groups descended. */
  function objectIds(objects: readonly { id: string; type: string }[]): string[] {
    const ids: string[] = [];
    for (const object of objects) {
      ids.push(object.id);
      if (object.type === "group") {
        const children = (object as unknown as { children: { id: string; type: string }[] })
          .children;
        ids.push(...objectIds(children));
      }
    }
    return ids;
  }

  it("inserts a fully independent copy directly after the source page", () => {
    const start = duplicateFixtureDoc();
    const { document } = applyCommand(start, { type: "DuplicatePage", pageId: "page-1" });

    expect(document.pages.map((page) => page.id)).toEqual(["page-1", "page-1_copy", "page-2"]);
    const original = document.pages[0]!;
    const copy = document.pages[1]!;

    // The page and every object (children included) have fresh ids.
    expect(copy.id).not.toBe(original.id);
    const originalIds = new Set(objectIds(original.objects));
    const copyIds = objectIds(copy.objects);
    expect(copyIds).toHaveLength(originalIds.size);
    for (const id of copyIds) expect(originalIds.has(id), `id ${id} was reused`).toBe(false);

    // Guides are copied with fresh ids at the same positions.
    expect(copy.guides).toHaveLength(1);
    expect(copy.guides[0]!.positionPt).toBe(90);
    expect(copy.guides[0]!.id).not.toBe(original.guides[0]!.id);

    // The master page is kept.
    expect(copy.masterPageId).toBe("master-1");

    // The copy is not the original: editing its objects cannot reach back.
    expect(copy.objects).not.toEqual(original.objects);
    expect(document).not.toBe(start);
    expect(start.pages).toHaveLength(2);
  });

  it("duplicates stories with fresh story and paragraph ids", () => {
    const start = duplicateFixtureDoc();
    const { document } = applyCommand(start, { type: "DuplicatePage", pageId: "page-1" });

    const copy = document.pages[1]!;
    const copyStoryIds = new Set<string>();
    collectTextFramesOf(copy.objects).forEach((frame) => copyStoryIds.add(frame.storyId));
    expect([...copyStoryIds]).toEqual(["story-1_copy"]);

    const copiedStory = document.stories["story-1_copy"];
    expect(copiedStory).toBeDefined();
    const originalStory = document.stories["story-1"]!;
    expect(copiedStory!.paragraphs).toHaveLength(originalStory.paragraphs.length);
    expect(copiedStory!.paragraphs.map((paragraph) => paragraph.id)).toEqual([
      "p-1_copy",
      "p-2_copy",
    ]);
    expect(copiedStory!.paragraphs[0]!.runs).toEqual(originalStory.paragraphs[0]!.runs);
    expect(copiedStory!.paragraphs[0]!.runs).not.toBe(originalStory.paragraphs[0]!.runs);
  });

  it("remaps frame links inside the copy and drops links that leave the page", () => {
    const start = duplicateFixtureDoc();
    const { document } = applyCommand(start, { type: "DuplicatePage", pageId: "page-1" });

    const copy = document.pages[1]!;
    const frames = collectTextFramesOf(copy.objects);
    const byId = new Map(frames.map((frame) => [frame.id, frame]));
    const frame1 = frames.find((frame) => frame.id === "frame-1_copy");
    const frame2 = frames.find((frame) => frame.id === "frame-2_copy");
    const frame3 = frames.find((frame) => frame.id === "frame-3_copy");
    expect(frame1 && frame2 && frame3).toBeTruthy();

    // The internal chain points at the copied frames, not the originals.
    expect(byId.get(frame1!.nextFrameId ?? "")?.id).toBe("frame-2_copy");
    expect(frame2!.prevFrameId).toBe("frame-1_copy");
    // Page 1's frame-3 linked out to page 2; the copy must not join that chain.
    expect(frame3!.nextFrameId).toBeNull();
    expect(document.pages[2]!.objects[0]!.type).toBe("text");

    // The original chain is untouched.
    const originalCopy = start.pages[0]!;
    expect(
      collectTextFramesOf(originalCopy.objects).find((frame) => frame.id === "frame-3")!
        .nextFrameId,
    ).toBe("frame-ext");
    expect(document.pages[2]!.objects).toEqual(start.pages[1]!.objects);
  });

  it("produces an invariant-valid document with no duplicate ids", () => {
    const { document } = applyCommand(duplicateFixtureDoc(), {
      type: "DuplicatePage",
      pageId: "page-1",
    });
    expect(validateDocument(document)).toEqual([]);

    // All ids in the document are unique after two duplications of the same page.
    const twice = new DocumentStore({ initialDocument: duplicateFixtureDoc(), now: () => 0 });
    twice.execute({ type: "DuplicatePage", pageId: "page-1" });
    twice.execute({ type: "DuplicatePage", pageId: "page-1" });
    const ids = objectIds(twice.getDocument().pages.flatMap((page) => page.objects));
    expect(new Set(ids).size).toBe(ids.length);
    expect(validateDocument(twice.getDocument())).toEqual([]);
  });

  it("undo restores the exact JSON and redo reapplies the duplicate", () => {
    const start = duplicateFixtureDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({ type: "DuplicatePage", pageId: "page-1" });
    const after = JSON.parse(JSON.stringify(store.getDocument())) as Document;

    expect(store.undo()).toEqual(start);
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(start));
    expect(store.redo()).toEqual(after);
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(after));
  });

  it("fails cleanly for a missing page", () => {
    expectCommandError("missing-page", () =>
      applyCommand(duplicateFixtureDoc(), { type: "DuplicatePage", pageId: "ghost" }),
    );
  });

  it("keeps the copy's text independent of the original story", () => {
    const start = duplicateFixtureDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({ type: "DuplicatePage", pageId: "page-1" });
    store.execute({
      type: "UpdateText",
      storyId: "story-1_copy",
      paragraphs: [paragraph("p-copy", ["changed only in the copy"])],
    });
    const after = store.getDocument();
    expect(after.stories["story-1"]!.paragraphs).toEqual(start.stories["story-1"]!.paragraphs);
    expect(after.stories["story-1_copy"]!.paragraphs[0]!.runs[0]!.text).toBe(
      "changed only in the copy",
    );
  });
});

describe("ReorderPage", () => {
  function threePages(): Document {
    return baseDoc({
      pages: [
        { id: "page-1", objects: [] },
        { id: "page-2", objects: [] },
        { id: "page-3", objects: [] },
      ],
    });
  }

  it("moves a page to the requested index and undo restores the exact JSON", () => {
    const start = threePages();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    store.execute({ type: "ReorderPage", pageId: "page-3", toIndex: 0 });
    expect(store.getDocument().pages.map((page) => page.id)).toEqual([
      "page-3",
      "page-1",
      "page-2",
    ]);

    expect(store.undo()).toEqual(start);
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(start));
  });

  it("moves a page backwards and forwards without losing track of it", () => {
    const start = threePages();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({ type: "ReorderPage", pageId: "page-1", toIndex: 2 });
    expect(store.getDocument().pages.map((page) => page.id)).toEqual([
      "page-2",
      "page-3",
      "page-1",
    ]);
    store.execute({ type: "ReorderPage", pageId: "page-1", toIndex: 1 });
    expect(store.getDocument().pages.map((page) => page.id)).toEqual([
      "page-2",
      "page-1",
      "page-3",
    ]);
  });

  it("reordering to the current index is a no-op that stays invariant-valid", () => {
    const start = threePages();
    const { document } = applyCommand(start, {
      type: "ReorderPage",
      pageId: "page-2",
      toIndex: 1,
    });
    expect(document.pages.map((page) => page.id)).toEqual(start.pages.map((page) => page.id));
    expect(validateDocument(document)).toEqual([]);
  });

  it("rejects out-of-range and non-integer indices, and missing pages", () => {
    expectCommandError("invalid-command", () =>
      applyCommand(threePages(), { type: "ReorderPage", pageId: "page-1", toIndex: 3 }),
    );
    expectCommandError("invalid-command", () =>
      applyCommand(threePages(), { type: "ReorderPage", pageId: "page-1", toIndex: -1 }),
    );
    expectCommandError("invalid-command", () =>
      applyCommand(threePages(), { type: "ReorderPage", pageId: "page-1", toIndex: 1.5 }),
    );
    expectCommandError("missing-page", () =>
      applyCommand(threePages(), { type: "ReorderPage", pageId: "ghost", toIndex: 0 }),
    );
  });
});

/** Text frames of a page's objects, groups descended (typed like `collectTextFrames` in core). */
function collectTextFramesOf(objects: readonly { type: string }[]): Array<{
  id: string;
  storyId: string;
  nextFrameId?: string | null;
  prevFrameId?: string | null;
}> {
  const frames: Array<{
    id: string;
    storyId: string;
    nextFrameId?: string | null;
    prevFrameId?: string | null;
  }> = [];
  for (const object of objects) {
    const typed = object as {
      type: string;
      id: string;
      storyId?: string;
      nextFrameId?: string | null;
      prevFrameId?: string | null;
      children?: { type: string }[];
    };
    if (typed.type === "text" && typed.storyId !== undefined) {
      frames.push({
        id: typed.id,
        storyId: typed.storyId,
        nextFrameId: typed.nextFrameId,
        prevFrameId: typed.prevFrameId,
      });
    } else if (typed.type === "group" && typed.children !== undefined) {
      frames.push(...collectTextFramesOf(typed.children));
    }
  }
  return frames;
}

describe("plain-JSON serialization", () => {
  it("JSON.parse(JSON.stringify(command)) still executes identically, for every command kind", () => {
    for (const scenario of scenarios) {
      const doc = scenario.doc();
      const command = scenario.command();
      const revived = JSON.parse(JSON.stringify(command)) as Command;
      const original = applyCommand(doc, command);
      const roundTripped = applyCommand(doc, revived);
      expect(roundTripped.document, `document for ${scenario.name}`).toEqual(original.document);
      expect(roundTripped.patches, `patches for ${scenario.name}`).toEqual(original.patches);
      expect(roundTripped.inversePatches, `inversePatches for ${scenario.name}`).toEqual(
        original.inversePatches,
      );
    }
  });
});

describe("invalid commands", () => {
  it("throw a typed CommandError and leave the document and history untouched", () => {
    const doc = chainDoc();
    const snapshot = JSON.parse(JSON.stringify(doc)) as Document;
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });

    // Missing page ids
    expectCommandError("missing-page", () =>
      store.execute({ type: "DeletePage", pageId: "ghost" }),
    );
    expectCommandError("missing-page", () => store.execute({ type: "DeletePage", pageId: "" }));
    expectCommandError("missing-page", () =>
      store.execute({ type: "MoveObjects", pageId: "ghost", objects: [{ id: "f1", x: 1, y: 2 }] }),
    );
    expectCommandError("missing-page", () =>
      store.execute({ type: "ResizeObject", pageId: "ghost", objectId: "f1", width: 1, height: 1 }),
    );
    expectCommandError("missing-page", () =>
      store.execute({
        type: "SetObjectStyle",
        pageId: "ghost",
        objectId: "f1",
        style: { opacity: 1 },
      }),
    );

    // Missing object / story ids
    expectCommandError("missing-object", () =>
      store.execute({
        type: "MoveObjects",
        pageId: "page-1",
        objects: [{ id: "ghost", x: 1, y: 2 }],
      }),
    );
    expectCommandError("missing-object", () =>
      store.execute({
        type: "ResizeObject",
        pageId: "page-1",
        objectId: "ghost",
        width: 1,
        height: 1,
      }),
    );
    expectCommandError("missing-object", () =>
      store.execute({
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "ghost",
        style: { opacity: 1 },
      }),
    );
    expectCommandError("missing-object", () =>
      store.execute({ type: "UnlinkFrames", frameId: "ghost" }),
    );
    expectCommandError("missing-object", () =>
      store.execute({ type: "LinkFrames", fromFrameId: "ghost", toFrameId: "f1" }),
    );
    expectCommandError("missing-story", () =>
      store.execute({ type: "UpdateText", storyId: "ghost", paragraphs: [] }),
    );

    // Linking rules
    expectCommandError("self-link", () =>
      store.execute({ type: "LinkFrames", fromFrameId: "f1", toFrameId: "f1" }),
    );
    expectCommandError("same-chain", () =>
      store.execute({ type: "LinkFrames", fromFrameId: "f3", toFrameId: "f1" }),
    );
    expectCommandError("not-chain-tail", () =>
      store.execute({ type: "LinkFrames", fromFrameId: "f1", toFrameId: "f4" }),
    );
    expectCommandError("not-chain-head", () =>
      store.execute({ type: "LinkFrames", fromFrameId: "f4", toFrameId: "f2" }),
    );
    expectCommandError("no-link-to-unlink", () =>
      store.execute({ type: "UnlinkFrames", frameId: "f4" }),
    );

    // Impossible geometry
    expectCommandError("invalid-geometry", () =>
      store.execute({
        type: "MoveObjects",
        pageId: "page-1",
        objects: [{ id: "f1", x: NaN, y: 2 }],
      }),
    );
    expectCommandError("invalid-geometry", () =>
      store.execute({
        type: "ResizeObject",
        pageId: "page-1",
        objectId: "f1",
        width: -5,
        height: 1,
      }),
    );
    expectCommandError("invalid-geometry", () =>
      store.execute({
        type: "ResizeObject",
        pageId: "page-1",
        objectId: "f1",
        width: 0,
        height: 10,
      }),
    );

    // Page identity and content
    expectCommandError("page-exists", () =>
      store.execute({ type: "AddPage", page: { id: "page-1", objects: [] } }),
    );
    expectCommandError("last-page", () => {
      const singlePageStore = new DocumentStore({ initialDocument: baseDoc(), now: () => 0 });
      singlePageStore.execute({ type: "DeletePage", pageId: "page-1" });
    });
    expectCommandError("invalid-paragraphs", () =>
      store.execute({
        type: "UpdateText",
        storyId: "story-1",
        paragraphs: [{ id: 7 } as unknown as Paragraph],
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "f1",
        style: { id: "other" },
      }),
    );

    // The document and the history are exactly as before
    expect(store.getDocument()).toEqual(snapshot);
    expect(store.historySize).toBe(0);
    expect(store.canUndo).toBe(false);
  });

  it("an invalid execute neither changes the document nor the history size", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    store.execute({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "shape-1", x: 1, y: 1 }],
    });
    const beforeInvalid = JSON.parse(JSON.stringify(store.getDocument())) as Document;
    expectCommandError("missing-object", () =>
      store.execute({
        type: "MoveObjects",
        pageId: "page-1",
        objects: [{ id: "ghost", x: 9, y: 9 }],
      }),
    );
    expect(store.getDocument()).toEqual(beforeInvalid);
    expect(store.historySize).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// SetObjectGeometry (issue #25): move + resize + rotate in one atomic, undoable step
// ---------------------------------------------------------------------------------------------

describe("SetObjectGeometry", () => {
  function geometryDoc(): Document {
    return baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            shape("shape-1", 10, 20, { width: 100, height: 50 }),
            shape("shape-2", 200, 20),
          ],
        },
      ],
    });
  }

  it("applies x/y/width/height/rotationDeg to several objects in one mutation", () => {
    const result = applyCommand(geometryDoc(), {
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [
        { id: "shape-1", x: 30, y: 40, width: 80, height: 25 },
        { id: "shape-2", rotationDeg: 45 },
      ],
    });
    const objects = result.document.pages[0]!.objects as ShapeObject[];
    expect(objects[0]).toMatchObject({ x: 30, y: 40, width: 80, height: 25 });
    expect(objects[1]).toMatchObject({ x: 200, y: 20, rotationDeg: 45 });
    // Object identity outside the patch is untouched.
    expect(result.document.id).toBe("doc-1");
  });

  it("is one undo step for a multi-object resize and restores the exact previous geometry", () => {
    const doc = geometryDoc();
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    const before = JSON.parse(JSON.stringify(store.getDocument())) as Document;

    store.execute({
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [
        { id: "shape-1", x: 5, y: 7, width: 120, height: 60 },
        { id: "shape-2", x: 150, y: 7, width: 60, height: 60 },
      ],
    });
    expect(store.historySize).toBe(1);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.canUndo).toBe(false);

    store.redo();
    const redone = store.getDocument().pages[0]!.objects as ShapeObject[];
    expect(redone[0]).toMatchObject({ x: 5, y: 7, width: 120, height: 60 });
  });

  it("coalesces a continuous drag into a single undo entry", () => {
    const store = new DocumentStore({ initialDocument: geometryDoc(), now: () => 0 });
    const before = JSON.parse(JSON.stringify(store.getDocument())) as Document;
    for (let step = 1; step <= 5; step += 1) {
      store.execute({
        type: "SetObjectGeometry",
        pageId: "page-1",
        objects: [{ id: "shape-1", rotationDeg: step * 10 }],
      });
    }
    expect(store.historySize).toBe(1);
    store.undo();
    expect(store.getDocument()).toEqual(before);
  });

  it("rejects a text frame collapsed below its 1 pt minimum", () => {
    const doc = baseDoc({
      stories: { "story-1": story("story-1", [paragraph("p-1", ["hi"])]) },
      pages: [{ id: "page-1", objects: [textFrame("frame-1", "story-1")] }],
    });
    expectCommandError("invalid-geometry", () =>
      applyCommand(doc, {
        type: "SetObjectGeometry",
        pageId: "page-1",
        objects: [{ id: "frame-1", width: 0.5 }],
      }),
    );
  });

  it("rejects patches with non-geometry fields, no fields, and unknown objects", () => {
    const doc = geometryDoc();
    expectCommandError("invalid-command", () =>
      applyCommand(doc, {
        type: "SetObjectGeometry",
        pageId: "page-1",
        objects: [{ id: "shape-1", opacity: 0.5 } as never],
      }),
    );
    expectCommandError("invalid-command", () =>
      applyCommand(doc, {
        type: "SetObjectGeometry",
        pageId: "page-1",
        objects: [{ id: "shape-1" }],
      }),
    );
    expectCommandError("missing-object", () =>
      applyCommand(doc, {
        type: "SetObjectGeometry",
        pageId: "page-1",
        objects: [{ id: "ghost", x: 1 }],
      }),
    );
    expectCommandError("missing-page", () =>
      applyCommand(doc, {
        type: "SetObjectGeometry",
        pageId: "nope",
        objects: [{ id: "shape-1", x: 1 }],
      }),
    );
  });
});

describe("SetPageSetup and guide commands", () => {
  it("SetPageSetup toggles facingPages and undoes cleanly, rejecting invalid setups", () => {
    const start = baseDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({ type: "SetPageSetup", pageSetup: { facingPages: true } });
    expect(store.getDocument().pageSetup.facingPages).toBe(true);
    expect(store.undo()).toEqual(start);
    expect(store.getDocument().pageSetup.facingPages).toBe(false);

    expectCommandError("invalid-command", () =>
      applyCommand(start, { type: "SetPageSetup", pageSetup: {} }),
    );
    expectCommandError("invalid-command", () =>
      applyCommand(start, { type: "SetPageSetup", pageSetup: { widthPt: -10 } }),
    );
    expectCommandError("invalid-command", () =>
      applyCommand(start, { type: "SetPageSetup", pageSetup: { bogus: true } as never }),
    );
  });

  it("SetDocumentTitle renames the document in one undoable step and rejects non-strings", () => {
    const start = baseDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    store.execute({ type: "SetDocumentTitle", title: "Field Notes" });
    expect(store.getDocument().title).toBe("Field Notes");
    expect(store.historySize).toBe(1);

    store.undo();
    expect(store.getDocument().title).toBe("Untitled");
    store.redo();
    expect(store.getDocument().title).toBe("Field Notes");

    expectCommandError("invalid-command", () =>
      applyCommand(store.getDocument(), { type: "SetDocumentTitle", title: 42 } as never),
    );
  });

  it("AddGuide, MoveGuide (coalesced) and RemoveGuide round-trip through DocumentStore", () => {
    const start = baseDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    store.execute({
      type: "AddGuide",
      pageId: "page-1",
      guide: { id: "g1", axis: "x", positionPt: 90 },
    });
    expect(store.getDocument().pages[0]!.guides).toEqual([{ id: "g1", axis: "x", positionPt: 90 }]);
    expect(store.historySize).toBe(1);

    // Continuous drag of the same guide coalesces into one undo step.
    store.execute({ type: "MoveGuide", pageId: "page-1", guideId: "g1", positionPt: 120 });
    store.execute({ type: "MoveGuide", pageId: "page-1", guideId: "g1", positionPt: 180 });
    expect(store.historySize).toBe(2);
    expect(store.getDocument().pages[0]!.guides[0]!.positionPt).toBe(180);

    store.undo();
    expect(store.getDocument().pages[0]!.guides[0]!.positionPt).toBe(90);

    store.execute({ type: "RemoveGuide", pageId: "page-1", guideId: "g1" });
    expect(store.getDocument().pages[0]!.guides).toEqual([]);
    store.undo();
    expect(store.getDocument().pages[0]!.guides).toEqual([{ id: "g1", axis: "x", positionPt: 90 }]);

    expectCommandError("invalid-command", () =>
      applyCommand(store.getDocument(), {
        type: "AddGuide",
        pageId: "page-1",
        guide: { id: "g1", axis: "y", positionPt: 10 },
      }),
    );
    expectCommandError("missing-object", () =>
      applyCommand(store.getDocument(), {
        type: "MoveGuide",
        pageId: "page-1",
        guideId: "ghost",
        positionPt: 10,
      }),
    );
    expectCommandError("missing-object", () =>
      applyCommand(store.getDocument(), {
        type: "RemoveGuide",
        pageId: "page-1",
        guideId: "ghost",
      }),
    );
  });
});

describe("SetTableCellText", () => {
  const tableDoc = (extra: Record<string, unknown> = {}): Document =>
    baseDoc({ pages: [{ id: "page-1", objects: [tableObject("table-1", extra)] }] });

  function cellsOf(doc: Document): string[][] {
    const object = doc.pages[0]!.objects[0]!;
    if (object.type !== "table") throw new Error("fixture is not a table");
    return object.cells.map((row) => row.map((cell) => cell.text));
  }

  it("writes one cell's text and the inverse patches restore the document", () => {
    const start = tableDoc();
    const result = applyCommand(start, {
      type: "SetTableCellText",
      pageId: "page-1",
      objectId: "table-1",
      row: 1,
      column: 0,
      text: "Hello",
    });
    expect(cellsOf(result.document)).toEqual([
      ["A", "B"],
      ["Hello", "D"],
    ]);
    expect(result.patches.length).toBeGreaterThan(0);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("is a no-op with zero patches when the text is unchanged", () => {
    const start = tableDoc();
    const result = applyCommand(start, {
      type: "SetTableCellText",
      pageId: "page-1",
      objectId: "table-1",
      row: 0,
      column: 1,
      text: "B",
    });
    expect(cellsOf(result.document)).toEqual(cellsOf(start));
    expect(result.patches).toEqual([]);
  });

  it("rejects a target object that is not a table", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    expectCommandError("invalid-table", () =>
      applyCommand(doc, {
        type: "SetTableCellText",
        pageId: "page-1",
        objectId: "shape-1",
        row: 0,
        column: 0,
        text: "x",
      }),
    );
  });

  it("rejects a row or column outside the table grid", () => {
    const doc = tableDoc();
    for (const [row, column] of [
      [2, 0],
      [0, 2],
      [-1, 0],
    ] as const) {
      expectCommandError("invalid-cell", () =>
        applyCommand(doc, {
          type: "SetTableCellText",
          pageId: "page-1",
          objectId: "table-1",
          row,
          column,
          text: "x",
        }),
      );
    }
  });

  it("rejects a line break: a cell is a single line", () => {
    expectCommandError("invalid-cell", () =>
      applyCommand(tableDoc(), {
        type: "SetTableCellText",
        pageId: "page-1",
        objectId: "table-1",
        row: 0,
        column: 0,
        text: "a\nb",
      }),
    );
  });

  it("refuses a locked table", () => {
    expectCommandError("object-locked", () =>
      applyCommand(tableDoc({ locked: true }), {
        type: "SetTableCellText",
        pageId: "page-1",
        objectId: "table-1",
        row: 0,
        column: 0,
        text: "x",
      }),
    );
  });

  it("coalesces a typing burst on one cell into a single undo step", () => {
    const store = new DocumentStore({ initialDocument: tableDoc(), now: () => 0 });
    for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
      store.execute({
        type: "SetTableCellText",
        pageId: "page-1",
        objectId: "table-1",
        row: 0,
        column: 0,
        text,
      });
    }
    expect(store.historySize).toBe(1);
    expect(cellsOf(store.getDocument())[0]![0]!).toBe("Hello");
    // A different cell is its own undo step.
    store.execute({
      type: "SetTableCellText",
      pageId: "page-1",
      objectId: "table-1",
      row: 0,
      column: 1,
      text: "Bye",
    });
    expect(store.historySize).toBe(2);
    store.undo();
    expect(cellsOf(store.getDocument())[0]!).toEqual(["Hello", "B"]);
  });
});

/**
 * Slice 3 of #168: editing the table's *structure* — inserting and removing rows and columns.
 *
 * The two arrays that describe the grid (`colWidthsPt`/`rowHeightsPt`), the cell matrix and the
 * declared `rows`/`cols` counts must move together, or `validateDocument` reports a shape
 * mismatch and the layout engine measures a grid the document does not describe. The table's box
 * follows the tracks: `width`/`height` are the track sums, which is what the canvas paints and the
 * exporter fills.
 */
describe("table structure editing", () => {
  const tableDoc = (extra: Record<string, unknown> = {}): Document =>
    baseDoc({ pages: [{ id: "page-1", objects: [tableObject("table-1", extra)] }] });

  type Table = Extract<Document["pages"][number]["objects"][number], { type: "table" }>;

  function readTable(doc: Document): Table {
    const object = doc.pages[0]!.objects[0]!;
    if (object.type !== "table") throw new Error("fixture is not a table");
    return object;
  }

  function texts(doc: Document): string[][] {
    return readTable(doc).cells.map((row) => row.map((cell) => cell.text));
  }

  it("appends a row with the table's average row height and grows the box", () => {
    const start = tableDoc();
    const result = applyCommand(start, {
      type: "AddTableRow",
      pageId: "page-1",
      objectId: "table-1",
    });
    const table = readTable(result.document);
    expect(table.rows).toBe(3);
    expect(table.rowHeightsPt).toEqual([22, 22, 22]);
    expect(table.height).toBe(66);
    expect(texts(result.document)).toEqual([
      ["A", "B"],
      ["C", "D"],
      ["", ""],
    ]);
    expect(result.patches.length).toBeGreaterThan(0);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("inserts a row at the requested index and shifts the cells below it down", () => {
    const result = applyCommand(tableDoc(), {
      type: "AddTableRow",
      pageId: "page-1",
      objectId: "table-1",
      index: 1,
      sizePt: 30,
    });
    const table = readTable(result.document);
    expect(table.rowHeightsPt).toEqual([22, 30, 22]);
    expect(table.height).toBe(74);
    expect(texts(result.document)).toEqual([
      ["A", "B"],
      ["", ""],
      ["C", "D"],
    ]);
  });

  it("inserts a column in every row and grows the width by the new track", () => {
    const start = tableDoc();
    const result = applyCommand(start, {
      type: "AddTableColumn",
      pageId: "page-1",
      objectId: "table-1",
      index: 1,
      sizePt: 15,
    });
    const table = readTable(result.document);
    expect(table.cols).toBe(3);
    expect(table.colWidthsPt).toEqual([60, 15, 60]);
    expect(table.width).toBe(135);
    expect(texts(result.document)).toEqual([
      ["A", "", "B"],
      ["C", "", "D"],
    ]);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("removes a row or column and recomputes the box from the remaining tracks", () => {
    const removedRow = applyCommand(tableDoc(), {
      type: "RemoveTableRow",
      pageId: "page-1",
      objectId: "table-1",
      index: 1,
    });
    expect(readTable(removedRow.document).rowHeightsPt).toEqual([22]);
    expect(readTable(removedRow.document).height).toBe(22);
    expect(texts(removedRow.document)).toEqual([["A", "B"]]);

    const removedColumn = applyCommand(tableDoc(), {
      type: "RemoveTableColumn",
      pageId: "page-1",
      objectId: "table-1",
      index: 0,
    });
    expect(readTable(removedColumn.document).colWidthsPt).toEqual([60]);
    expect(readTable(removedColumn.document).width).toBe(60);
    expect(texts(removedColumn.document)).toEqual([["B"], ["D"]]);
  });

  it("keeps the document valid after a structural edit", () => {
    const grown = applyCommand(tableDoc(), {
      type: "AddTableColumn",
      pageId: "page-1",
      objectId: "table-1",
      index: 2,
    });
    expect(validateDocument(grown.document)).toEqual([]);
    const shrunk = applyCommand(grown.document, {
      type: "RemoveTableRow",
      pageId: "page-1",
      objectId: "table-1",
      index: 0,
    });
    expect(validateDocument(shrunk.document)).toEqual([]);
  });

  it("rejects a row index outside 0..rows and a column index outside 0..cols", () => {
    const doc = tableDoc();
    for (const index of [3, -1, 0.5]) {
      expectCommandError("invalid-cell", () =>
        applyCommand(doc, { type: "AddTableRow", pageId: "page-1", objectId: "table-1", index }),
      );
      expectCommandError("invalid-cell", () =>
        applyCommand(doc, {
          type: "RemoveTableColumn",
          pageId: "page-1",
          objectId: "table-1",
          index,
        }),
      );
    }
  });

  it("rejects a new track that is not a positive finite size", () => {
    for (const sizePt of [0, -4, Number.NaN]) {
      expectCommandError("invalid-geometry", () =>
        applyCommand(tableDoc(), {
          type: "AddTableColumn",
          pageId: "page-1",
          objectId: "table-1",
          sizePt,
        }),
      );
    }
  });

  it("refuses to remove the last row or the last column", () => {
    const oneCell = tableDoc({
      rows: 1,
      cols: 1,
      colWidthsPt: [120],
      rowHeightsPt: [44],
      cells: [[{ text: "A", style: {}, align: "left" }]],
    });
    expectCommandError("invalid-table", () =>
      applyCommand(oneCell, {
        type: "RemoveTableRow",
        pageId: "page-1",
        objectId: "table-1",
        index: 0,
      }),
    );
    expectCommandError("invalid-table", () =>
      applyCommand(oneCell, {
        type: "RemoveTableColumn",
        pageId: "page-1",
        objectId: "table-1",
        index: 0,
      }),
    );
  });

  it("refuses to grow a table past the 500 row/column cap", () => {
    const rows = Array.from({ length: 500 }, () => [
      { text: "", style: {}, align: "left" as const },
      { text: "", style: {}, align: "left" as const },
    ]);
    const full = tableDoc({
      rows: 500,
      rowHeightsPt: Array.from({ length: 500 }, () => 10),
      cells: rows,
      height: 5000,
    });
    expectCommandError("invalid-table", () =>
      applyCommand(full, { type: "AddTableRow", pageId: "page-1", objectId: "table-1" }),
    );
  });

  it("rejects a target that is not a table and a locked table", () => {
    const doc = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    expectCommandError("invalid-table", () =>
      applyCommand(doc, { type: "AddTableRow", pageId: "page-1", objectId: "shape-1" }),
    );
    expectCommandError("object-locked", () =>
      applyCommand(tableDoc({ locked: true }), {
        type: "AddTableColumn",
        pageId: "page-1",
        objectId: "table-1",
      }),
    );
  });

  it("resizes the grid to rows x cols, keeping the top-left block and rebuilding every description", () => {
    const start = tableDoc();
    const grown = applyCommand(start, {
      type: "ResizeTableGrid",
      pageId: "page-1",
      objectId: "table-1",
      rows: 3,
      cols: 3,
    });
    const table = readTable(grown.document);
    expect(table.rows).toBe(3);
    expect(table.cols).toBe(3);
    // New tracks take the average of the tracks being resized - 60 pt wide, 22 pt tall here - and
    // the box is the track sums, exactly as AddTableRow/AddTableColumn compute it.
    expect(table.colWidthsPt).toEqual([60, 60, 60]);
    expect(table.rowHeightsPt).toEqual([22, 22, 22]);
    expect(table.width).toBe(180);
    expect(table.height).toBe(66);
    expect(texts(grown.document)).toEqual([
      ["A", "B", ""],
      ["C", "D", ""],
      ["", "", ""],
    ]);
    // One edit, one patch set: the inverse restores the exact starting document.
    expect(applyPatches(grown.document, grown.inversePatches)).toEqual(start);
    expect(validateDocument(grown.document)).toEqual([]);

    const shrunk = applyCommand(grown.document, {
      type: "ResizeTableGrid",
      pageId: "page-1",
      objectId: "table-1",
      rows: 1,
      cols: 2,
    });
    expect(texts(shrunk.document)).toEqual([["A", "B"]]);
    expect(readTable(shrunk.document).rowHeightsPt).toEqual([22]);
    expect(readTable(shrunk.document).height).toBe(22);
    expect(validateDocument(shrunk.document)).toEqual([]);
  });

  it("is a no-op with zero patches when the resize lands on the current grid", () => {
    const same = applyCommand(tableDoc(), {
      type: "ResizeTableGrid",
      pageId: "page-1",
      objectId: "table-1",
      rows: 2,
      cols: 2,
    });
    expect(same.patches).toEqual([]);
    expect(same.inversePatches).toEqual([]);
  });

  it("rejects a resize outside 1..MAX_TABLE_DIMENSION and a locked table", () => {
    const doc = tableDoc();
    for (const [rows, cols] of [
      [0, 2],
      [2, 0],
      [2.5, 2],
      [501, 2],
      [2, 501],
    ] as const) {
      expectCommandError("invalid-geometry", () =>
        applyCommand(doc, {
          type: "ResizeTableGrid",
          pageId: "page-1",
          objectId: "table-1",
          rows,
          cols,
        }),
      );
    }
    expectCommandError("object-locked", () =>
      applyCommand(tableDoc({ locked: true }), {
        type: "ResizeTableGrid",
        pageId: "page-1",
        objectId: "table-1",
        rows: 3,
        cols: 3,
      }),
    );
  });

  it("undoes a grid resize as one step through the store", () => {
    const start = tableDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "ResizeTableGrid",
      pageId: "page-1",
      objectId: "table-1",
      rows: 3,
      cols: 1,
    });
    expect(readTable(store.getDocument()).rows).toBe(3);
    expect(store.historySize).toBe(1);
    expect(store.undo()).toEqual(start);
  });

  it("never coalesces structural edits: each insert is its own undo step", () => {
    const store = new DocumentStore({ initialDocument: tableDoc(), now: () => 0 });
    store.execute({ type: "AddTableRow", pageId: "page-1", objectId: "table-1" });
    store.execute({ type: "AddTableRow", pageId: "page-1", objectId: "table-1" });
    expect(store.historySize).toBe(2);
    expect(readTable(store.getDocument()).rows).toBe(4);
    store.undo();
    expect(readTable(store.getDocument()).rows).toBe(3);
    store.undo();
    expect(readTable(store.getDocument()).rows).toBe(2);
  });
});

describe("table reordering and merged cells (issue #168)", () => {
  type Table = Extract<Document["pages"][number]["objects"][number], { type: "table" }>;

  function tableDoc(cells: Table["cells"], extra: Record<string, unknown> = {}): Document {
    return baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            tableObject("table-1", {
              rows: cells.length,
              cols: cells[0]?.length ?? 0,
              rowHeightsPt: cells.map(() => 22),
              colWidthsPt: (cells[0] ?? []).map(() => 60),
              height: cells.length * 22,
              width: (cells[0]?.length ?? 0) * 60,
              cells,
              ...extra,
            }),
          ],
        },
      ],
    });
  }

  const cell = (text: string): Table["cells"][number][number] => ({
    text,
    style: {},
    align: "left",
  });

  function readTable(doc: Document): Table {
    const object = doc.pages[0]!.objects[0]!;
    if (object.type !== "table") throw new Error("fixture is not a table");
    return object;
  }

  function texts(doc: Document): string[][] {
    return readTable(doc).cells.map((row) => row.map((entry) => entry.text));
  }

  /** The plain-JSON form of a document: what an undo has to reproduce exactly. */
  function json(doc: Document): unknown {
    return JSON.parse(JSON.stringify(doc)) as unknown;
  }

  const threeByTwo = (extra: Record<string, unknown> = {}): Document =>
    tableDoc(
      [
        [cell("A"), cell("B")],
        [cell("C"), cell("D")],
        [cell("E"), cell("F")],
      ],
      {
        rowHeightsPt: [10, 20, 30],
        height: 60,
        ...extra,
      },
    );

  it("moves a row together with its height track and leaves the counts alone", () => {
    const start = threeByTwo();
    const result = applyCommand(start, {
      type: "MoveTableRow",
      pageId: "page-1",
      objectId: "table-1",
      fromIndex: 2,
      toIndex: 0,
    });
    const table = readTable(result.document);
    expect(table.rows).toBe(3);
    expect(table.rowHeightsPt).toEqual([30, 10, 20]);
    expect(table.height).toBe(60);
    expect(texts(result.document)).toEqual([
      ["E", "F"],
      ["A", "B"],
      ["C", "D"],
    ]);
    expect(validateDocument(result.document)).toEqual([]);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
    expect(json(applyPatches(result.document, result.inversePatches))).toEqual(json(start));
  });

  it("moves a column together with its width track and keeps every row rectangular", () => {
    const start = tableDoc(
      [
        [cell("A"), cell("B")],
        [cell("C"), cell("D")],
      ],
      { colWidthsPt: [40, 80], width: 120 },
    );
    const result = applyCommand(start, {
      type: "MoveTableColumn",
      pageId: "page-1",
      objectId: "table-1",
      fromIndex: 0,
      toIndex: 1,
    });
    const table = readTable(result.document);
    expect(table.cols).toBe(2);
    expect(table.colWidthsPt).toEqual([80, 40]);
    expect(table.width).toBe(120);
    expect(texts(result.document)).toEqual([
      ["B", "A"],
      ["D", "C"],
    ]);
    expect(validateDocument(result.document)).toEqual([]);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("is a no-op with zero patches when a move targets its own slot", () => {
    const same = applyCommand(threeByTwo(), {
      type: "MoveTableRow",
      pageId: "page-1",
      objectId: "table-1",
      fromIndex: 1,
      toIndex: 1,
    });
    expect(same.patches).toEqual([]);
    expect(same.inversePatches).toEqual([]);
  });

  it("refuses a reorder outside the grid or on a locked table", () => {
    const doc = threeByTwo();
    for (const [fromIndex, toIndex] of [
      [3, 0],
      [0, 3],
      [-1, 0],
      [0, 0.5],
    ] as const) {
      expectCommandError("invalid-geometry", () =>
        applyCommand(doc, {
          type: "MoveTableRow",
          pageId: "page-1",
          objectId: "table-1",
          fromIndex,
          toIndex,
        }),
      );
      expectCommandError("invalid-geometry", () =>
        applyCommand(doc, {
          type: "MoveTableColumn",
          pageId: "page-1",
          objectId: "table-1",
          fromIndex,
          toIndex,
        }),
      );
    }
    expectCommandError("object-locked", () =>
      applyCommand(threeByTwo({ locked: true }), {
        type: "MoveTableRow",
        pageId: "page-1",
        objectId: "table-1",
        fromIndex: 0,
        toIndex: 1,
      }),
    );
    expectCommandError("object-locked", () =>
      applyCommand(threeByTwo({ locked: true }), {
        type: "MoveTableColumn",
        pageId: "page-1",
        objectId: "table-1",
        fromIndex: 0,
        toIndex: 1,
      }),
    );
  });

  it("merges a 2x2 block into its anchor and split restores the original cells", () => {
    const start = tableDoc([
      [cell("A"), cell("B")],
      [cell("C"), cell("D")],
    ]);
    const merged = applyCommand(start, {
      type: "MergeTableCells",
      pageId: "page-1",
      objectId: "table-1",
      anchor: { row: 0, column: 0 },
      span: { rows: 2, cols: 2 },
    });
    const table = readTable(merged.document);
    // The anchor shows the runs in reading order, one space apart; the covered cells keep their
    // content so a split is lossless.
    expect(texts(merged.document)).toEqual([
      ["A B C D", "B"],
      ["C", "D"],
    ]);
    expect(table.cells[0]![0]!.span).toEqual({ rows: 2, cols: 2, anchorText: "A" });
    expect(table.rows).toBe(2);
    expect(table.cols).toBe(2);
    expect(validateDocument(merged.document)).toEqual([]);
    expect(applyPatches(merged.document, merged.inversePatches)).toEqual(start);

    const split = applyCommand(merged.document, {
      type: "SplitTableCell",
      pageId: "page-1",
      objectId: "table-1",
      row: 0,
      column: 0,
    });
    expect(texts(split.document)).toEqual([
      ["A", "B"],
      ["C", "D"],
    ]);
    expect(json(split.document)).toEqual(json(start));
    expect(validateDocument(split.document)).toEqual([]);
    expect(applyPatches(split.document, split.inversePatches)).toEqual(merged.document);
  });

  it("refuses a merge that does not fit, covers one cell, or overlaps another merge", () => {
    const doc = tableDoc([
      [cell("A"), cell("B")],
      [cell("C"), cell("D")],
    ]);
    expectCommandError("invalid-cell", () =>
      applyCommand(doc, {
        type: "MergeTableCells",
        pageId: "page-1",
        objectId: "table-1",
        anchor: { row: 2, column: 0 },
        span: { rows: 1, cols: 2 },
      }),
    );
    for (const span of [
      { rows: 3, cols: 1 },
      { rows: 1, cols: 3 },
      { rows: 1, cols: 1 },
      { rows: 0, cols: 2 },
      { rows: 1.5, cols: 2 },
    ] as const) {
      expectCommandError("invalid-geometry", () =>
        applyCommand(doc, {
          type: "MergeTableCells",
          pageId: "page-1",
          objectId: "table-1",
          anchor: { row: 0, column: 0 },
          span,
        }),
      );
    }

    const merged = applyCommand(doc, {
      type: "MergeTableCells",
      pageId: "page-1",
      objectId: "table-1",
      anchor: { row: 0, column: 0 },
      span: { rows: 2, cols: 2 },
    });
    // Covered cells carry no marker, so this block only intersects the recorded span rectangle.
    expectCommandError("invalid-cell", () =>
      applyCommand(merged.document, {
        type: "MergeTableCells",
        pageId: "page-1",
        objectId: "table-1",
        anchor: { row: 1, column: 0 },
        span: { rows: 1, cols: 2 },
      }),
    );
  });

  it("refuses a split of a cell that is not merged and a locked merge or split", () => {
    const doc = tableDoc([[cell("A"), cell("B")]]);
    expectCommandError("invalid-cell", () =>
      applyCommand(doc, {
        type: "SplitTableCell",
        pageId: "page-1",
        objectId: "table-1",
        row: 0,
        column: 0,
      }),
    );
    expectCommandError("invalid-cell", () =>
      applyCommand(doc, {
        type: "SplitTableCell",
        pageId: "page-1",
        objectId: "table-1",
        row: 5,
        column: 0,
      }),
    );
    expectCommandError("object-locked", () =>
      applyCommand(tableDoc([[cell("A"), cell("B")]], { locked: true }), {
        type: "MergeTableCells",
        pageId: "page-1",
        objectId: "table-1",
        anchor: { row: 0, column: 0 },
        span: { rows: 1, cols: 2 },
      }),
    );
    const merged = applyCommand(doc, {
      type: "MergeTableCells",
      pageId: "page-1",
      objectId: "table-1",
      anchor: { row: 0, column: 0 },
      span: { rows: 1, cols: 2 },
    });
    const lockedMerged = structuredClone(merged.document);
    const table = lockedMerged.pages[0]!.objects[0]!;
    if (table.type !== "table") throw new Error("fixture is not a table");
    table.locked = true;
    expectCommandError("object-locked", () =>
      applyCommand(lockedMerged, {
        type: "SplitTableCell",
        pageId: "page-1",
        objectId: "table-1",
        row: 0,
        column: 0,
      }),
    );
  });

  it("undoes a merge and a reorder as one step each through the store", () => {
    const start = threeByTwo();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "MoveTableRow",
      pageId: "page-1",
      objectId: "table-1",
      fromIndex: 0,
      toIndex: 2,
    });
    store.execute({
      type: "MergeTableCells",
      pageId: "page-1",
      objectId: "table-1",
      anchor: { row: 1, column: 0 },
      span: { rows: 1, cols: 2 },
    });
    expect(store.historySize).toBe(2);
    store.undo();
    store.undo();
    expect(json(store.getDocument())).toEqual(json(start));
  });
});

describe("master page lifecycle commands (issue #197)", () => {
  it("creates a master page and undo restores the exact prior document", () => {
    const start = masterDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const after = store.execute({
      type: "CreateMasterPage",
      masterPage: { id: "master-2", name: "Watermark", watermark: true, objects: [] },
    }).document;

    expect(after.masterPages["master-2"]).toEqual({
      id: "master-2",
      name: "Watermark",
      watermark: true,
      objects: [],
    });
    expect(validateDocument(after)).toEqual([]);
    expect(store.undo()).toEqual(start);
    expect(store.getDocument().masterPages).not.toHaveProperty("master-2");
    expect(store.redo()).toEqual(after);
  });

  it("rejects a duplicate master page id and leaves the document untouched", () => {
    const start = masterDoc();
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;
    expectCommandError("master-page-exists", () =>
      applyCommand(start, {
        type: "CreateMasterPage",
        masterPage: { id: "master-1", name: "Another", objects: [] },
      }),
    );
    expect(start).toEqual(snapshot);
    expect(snapshot.masterPages["master-1"]!.name).toBe("Primary");
  });

  it("validates the master page shape and refuses duplicate object ids", () => {
    const start = baseDoc({ pages: [{ id: "page-1", objects: [shape("shape-1")] }] });
    expectCommandError("invalid-master-page", () =>
      applyCommand(start, {
        type: "CreateMasterPage",
        masterPage: { id: "master-1", name: "", objects: [] },
      }),
    );
    expectCommandError("invalid-master-page", () =>
      applyCommand(start, {
        type: "CreateMasterPage",
        masterPage: { id: "master-1", name: "M", watermark: "yes", objects: [] },
      } as unknown as Command),
    );
    // An object id already used on a page cannot be reused on a master.
    expectCommandError("object-exists", () =>
      applyCommand(start, {
        type: "CreateMasterPage",
        masterPage: { id: "master-1", name: "M", objects: [shape("shape-1", 100)] },
      }),
    );
    // Two objects inside the new master may not share an id either.
    expectCommandError("object-exists", () =>
      applyCommand(start, {
        type: "CreateMasterPage",
        masterPage: {
          id: "master-1",
          name: "M",
          objects: [shape("frame-x"), shape("frame-x", 200)],
        },
      }),
    );
  });

  it("refuses a master page whose text frame names a missing story", () => {
    expectCommandError("missing-story", () =>
      applyCommand(baseDoc(), {
        type: "CreateMasterPage",
        masterPage: {
          id: "master-1",
          name: "M",
          objects: [textFrame("frame-m", "story-missing")],
        },
      }),
    );
  });

  it("renames and toggles the watermark, refusing invalid patches", () => {
    const start = masterDoc();
    const renamed = applyCommand(start, {
      type: "UpdateMasterPage",
      masterPageId: "master-1",
      patch: { name: "Secondary", watermark: true },
    });
    expect(renamed.document.masterPages["master-1"]!.name).toBe("Secondary");
    expect(renamed.document.masterPages["master-1"]!.watermark).toBe(true);
    expect(validateDocument(renamed.document)).toEqual([]);
    expect(applyPatches(renamed.document, renamed.inversePatches)).toEqual(start);

    expectCommandError("invalid-master-page", () =>
      applyCommand(start, {
        type: "UpdateMasterPage",
        masterPageId: "master-1",
        patch: { name: "" },
      }),
    );
    expectCommandError("invalid-master-page", () =>
      applyCommand(start, {
        type: "UpdateMasterPage",
        masterPageId: "master-1",
        patch: { id: "other" },
      } as unknown as Command),
    );
    expectCommandError("missing-master-page", () =>
      applyCommand(start, {
        type: "UpdateMasterPage",
        masterPageId: "ghost",
        patch: { name: "Ghost" },
      }),
    );
  });

  it("refuses to delete a master page a page still assigns, naming the page", () => {
    const start = assignedMasterDoc();
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;
    let message = "";
    try {
      applyCommand(start, { type: "DeleteMasterPage", masterPageId: "master-1" });
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).code).toBe("master-page-in-use");
      message = (error as CommandError).message;
    }
    expect(message).toContain('page "page-1"');
    expect(start).toEqual(snapshot);
    expect(validateDocument(start)).toEqual([]);
  });

  it("deletes an unreferenced master page, and clearing the assignment first keeps it valid", () => {
    const store = new DocumentStore({ initialDocument: assignedMasterDoc(), now: () => 0 });
    store.execute({ type: "AssignMasterPage", pageId: "page-1", masterPageId: null });
    expect(validateDocument(store.getDocument())).toEqual([]);
    const before = store.getDocument();

    store.execute({ type: "DeleteMasterPage", masterPageId: "master-1" });
    const after = store.getDocument();
    expect(after.masterPages).not.toHaveProperty("master-1");
    expect(validateDocument(after)).toEqual([]);

    expect(store.undo()).toEqual(before);
    expect(store.getDocument().masterPages["master-1"]!.name).toBe("Primary");
    expect(store.redo()).toEqual(after);
  });

  it("never coalesces creates or deletes: each is its own undo step", () => {
    const store = new DocumentStore({ initialDocument: masterDoc(), now: () => 0 });
    store.execute({
      type: "CreateMasterPage",
      masterPage: { id: "master-2", name: "Two", objects: [] },
    });
    store.execute({
      type: "CreateMasterPage",
      masterPage: { id: "master-3", name: "Three", objects: [] },
    });
    expect(store.historySize).toBe(2);

    store.execute({ type: "DeleteMasterPage", masterPageId: "master-2" });
    store.execute({ type: "DeleteMasterPage", masterPageId: "master-3" });
    expect(store.historySize).toBe(4);
    expect(store.getDocument().masterPages).not.toHaveProperty("master-3");
    store.undo();
    expect(store.getDocument().masterPages["master-3"]!.name).toBe("Three");
  });

  it("coalesces a renaming burst on one master into a single undo step", () => {
    const store = new DocumentStore({ initialDocument: masterDoc(), now: () => 100 });
    store.execute({
      type: "UpdateMasterPage",
      masterPageId: "master-1",
      patch: { name: "A" },
    });
    store.execute({
      type: "UpdateMasterPage",
      masterPageId: "master-1",
      patch: { name: "AB" },
    });
    expect(store.historySize).toBe(1);
    expect(store.getDocument().masterPages["master-1"]!.name).toBe("AB");
    expect(store.undo()!.masterPages["master-1"]!.name).toBe("Primary");
  });
});
