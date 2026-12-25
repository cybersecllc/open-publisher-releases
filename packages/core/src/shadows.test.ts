/**
 * Soft drop shadow on shapes and frames (issue #223), core slice.
 *
 * The field is optional and defaults to `null`, so every existing `.opub` document parses
 * unchanged. A shadow edit is one typed `SetObjectStyle` command, and applying then undoing it is
 * the identity — the guarantee every style command has to keep.
 */
import { describe, expect, it } from "vitest";

import { DocumentStore, applyCommand } from "./commands.js";
import { ShadowSchema, parseDocument, type Document } from "./schema.js";

function baseDoc(objects: Record<string, unknown>[]): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "shadow-doc",
    title: "Shadows",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: { "story-1": { id: "story-1", paragraphs: [{ id: "p-1", runs: [{ text: "hi" }] }] } },
    pages: [{ id: "page-1", objects }],
  });
}

const SHADOW = { offsetXPt: 2, offsetYPt: 4, blurPt: 8, color: "#00000040" };

const OBJECTS = [
  { id: "shape-1", type: "shape", x: 10, y: 10, width: 100, height: 50, shapeKind: "rect" },
  { id: "image-1", type: "image", x: 10, y: 90, width: 120, height: 80, assetId: "asset-1" },
  {
    id: "frame-1",
    type: "text",
    x: 10,
    y: 200,
    width: 120,
    height: 80,
    storyId: "story-1",
  },
];

describe("shadow schema", () => {
  it("defaults to null on an existing document's shape, image and text frame", () => {
    const doc = baseDoc(OBJECTS);
    for (const object of doc.pages[0]!.objects) {
      expect(object).toHaveProperty("shadow", null);
    }
  });

  it("parses a shadow with point offsets, blur and an alpha colour", () => {
    const doc = baseDoc([{ ...OBJECTS[0], shadow: SHADOW }]);
    expect(doc.pages[0]!.objects[0]).toMatchObject({ shadow: SHADOW });
    expect(ShadowSchema.parse(SHADOW)).toEqual(SHADOW);
  });

  it("rejects a negative blur and a non-hex colour", () => {
    expect(ShadowSchema.safeParse({ ...SHADOW, blurPt: -1 }).success).toBe(false);
    expect(ShadowSchema.safeParse({ ...SHADOW, color: "rgba(0,0,0,0.5)" }).success).toBe(false);
  });
});

describe("SetObjectStyle { shadow }", () => {
  it.each(["shape", "image", "text"])(
    "styles and un-styles a %s object symmetrically",
    (kind: string) => {
      const index = kind === "shape" ? 0 : kind === "image" ? 1 : 2;
      const doc = baseDoc(OBJECTS);
      const start = JSON.parse(JSON.stringify(doc)) as Document;
      const objectId = OBJECTS[index]!.id!;

      const applied = applyCommand(doc, {
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId,
        style: { shadow: SHADOW },
      });
      expect(applied.document.pages[0]!.objects[index]).toMatchObject({ shadow: SHADOW });
      expect(applied.patches.length).toBeGreaterThan(0);

      const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
      store.execute({
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId,
        style: { shadow: SHADOW },
      });
      expect(store.undo()).toEqual(start);
    },
  );

  it("clears a shadow with null", () => {
    const doc = baseDoc([{ ...OBJECTS[0], shadow: SHADOW }]);
    const cleared = applyCommand(doc, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: { shadow: null },
    });
    expect(cleared.document.pages[0]!.objects[0]).toMatchObject({ shadow: null });
  });

  it("rejects a malformed shadow instead of stripping it", () => {
    const doc = baseDoc([OBJECTS[0]!]);
    expect(() =>
      applyCommand(doc, {
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "shape-1",
        style: { shadow: { offsetXPt: "far" } },
      }),
    ).toThrow(/merged object is invalid/u);
  });
});
