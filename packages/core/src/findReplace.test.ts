import { describe, expect, it } from "vitest";
import { applyCommand, type Command, DocumentStore } from "./commands.js";
import {
  findDocumentMatches,
  replaceAllMatches,
  replaceMatch,
  type FindMatch,
} from "./findReplace.js";
import { parseDocument, type Document, type Paragraph } from "./schema.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function paragraph(
  id: string,
  runs: { text: string; italic?: boolean; color?: string }[],
): Paragraph {
  return { id, runs };
}

function pageFixture(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-find",
    title: "Find & replace",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      "story-a": {
        id: "story-a",
        paragraphs: [
          paragraph("p1", [
            { text: "Hello " },
            { text: "cat", italic: true },
            { text: " and concatenate. Cat!" },
          ]),
        ],
      },
      "story-b": {
        id: "story-b",
        paragraphs: [paragraph("p2", [{ text: "A second cat on page two." }])],
      },
      "story-locked": {
        id: "story-locked",
        paragraphs: [paragraph("p3", [{ text: "A locked cat." }])],
      },
      "story-orphan": {
        id: "story-orphan",
        paragraphs: [paragraph("p4", [{ text: "A cat no frame paints." }])],
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "frame-1",
            type: "text",
            x: 54,
            y: 54,
            width: 200,
            height: 100,
            storyId: "story-a",
          },
          {
            id: "frame-locked",
            type: "text",
            x: 54,
            y: 200,
            width: 200,
            height: 100,
            storyId: "story-locked",
            locked: true,
          },
        ],
      },
      {
        id: "page-2",
        objects: [
          {
            id: "frame-2",
            type: "text",
            x: 54,
            y: 54,
            width: 200,
            height: 100,
            storyId: "story-b",
          },
        ],
      },
    ],
  });
}

function joined(doc: Document, storyId: string, paragraphIndex = 0): string {
  return doc.stories[storyId]!.paragraphs[paragraphIndex]!.runs.map((run) => run.text).join("");
}

// ---------------------------------------------------------------------------------------------
// findDocumentMatches
// ---------------------------------------------------------------------------------------------

describe("findDocumentMatches", () => {
  it("finds matches across pages in page order and maps them to a page and frame", () => {
    const result = findDocumentMatches(pageFixture(), "cat");
    expect(result.matches.map((match) => [match.storyId, match.pageIndex, match.frameId])).toEqual([
      ["story-a", 0, "frame-1"],
      ["story-a", 0, "frame-1"],
      ["story-a", 0, "frame-1"],
      ["story-b", 1, "frame-2"],
    ]);
    expect(result.matches.map((match) => match.text)).toEqual(["cat", "cat", "Cat", "cat"]);
    expect(result.skippedLocked).toBe(1);
    expect(result.skippedLockedStories).toBe(1);
  });

  it("does not search a story no frame paints", () => {
    const stories = findDocumentMatches(pageFixture(), "cat").matches.map((match) => match.storyId);
    expect(stories).not.toContain("story-orphan");
  });

  it("honours the case-sensitive option", () => {
    const result = findDocumentMatches(pageFixture(), "cat", { caseSensitive: true });
    expect(result.matches.map((match) => match.text)).toEqual(["cat", "cat", "cat"]);
  });

  it("honours the whole-word option", () => {
    const result = findDocumentMatches(pageFixture(), "cat", { wholeWord: true });
    // "concatenate" contains "cat" but is not a word match; "Cat" still matches case-insensitively.
    expect(result.matches).toHaveLength(3);
    expect(result.matches.map((match) => match.text)).toEqual(["cat", "Cat", "cat"]);

    const caseSensitive = findDocumentMatches(pageFixture(), "cat", {
      wholeWord: true,
      caseSensitive: true,
    });
    expect(caseSensitive.matches.map((match) => match.text)).toEqual(["cat", "cat"]);
  });

  it("never matches inside a reserved layout token", () => {
    const doc = parseDocument({
      ...pageFixture(),
      stories: {
        "story-a": {
          id: "story-a",
          paragraphs: [paragraph("p1", [{ text: "Page {{pageNumber}} of {{pageCount}}" }])],
        },
      },
    });
    expect(findDocumentMatches(doc, "pageNumber").matches).toHaveLength(0);
    expect(findDocumentMatches(doc, "{{").matches).toHaveLength(0);
    expect(findDocumentMatches(doc, "Page").matches).toHaveLength(1);
  });

  it("returns nothing for an empty query", () => {
    const result = findDocumentMatches(pageFixture(), "");
    expect(result.matches).toEqual([]);
    expect(result.skippedLocked).toBe(0);
  });

  it("finds a phrase split across runs", () => {
    const doc = parseDocument({
      ...pageFixture(),
      stories: {
        "story-a": {
          id: "story-a",
          paragraphs: [paragraph("p1", [{ text: "one " }, { text: "two three" }])],
        },
      },
    });
    const result = findDocumentMatches(doc, "two three");
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ start: 4, end: 13, text: "two three" });
  });
});

// ---------------------------------------------------------------------------------------------
// replaceMatch
// ---------------------------------------------------------------------------------------------

describe("replaceMatch", () => {
  it("returns an UpdateText that preserves the run's formatting", () => {
    const doc = pageFixture();
    const match = findDocumentMatches(doc, "cat", { caseSensitive: true }).matches[0]!;
    const command = replaceMatch(doc, match, "dog");
    expect(command).not.toBeNull();
    expect(command!.type).toBe("UpdateText");

    const applied = applyCommand(doc, command!);
    expect(joined(applied.document, "story-a")).toBe("Hello dog and concatenate. Cat!");

    const runs = applied.document.stories["story-a"]!.paragraphs[0]!.runs;
    expect(runs[1]).toMatchObject({ text: "dog", italic: true });
    // Every run the match did not touch is unchanged.
    expect(runs[0]!.text).toBe("Hello ");
    expect(runs[2]!.text).toBe(" and concatenate. Cat!");
  });

  it("keeps the first run's formatting when the match spans runs", () => {
    const doc = parseDocument({
      ...pageFixture(),
      stories: {
        "story-a": {
          id: "story-a",
          paragraphs: [
            paragraph("p1", [
              { text: "Find " },
              { text: "me ac", italic: true },
              { text: "ross runs", color: "#ff0000" },
            ]),
          ],
        },
      },
    });
    const match = findDocumentMatches(doc, "me across").matches[0]!;
    const command = replaceMatch(doc, match, "ME ACROSS");
    expect(command).not.toBeNull();
    const applied = applyCommand(doc, command!);
    expect(joined(applied.document, "story-a")).toBe("Find ME ACROSS runs");
    const runs = applied.document.stories["story-a"]!.paragraphs[0]!.runs;
    expect(runs[1]).toMatchObject({ text: "ME ACROSS", italic: true });
    expect(runs[2]!.text).toBe(" runs");
    expect(runs[2]!.color).toBe("#ff0000");
  });

  it("refuses a stale match and a locked story", () => {
    const doc = pageFixture();
    const match = findDocumentMatches(doc, "cat").matches[0]!;
    const stale: FindMatch = { ...match, start: match.start + 1 };
    expect(replaceMatch(doc, stale, "dog")).toBeNull();

    const locked: FindMatch = {
      ...match,
      storyId: "story-locked",
      paragraphId: "p3",
      start: 9,
      end: 12,
      text: "cat",
      pageIndex: 0,
      frameId: "frame-locked",
    };
    expect(replaceMatch(doc, locked, "dog")).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// replaceAllMatches
// ---------------------------------------------------------------------------------------------

describe("replaceAllMatches", () => {
  it("returns one command per changed story and skips locked ones", () => {
    const doc = pageFixture();
    const result = replaceAllMatches(doc, "cat", "dog", { wholeWord: true });
    expect(result.commands.map((command) => command.storyId)).toEqual(["story-a", "story-b"]);
    expect(result.replaced).toBe(3);
    expect(result.skippedLocked).toBe(1);

    let next = doc;
    for (const command of result.commands) next = applyCommand(next, command).document;
    expect(joined(next, "story-a")).toBe("Hello dog and concatenate. dog!");
    expect(joined(next, "story-b")).toBe("A second dog on page two.");
    // A locked frame's story is inherited-locked: untouched and counted.
    expect(joined(next, "story-locked")).toBe("A locked cat.");
  });

  it("is one undo step through the store's batch entry", () => {
    const doc = pageFixture();
    const store = new DocumentStore({ initialDocument: doc });
    const result = replaceAllMatches(doc, "cat", "dog", { wholeWord: true });
    store.executeBatch(result.commands as readonly Command[]);

    expect(store.historySize).toBe(1);
    expect(joined(store.getDocument(), "story-a")).toBe("Hello dog and concatenate. dog!");
    expect(joined(store.getDocument(), "story-b")).toBe("A second dog on page two.");

    const undone = store.undo();
    expect(undone).not.toBeNull();
    expect(joined(undone!, "story-a")).toBe("Hello cat and concatenate. Cat!");
    expect(joined(undone!, "story-b")).toBe("A second cat on page two.");

    const redone = store.redo();
    expect(joined(redone!, "story-a")).toBe("Hello dog and concatenate. dog!");
  });

  it("records no history when nothing matches", () => {
    const store = new DocumentStore({ initialDocument: pageFixture() });
    const result = replaceAllMatches(store.getDocument(), "zebra", "horse");
    expect(result.commands).toEqual([]);
    store.executeBatch(result.commands as readonly Command[]);
    expect(store.historySize).toBe(0);
  });

  it("leaves the document and history untouched when a command in the batch fails", () => {
    const store = new DocumentStore({ initialDocument: pageFixture() });
    const before = store.getDocument();
    const commands = replaceAllMatches(store.getDocument(), "cat", "dog").commands;
    expect(() =>
      store.executeBatch([
        ...commands,
        { type: "UpdateText", storyId: "missing-story", paragraphs: [] },
      ]),
    ).toThrow();
    expect(store.getDocument()).toBe(before);
    expect(store.historySize).toBe(0);
    expect(store.canUndo).toBe(false);
  });
});
