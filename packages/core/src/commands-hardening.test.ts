/**
 * Hardening tests for the command engine (issue #148).
 *
 * These pin the checks that block property injection, cycle/lock/invariant bypasses and the
 * history-memory growth found while auditing `commands.ts`. Each block is grouped by the command
 * family it hardens.
 */
import { describe, expect, it } from "vitest";
import { type CommandErrorCode, applyCommand, CommandError, DocumentStore } from "./commands.js";
import { validateDocument } from "./invariants.js";
import { parseDocument, type Document, type Paragraph, type Story } from "./schema.js";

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

function paragraph(id: string, texts: string[]): Paragraph {
  return { id, runs: texts.map((text) => ({ text })) };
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

function shape(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: "shape", x: 10, y: 10, width: 100, height: 50, shapeKind: "rect", ...extra };
}

function expectCode(code: CommandErrorCode, run: () => unknown): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `expected a CommandError with code ${code}`).toBeInstanceOf(CommandError);
  expect((thrown as CommandError).code).toBe(code);
}

const styledDoc = (): Document =>
  baseDoc({
    stories: { "story-1": story("story-1", [paragraph("p-1", ["hello"])]) },
    pages: [
      {
        id: "page-1",
        objects: [shape("shape-1"), textFrame("frame-1", "story-1")],
      },
    ],
  });

describe("SetObjectStyle whitelist", () => {
  it("rejects an unknown style key instead of stripping it", () => {
    const doc = styledDoc();
    expectCode("invalid-style", () =>
      applyCommand(doc, {
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "shape-1",
        style: { bogusKey: 1 } as never,
      }),
    );
    // The document is untouched: a rejected command never mutates.
    expect(doc).toEqual(styledDoc());
  });

  it("rejects structural fields that would rewire the document graph", () => {
    const doc = styledDoc();
    const structural: Record<string, unknown>[] = [
      { storyId: "story-1" },
      { assetId: "asset-1" },
      { nextFrameId: "frame-1" },
      { prevFrameId: "frame-1" },
      { children: [] },
      { rows: 4 },
      { cols: 4 },
    ];
    for (const style of structural) {
      expectCode("invalid-style", () =>
        applyCommand(doc, {
          type: "SetObjectStyle",
          pageId: "page-1",
          objectId: style.storyId === undefined ? "shape-1" : "frame-1",
          style: style as never,
        }),
      );
    }
  });

  it("rejects geometry, which belongs to SetObjectGeometry/ResizeObject", () => {
    const doc = styledDoc();
    for (const style of [{ x: 1 }, { y: 1 }, { width: 5 }, { height: 5 }, { rotationDeg: 45 }]) {
      expectCode("invalid-style", () =>
        applyCommand(doc, {
          type: "SetObjectStyle",
          pageId: "page-1",
          objectId: "shape-1",
          style: style as never,
        }),
      );
    }
  });

  it("rejects a __proto__ key from parsed JSON without polluting Object.prototype", () => {
    const doc = styledDoc();
    const style = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expectCode("invalid-style", () =>
      applyCommand(doc, {
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "shape-1",
        style,
      }),
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("applies only whitelisted fields and keeps undo symmetric", () => {
    const doc = styledDoc();
    const start = JSON.parse(JSON.stringify(doc)) as Document;
    const result = applyCommand(doc, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: { fillColor: "#112233", opacity: 0.5 },
    });
    const changed = result.document.pages[0]!.objects[0]!;
    expect(changed).toMatchObject({ fillColor: "#112233", opacity: 0.5 });
    expect(validateDocument(result.document)).toEqual([]);

    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    store.execute({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: { fillColor: "#112233", opacity: 0.5 },
    });
    expect(store.undo()).toEqual(start);
  });

  it("refuses a style edit on a child of a locked group, but still toggles visibility", () => {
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
              width: 200,
              height: 200,
              locked: true,
              children: [shape("child-1")],
            },
          ],
        },
      ],
    });
    expectCode("object-locked", () =>
      applyCommand(doc, {
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "child-1",
        style: { opacity: 0.5 },
      }),
    );
    const toggled = applyCommand(doc, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "child-1",
      style: { visible: false },
    }).document;
    const group = toggled.pages[0]!.objects[0]!;
    expect(group.type === "group" && group.children[0]!.visible).toBe(false);
  });

  it("still converts a rectangle into a star (shapeKind stays styleable)", () => {
    const doc = styledDoc();
    const result = applyCommand(doc, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: { shapeKind: "star", starPoints: 5, starInnerRadiusRatio: 0.4 },
    });
    expect(result.document.pages[0]!.objects[0]).toMatchObject({
      shapeKind: "star",
      starPoints: 5,
    });
  });
});
