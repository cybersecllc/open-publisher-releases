/**
 * `SetDocumentMetadata` and `SetImageAltText` (#494): the typed commands behind the metadata panel
 * and the Inspector's alt-text field.
 *
 * Everything runs through the real engine, so the properties the architecture asks for are asserted
 * rather than assumed: the input document is never mutated, the forward and inverse Immer patches
 * restore the exact starting JSON, execute-then-undo is the identity (including the case where the
 * metadata block did not exist before), and redo re-applies the same document.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  CommandError,
  DocumentStore,
  parseDocument,
  validateDocument,
  type CommandErrorCode,
  type Document,
  type ImageFrameObject,
} from "@opub/core";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-meta",
    title: "Metadata",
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

function imageDoc(extra: Record<string, unknown> = {}): Document {
  return baseDoc({
    assets: {
      img1: {
        id: "img1",
        filename: "img1.png",
        mimeType: "image/png",
        widthPx: 2,
        heightPx: 2,
        sha256: "a".repeat(64),
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "photo",
            type: "image",
            x: 10,
            y: 10,
            width: 50,
            height: 50,
            assetId: "img1",
            ...extra,
          },
        ],
      },
    ],
  });
}

function imageObject(doc: Document, id = "photo"): ImageFrameObject {
  const object = doc.pages[0]?.objects.find((candidate) => candidate.id === id);
  if (object === undefined || object.type !== "image") throw new Error(`no image ${id}`);
  return object;
}

function expectCommandError(code: CommandErrorCode, attempt: () => unknown): void {
  let thrown: unknown;
  try {
    attempt();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CommandError);
  expect((thrown as CommandError).code).toBe(code);
}

/** A store whose clock advances one second per call, so nothing coalesces by accident. */
function makeStore(doc: Document): DocumentStore {
  let time = 0;
  return new DocumentStore({ initialDocument: doc, now: () => (time += 1000) });
}

/** A store whose clock stands still, so same-key commands land inside the coalescing window. */
function typingStore(doc: Document): DocumentStore {
  return new DocumentStore({ initialDocument: doc, now: () => 0, coalesceWindowMs: 10_000 });
}

// ---------------------------------------------------------------------------------------------
// SetDocumentMetadata
// ---------------------------------------------------------------------------------------------

describe("SetDocumentMetadata (#494)", () => {
  it("creates a complete block from the schema defaults when the document has none", () => {
    const doc = baseDoc();
    const { document } = applyCommand(doc, {
      type: "SetDocumentMetadata",
      metadata: { title: "Annual report" },
    });

    expect(doc.metadata).toBeUndefined();
    expect(document.metadata).toEqual({
      title: "Annual report",
      author: "",
      subject: "",
      keywords: [],
      language: "en-US",
    });
    expect(validateDocument(document)).toEqual([]);
  });

  it("writes only the fields it names, keeping the rest of the block", () => {
    const doc = baseDoc({
      metadata: {
        title: "Kept",
        author: "Ada",
        subject: "Finances",
        keywords: ["budget"],
        language: "en-GB",
      },
    });
    const { document } = applyCommand(doc, {
      type: "SetDocumentMetadata",
      metadata: { author: "Grace", keywords: ["q4", "plan"] },
    });

    expect(document.metadata).toEqual({
      title: "Kept",
      author: "Grace",
      subject: "Finances",
      keywords: ["q4", "plan"],
      language: "en-GB",
    });
  });

  it("trims through the schema rather than storing raw input", () => {
    const { document } = applyCommand(baseDoc(), {
      type: "SetDocumentMetadata",
      metadata: { title: "  Trimmed  ", keywords: ["  one  ", " two "] },
    });
    expect(document.metadata?.title).toBe("Trimmed");
    expect(document.metadata?.keywords).toEqual(["one", "two"]);
  });

  it("refuses a language tag that is not BCP-47-ish and leaves the document untouched", () => {
    const doc = baseDoc({ metadata: { title: "Kept" } });
    expectCommandError("invalid-command", () =>
      applyCommand(doc, { type: "SetDocumentMetadata", metadata: { language: "not a tag" } }),
    );
    expect(doc.metadata).toEqual({
      title: "Kept",
      author: "",
      subject: "",
      keywords: [],
      language: "en-US",
    });
  });

  it("produces Immer patches whose inverse restores the exact starting JSON", () => {
    const doc = baseDoc();
    const before = JSON.stringify(doc);
    const result = applyCommand(doc, {
      type: "SetDocumentMetadata",
      metadata: { title: "Round trip" },
    });

    expect(result.patches.length).toBeGreaterThan(0);
    expect(JSON.stringify(doc)).toBe(before); // pure: the input is never mutated
    expect(applyPatches(doc, result.inversePatches)).toEqual(doc);
    expect(JSON.stringify(applyPatches(doc, result.inversePatches))).toBe(before);
  });

  it("is execute-then-undo-then-redo symmetric through the store", () => {
    const doc = baseDoc();
    const store = makeStore(doc);

    store.execute({ type: "SetDocumentMetadata", metadata: { title: "First", author: "Ada" } });
    const after = store.getDocument();
    expect(after.metadata?.title).toBe("First");

    expect(store.undo()).toEqual(doc);
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(doc));
    expect(store.getDocument().metadata).toBeUndefined();

    expect(store.redo()).toEqual(after);
    expect(store.getDocument().metadata).toEqual(after.metadata);
  });

  it("coalesces a burst on one field but keeps a different field a separate undo step", () => {
    const store = typingStore(baseDoc());
    store.execute({ type: "SetDocumentMetadata", metadata: { title: "A" } });
    store.execute({ type: "SetDocumentMetadata", metadata: { title: "AB" } });
    store.execute({ type: "SetDocumentMetadata", metadata: { title: "ABC" } });
    expect(store.historySize).toBe(1);

    store.execute({ type: "SetDocumentMetadata", metadata: { author: "Ada" } });
    expect(store.historySize).toBe(2);

    store.undo();
    expect(store.getDocument().metadata).toMatchObject({ title: "ABC", author: "" });
    store.undo();
    expect(store.getDocument().metadata).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// SetImageAltText
// ---------------------------------------------------------------------------------------------

describe("SetImageAltText (#494)", () => {
  it("writes trimmed alt text on an image frame", () => {
    const doc = imageDoc();
    const { document } = applyCommand(doc, {
      type: "SetImageAltText",
      pageId: "page-1",
      objectId: "photo",
      altText: "  A red square  ",
    });

    expect(imageObject(document).altText).toBe("A red square");
    expect(imageObject(doc).altText).toBeUndefined(); // pure
    expect(validateDocument(document)).toEqual([]);
  });

  it("clears the field with null or an empty string, never storing an empty alt", () => {
    for (const altText of [null, "", "   "]) {
      const doc = imageDoc({ altText: "Old text" });
      const { document } = applyCommand(doc, {
        type: "SetImageAltText",
        pageId: "page-1",
        objectId: "photo",
        altText,
      });
      expect(imageObject(document)).not.toHaveProperty("altText");
      expect(JSON.stringify(imageObject(document))).not.toContain("altText");
    }
  });

  it("undo restores the exact JSON for both setting and clearing", () => {
    const withoutAlt = imageDoc();
    const setResult = applyCommand(withoutAlt, {
      type: "SetImageAltText",
      pageId: "page-1",
      objectId: "photo",
      altText: "A red square",
    });
    expect(JSON.stringify(applyPatches(setResult.document, setResult.inversePatches))).toBe(
      JSON.stringify(withoutAlt),
    );

    const withAlt = imageDoc({ altText: "A red square" });
    const clearResult = applyCommand(withAlt, {
      type: "SetImageAltText",
      pageId: "page-1",
      objectId: "photo",
      altText: null,
    });
    expect(imageObject(clearResult.document)).not.toHaveProperty("altText");
    expect(applyPatches(clearResult.document, clearResult.inversePatches)).toEqual(withAlt);
  });

  it("is execute-then-undo-then-redo symmetric through the store", () => {
    const doc = imageDoc();
    const store = makeStore(doc);

    store.execute({
      type: "SetImageAltText",
      pageId: "page-1",
      objectId: "photo",
      altText: "A red square",
    });
    const after = store.getDocument();

    expect(store.undo()).toEqual(doc);
    expect(imageObject(store.getDocument())).not.toHaveProperty("altText");
    expect(store.redo()).toEqual(after);
    expect(imageObject(store.getDocument()).altText).toBe("A red square");
  });

  it("coalesces a typing burst on one frame into a single undo step", () => {
    const store = typingStore(imageDoc());
    for (const altText of ["A", "A ", "A r", "A red"]) {
      store.execute({ type: "SetImageAltText", pageId: "page-1", objectId: "photo", altText });
    }
    expect(store.historySize).toBe(1);
    expect(imageObject(store.getDocument()).altText).toBe("A red");
    store.undo();
    expect(store.getDocument().metadata).toBeUndefined();
    expect(imageObject(store.getDocument())).not.toHaveProperty("altText");
  });

  it("refuses text over the schema cap instead of truncating it", () => {
    const doc = imageDoc();
    expectCommandError("invalid-image", () =>
      applyCommand(doc, {
        type: "SetImageAltText",
        pageId: "page-1",
        objectId: "photo",
        altText: "x".repeat(2001),
      }),
    );
    expect(imageObject(doc)).not.toHaveProperty("altText");
  });

  it("refuses a non-image object and a missing object with the typed errors", () => {
    const doc = baseDoc({
      pages: [
        {
          id: "page-1",
          objects: [
            { id: "box", type: "shape", x: 0, y: 0, width: 10, height: 10, shapeKind: "rect" },
          ],
        },
      ],
    });
    expectCommandError("not-image-frame", () =>
      applyCommand(doc, {
        type: "SetImageAltText",
        pageId: "page-1",
        objectId: "box",
        altText: "nope",
      }),
    );
    expectCommandError("missing-object", () =>
      applyCommand(doc, {
        type: "SetImageAltText",
        pageId: "page-1",
        objectId: "absent",
        altText: "nope",
      }),
    );
  });

  it("replays identically from its JSON form (commands stay plain JSON)", () => {
    const doc = imageDoc();
    const command = {
      type: "SetImageAltText" as const,
      pageId: "page-1",
      objectId: "photo",
      altText: "A red square",
    };
    const roundTripped = JSON.parse(JSON.stringify(command)) as typeof command;
    expect(applyCommand(doc, roundTripped)).toEqual(applyCommand(doc, command));
  });
});
