/**
 * Reusable object snippets for the Brand Kit (issue #222).
 *
 * What can break here is identity: a snippet copied twice must produce two disjoint object graphs
 * (object ids, story ids *and* image asset ids), and saving a logo must carry its asset bytes so
 * the snippet still renders after a reload, when the original document is gone. The tests build a
 * small real document, capture a shape + text + image selection, instantiate it with a counter as
 * the id source, and run the resulting `AddObjects` through the real engine to prove undo restores
 * the page byte-for-byte. Everything else runs against the in-memory repository, so no browser is
 * involved.
 */
import {
  DocumentStore,
  parseDocument,
  sha256Hex,
  type AssetEntry,
  type Document,
} from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  addSnippetCommand,
  captureSnippet,
  createMemorySnippetRepository,
  createSnippetStore,
  instantiateSnippet,
  isBrandSnippet,
} from "../../apps/web/src/state/brandKitSnippets.js";

const LOGO_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
);

const LOGO_ASSET: AssetEntry = {
  id: "asset_logo",
  filename: "logo.svg",
  mimeType: "image/svg+xml",
  sha256: sha256Hex(LOGO_BYTES),
};

function buildDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "snip-doc",
    title: "Snippets",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
    },
    assets: { asset_logo: LOGO_ASSET },
    styles: { paragraph: {}, character: {} },
    stories: {
      story_headline: {
        id: "story_headline",
        paragraphs: [{ id: "p1", runs: [{ text: "Acme" }] }],
      },
    },
    pages: [
      {
        id: "page_1",
        objects: [
          {
            id: "shape_bar",
            type: "shape",
            shapeKind: "rect",
            x: 10,
            y: 10,
            width: 120,
            height: 12,
            fillColor: "#1F6FEB",
            strokeWidthPt: 0,
          },
          {
            id: "text_headline",
            type: "text",
            x: 10,
            y: 30,
            width: 200,
            height: 40,
            storyId: "story_headline",
            strokeWidthPt: 0,
          },
          {
            id: "image_logo",
            type: "image",
            x: 240,
            y: 10,
            width: 80,
            height: 80,
            assetId: "asset_logo",
            strokeWidthPt: 0,
          },
        ],
      },
    ],
  });
}

/** A snippet id/object/story id source that makes assertions readable and collisions obvious. */
function counterIds(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `new_${next}`;
  };
}

describe("captureSnippet", () => {
  it("captures only the selected objects with their stories and image bytes", () => {
    const document = buildDocument();
    const page = document.pages[0]!;
    const selected = page.objects.filter((object) =>
      ["shape_bar", "text_headline", "image_logo"].includes(object.id),
    );

    const result = captureSnippet(document, selected, {
      name: "  Acme logo row  ",
      assetBytes: { asset_logo: LOGO_BYTES },
      newId: counterIds(),
      now: () => new Date("2026-12-22T10:00:00Z"),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const snippet = result.snippet;
    expect(snippet.name).toBe("Acme logo row");
    expect(snippet.createdAtIso).toBe("2026-12-22T10:00:00.000Z");
    expect(snippet.objects.map((object) => object.id)).toEqual([
      "shape_bar",
      "text_headline",
      "image_logo",
    ]);
    expect(Object.keys(snippet.stories)).toEqual(["story_headline"]);
    expect(snippet.assets.asset_logo?.entry).toEqual(LOGO_ASSET);
    expect(new TextDecoder().decode(snippet.assets.asset_logo?.bytes)).toBe(
      new TextDecoder().decode(LOGO_BYTES),
    );
    expect(isBrandSnippet(snippet)).toBe(true);
  });

  it("refuses an empty selection, a nameless snippet and an image without bytes", () => {
    const document = buildDocument();
    const image = document.pages[0]!.objects[2]!;

    expect(captureSnippet(document, [], { name: "Logo", assetBytes: {} })).toEqual({
      ok: false,
      error: "Select at least one object to save as a snippet.",
    });
    expect(
      captureSnippet(document, [image], { name: "   ", assetBytes: { asset_logo: LOGO_BYTES } }),
    ).toEqual({
      ok: false,
      error: "Give the snippet a name.",
    });
    expect(captureSnippet(document, [image], { name: "Logo", assetBytes: {} })).toEqual({
      ok: false,
      error: "The selection references an image with no stored bytes.",
    });
  });
});

describe("instantiateSnippet", () => {
  it("re-ids objects, group children, stories and assets without touching the snippet", () => {
    const document = buildDocument();
    const snippetResult = captureSnippet(document, document.pages[0]!.objects, {
      name: "All",
      assetBytes: { asset_logo: LOGO_BYTES },
      newId: () => "snippet_1",
    });
    if (!snippetResult.ok) throw new Error(snippetResult.error);
    const before = structuredClone(snippetResult.snippet);

    const instance = instantiateSnippet(snippetResult.snippet, { newId: counterIds() });
    const ids = instance.objects.map((object) => object.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("shape_bar");
    expect(Object.keys(instance.stories)).not.toContain("story_headline");
    expect(Object.keys(instance.assets)).not.toContain("asset_logo");
    const image = instance.objects[2]!;
    if (image.type !== "image") throw new Error("expected the image frame to survive capture");
    expect(instance.assets[image.assetId]).toBeDefined();
    expect(new TextDecoder().decode(instance.assetBytes[image.assetId]!)).toBe(
      new TextDecoder().decode(LOGO_BYTES),
    );
    expect(snippetResult.snippet).toEqual(before);
  });

  it("returns a valid, undoable AddObjects command that does not collide with page ids", () => {
    const document = buildDocument();
    const captured = captureSnippet(document, document.pages[0]!.objects, {
      name: "All",
      assetBytes: { asset_logo: LOGO_BYTES },
      newId: () => "snippet_1",
    });
    if (!captured.ok) throw new Error(captured.error);

    const { command } = addSnippetCommand(captured.snippet, {
      pageId: "page_1",
      newId: counterIds(),
    });
    const store = new DocumentStore({ initialDocument: document });
    store.execute(command);
    const after = store.getDocument();

    expect(after.pages[0]!.objects).toHaveLength(6);
    const ids = after.pages[0]!.objects.map((object) => object.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(after.assets)).toHaveLength(2);

    store.undo();
    expect(store.getDocument()).toEqual(document);
  });
});

describe("snippet repository and store", () => {
  it("round-trips snippets through the memory repository", async () => {
    const document = buildDocument();
    const captured = captureSnippet(document, [document.pages[0]!.objects[0]!], {
      name: "Bar",
      assetBytes: {},
      newId: () => "snippet_1",
    });
    if (!captured.ok) throw new Error(captured.error);
    const repository = createMemorySnippetRepository();
    const store = createSnippetStore(repository);

    await store.getState().save(captured.snippet);
    const reloaded = createSnippetStore(repository);
    await reloaded.getState().load();
    expect(reloaded.getState().snippets.map((snippet) => snippet.name)).toEqual(["Bar"]);

    await reloaded.getState().remove("snippet_1");
    await reloaded.getState().load();
    expect(reloaded.getState().snippets).toEqual([]);
  });

  it("rejects a corrupt record instead of letting it reach the canvas", () => {
    expect(isBrandSnippet(null)).toBe(false);
    expect(isBrandSnippet({ schemaVersion: 1, id: "x" })).toBe(false);
    const badObject = {
      schemaVersion: 1,
      id: "snippet_1",
      name: "Broken",
      createdAtIso: "2026-12-22T10:00:00.000Z",
      objects: [{ id: "nope", type: "shape" }],
      stories: {},
      assets: {},
    };
    expect(isBrandSnippet(badObject)).toBe(false);
  });

  it("keeps a failing repository from breaking the store", async () => {
    const store = createSnippetStore({
      list: () => Promise.reject(new Error("disk on fire")),
      put: () => Promise.reject(new Error("quota")),
      delete: () => Promise.reject(new Error("gone")),
    });
    await store.getState().load();
    expect(store.getState().error).toBe("disk on fire");
    expect(store.getState().snippets).toEqual([]);
  });
});
