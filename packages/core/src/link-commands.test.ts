/**
 * Link commands (#487): `SetObjectLink` and `SetRunLink`.
 *
 * The command layer is the only thing that writes a link, so this file pins the four things that
 * matter for the UI above it: the patch is a one-field edit, the inverse patches restore the
 * document exactly (apply-then-undo identity), an invalid or locked target is refused without
 * touching anything, and the store's `canUndo`/`canRedo` flip around the command.
 *
 * A dangling `{ kind: "page" }` target is deliberately *not* a command failure: that is a
 * cross-object rule, and `validateDocument` reports it (`dangling-link-target`). Both halves are
 * asserted here so neither side drifts into owning the other's rule.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";

import {
  applyCommand,
  applyRunLink,
  CommandError,
  DocumentStore,
  runLinkAt,
  type Command,
} from "./commands.js";
import { validateDocument } from "./invariants.js";
import { parseDocument, type Document, type Paragraph, type ShapeObject } from "./schema.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function paragraph(id: string, texts: string[] | { text: string; link?: unknown }[]): Paragraph {
  return {
    id,
    runs: (texts as (string | { text: string })[]).map((entry) =>
      typeof entry === "string" ? { text: entry } : (entry as { text: string }),
    ),
  } as Paragraph;
}

/** One rect on page-1 plus a story with a single "Hello world" paragraph. */
function linkDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Links",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      guides: [],
    },
    stories: { "story-1": { id: "story-1", paragraphs: [paragraph("p-1", ["Hello world"])] } },
    pages: [
      {
        id: "page-1",
        objects: [
          { id: "rect-1", type: "shape", shapeKind: "rect", x: 10, y: 10, width: 100, height: 50 },
          {
            id: "frame-1",
            type: "text",
            x: 54,
            y: 54,
            width: 200,
            height: 100,
            storyId: "story-1",
          },
        ],
      },
      { id: "page-2", objects: [] },
    ],
  });
}

function shapeOf(doc: Document): ShapeObject {
  const shape = doc.pages[0]!.objects.find((object) => object.id === "rect-1");
  if (shape === undefined || shape.type !== "shape") throw new Error("rect-1 is not a shape");
  return shape;
}

const URL_LINK = { kind: "url", href: "https://example.com/news" } as const;

// ---------------------------------------------------------------------------------------------
// SetObjectLink
// ---------------------------------------------------------------------------------------------

describe("SetObjectLink", () => {
  it("writes only the link field, and undo restores the document exactly", () => {
    const before = linkDoc();
    const result = applyCommand(before, {
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: URL_LINK,
    });

    expect(shapeOf(result.document).link).toEqual(URL_LINK);
    // The patch set is the link and nothing else: one field, one undo step.
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]?.path.slice(-1)).toEqual(["link"]);

    const undone = applyPatches(result.document, result.inversePatches);
    expect(undone).toEqual(before);
    expect(JSON.stringify(undone)).toBe(JSON.stringify(before));
  });

  it("clears a link by deleting the key, so the object serialises as if it never had one", () => {
    const linked = applyCommand(linkDoc(), {
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: URL_LINK,
    }).document;
    const cleared = applyCommand(linked, {
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: null,
    });

    expect(Object.hasOwn(shapeOf(cleared.document), "link")).toBe(false);
    expect(JSON.stringify(shapeOf(cleared.document))).toBe(JSON.stringify(shapeOf(linkDoc())));
    // Undo brings the previous link back, still as a `link` key.
    expect(shapeOf(applyPatches(cleared.document, cleared.inversePatches)).link).toEqual(URL_LINK);
  });

  it("assigning the current link again is a no-op with no patches", () => {
    const linked = applyCommand(linkDoc(), {
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: URL_LINK,
    }).document;
    const again = applyCommand(linked, {
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: { ...URL_LINK },
    });
    expect(again.document).toBe(linked);
    expect(again.patches).toEqual([]);
  });

  it("accepts a page link to a missing page — that rule belongs to validateDocument", () => {
    const result = applyCommand(linkDoc(), {
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: { kind: "page", pageId: "page-does-not-exist" },
    });
    expect(shapeOf(result.document).link).toEqual({
      kind: "page",
      pageId: "page-does-not-exist",
    });
    const codes = validateDocument(result.document).map((violation) => violation.code);
    expect(codes).toContain("dangling-link-target");
  });

  it("refuses a disallowed scheme and leaves the document untouched", () => {
    const before = linkDoc();
    expect(() =>
      applyCommand(before, {
        type: "SetObjectLink",
        pageId: "page-1",
        objectId: "rect-1",
        link: { kind: "url", href: "javascript:alert(1)" } as never,
      }),
    ).toThrow(CommandError);
    expect(JSON.stringify(before)).toBe(JSON.stringify(linkDoc()));
  });

  it("refuses a locked object", () => {
    const doc = parseDocument({
      ...(linkDoc() as unknown as Record<string, unknown>),
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "rect-1",
              type: "shape",
              shapeKind: "rect",
              x: 10,
              y: 10,
              width: 100,
              height: 50,
              locked: true,
            },
          ],
        },
      ],
    });
    try {
      applyCommand(doc, {
        type: "SetObjectLink",
        pageId: "page-1",
        objectId: "rect-1",
        link: URL_LINK,
      });
      throw new Error("expected SetObjectLink to refuse a locked object");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).code).toBe("object-locked");
    }
  });

  it("fails with a typed error for a missing object", () => {
    try {
      applyCommand(linkDoc(), {
        type: "SetObjectLink",
        pageId: "page-1",
        objectId: "nope",
        link: URL_LINK,
      });
      throw new Error("expected SetObjectLink to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).code).toBe("missing-object");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SetRunLink
// ---------------------------------------------------------------------------------------------

describe("SetRunLink", () => {
  it("links only the selected characters by splitting the run, and undo restores it exactly", () => {
    const before = linkDoc();
    // "Hello world": linking "hello" (0..5) must keep " world" as its own unlinked run.
    const result = applyCommand(before, {
      type: "SetRunLink",
      storyId: "story-1",
      start16: 0,
      end16: 5,
      link: URL_LINK,
    });

    const runs = result.document.stories["story-1"]!.paragraphs[0]!.runs;
    expect(runs).toEqual([{ text: "Hello", link: URL_LINK }, { text: " world" }]);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(before);
  });

  it("clears the link from the covered runs and deletes the key", () => {
    const linked = applyCommand(linkDoc(), {
      type: "SetRunLink",
      storyId: "story-1",
      start16: 6,
      end16: 11,
      link: URL_LINK,
    }).document;
    const cleared = applyCommand(linked, {
      type: "SetRunLink",
      storyId: "story-1",
      start16: 6,
      end16: 11,
      link: null,
    });
    const runs = cleared.document.stories["story-1"]!.paragraphs[0]!.runs;
    for (const run of runs) expect(Object.hasOwn(run, "link")).toBe(false);
    expect(JSON.stringify(cleared.document)).toBe(JSON.stringify(linkDoc()));

    const undone = applyPatches(cleared.document, cleared.inversePatches);
    expect(undone).toEqual(linked);
  });

  it("refuses a collapsed range instead of linking a caret", () => {
    try {
      applyCommand(linkDoc(), {
        type: "SetRunLink",
        storyId: "story-1",
        start16: 4,
        end16: 4,
        link: URL_LINK,
      });
      throw new Error("expected SetRunLink to refuse a caret");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).code).toBe("invalid-command");
    }
  });

  it("fails with a typed error for a missing story", () => {
    try {
      applyCommand(linkDoc(), {
        type: "SetRunLink",
        storyId: "nope",
        start16: 0,
        end16: 1,
        link: URL_LINK,
      });
      throw new Error("expected SetRunLink to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).code).toBe("missing-story");
    }
  });

  it("reads back what runLinkAt reports over a range", () => {
    const paragraphs = linkDoc().stories["story-1"]!.paragraphs;
    expect(runLinkAt(paragraphs, 0, 5)).toEqual({ kind: "none" });

    const linked = applyCommand(linkDoc(), {
      type: "SetRunLink",
      storyId: "story-1",
      start16: 0,
      end16: 5,
      link: URL_LINK,
    }).document.stories["story-1"]!.paragraphs;
    expect(runLinkAt(linked, 0, 5)).toEqual({ kind: "link", link: URL_LINK });
    // A range that straddles the link boundary is mixed, never the first run's value.
    expect(runLinkAt(linked, 3, 8)).toEqual({ kind: "mixed" });
  });

  it("applyRunLink leaves an out-of-story range untouched", () => {
    const paragraphs = linkDoc().stories["story-1"]!.paragraphs;
    expect(applyRunLink(paragraphs, 999, 1000, URL_LINK)).toEqual(paragraphs);
  });
});

// ---------------------------------------------------------------------------------------------
// Store history — canUndo / canRedo flip around the new commands
// ---------------------------------------------------------------------------------------------

describe("document store history", () => {
  it("flips canUndo/canRedo around SetObjectLink", () => {
    const store = new DocumentStore({ initialDocument: linkDoc(), now: () => 0 });
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(false);

    store.execute({
      type: "SetObjectLink",
      pageId: "page-1",
      objectId: "rect-1",
      link: URL_LINK,
    });
    expect(store.canUndo).toBe(true);
    expect(store.canRedo).toBe(false);
    expect(shapeOf(store.getDocument()).link).toEqual(URL_LINK);

    const undone = store.undo();
    expect(undone).not.toBeNull();
    expect(shapeOf(undone!).link).toBeUndefined();
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(true);

    const redone = store.redo();
    expect(shapeOf(redone!).link).toEqual(URL_LINK);
    expect(store.canUndo).toBe(true);
    expect(store.canRedo).toBe(false);
  });

  it("flips canUndo/canRedo around SetRunLink, one undo step per link action", () => {
    const store = new DocumentStore({ initialDocument: linkDoc(), now: () => 0 });
    const link: Command = {
      type: "SetRunLink",
      storyId: "story-1",
      start16: 0,
      end16: 5,
      link: URL_LINK,
    };
    store.execute(link);
    store.execute({ ...link, link: null });
    // Two discrete link edits are two undo steps even inside the coalescing window.
    expect(store.historySize).toBe(2);
    expect(store.canUndo).toBe(true);

    store.undo();
    expect(store.getDocument().stories["story-1"]!.paragraphs[0]!.runs).toEqual([
      { text: "Hello", link: URL_LINK },
      { text: " world" },
    ]);
    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(linkDoc()));
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(true);
  });
});
