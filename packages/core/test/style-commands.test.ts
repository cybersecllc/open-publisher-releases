import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  CommandError,
  DocumentStore,
  parseDocument,
  resolveRunStyle,
  type Command,
  type CommandErrorCode,
  type Document,
  type Paragraph,
} from "@opub/core";

function namedStylesDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Named styles",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    styles: {
      paragraph: {
        body: { id: "body", name: "Body", fontSizePt: 18, color: "#111111" },
      },
      character: {
        accent: { id: "accent", name: "Accent", fontFamily: "AccentFace", color: "#ff0000" },
        // Referenced by nothing, so DeleteStyle may remove it.
        spare: { id: "spare", name: "Spare" },
      },
    },
    stories: {
      s1: {
        id: "s1",
        paragraphs: [
          {
            id: "p1",
            styleId: "body",
            runs: [{ text: "plain" }, { text: "accented", styleId: "accent" }],
          },
        ],
      },
    },
    pages: [{ id: "page-1", objects: [] }],
  });
}

function paragraph(doc: Document): Paragraph {
  return doc.stories["s1"]!.paragraphs[0]!;
}

function expectCommandError(code: CommandErrorCode, fn: () => unknown): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `expected a CommandError with code "${code}"`).toBeInstanceOf(CommandError);
  expect((thrown as CommandError).code).toBe(code);
}

describe("SetParagraphStyleCharacterStyle", () => {
  it("associates a paragraph style with a character style and changes dependent text", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const before = resolveRunStyle(store.getDocument(), paragraph(start), { text: "plain" });
    expect(before.fontFamily).toBe("Inter");

    store.execute({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: "accent",
    });

    const doc = store.getDocument();
    expect(doc.styles.paragraph["body"]!.characterStyleId).toBe("accent");
    const after = resolveRunStyle(doc, paragraph(doc), { text: "plain" });
    expect(after.fontFamily).toBe("AccentFace");
    expect(after.color).toBe("#ff0000");
    // `accent` sets no size, so the paragraph style's own size still applies.
    expect(after.fontSizePt).toBe(18);
  });

  it("is undo-exact: undo restores a document that never had the key", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: "accent",
    });
    const after = store.getDocument();
    const reverted = store.undo();
    expect(reverted).toEqual(start);
    expect("characterStyleId" in reverted!.styles.paragraph["body"]!).toBe(false);
    expect(store.redo()).toEqual(after);
  });

  it("null clears the association, and undo brings it back", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: "accent",
    });
    const associated = store.getDocument();
    store.execute({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: null,
    });
    expect("characterStyleId" in store.getDocument().styles.paragraph["body"]!).toBe(false);
    expect(
      resolveRunStyle(store.getDocument(), paragraph(store.getDocument()), { text: "x" }).color,
    ).toBe("#111111");
    expect(store.undo()).toEqual(associated);
  });

  it("rejects unknown style ids and leaves the document untouched", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    expectCommandError("missing-style", () =>
      store.execute({
        type: "SetParagraphStyleCharacterStyle",
        paragraphStyleId: "ghost",
        characterStyleId: "accent",
      }),
    );
    expectCommandError("missing-style", () =>
      store.execute({
        type: "SetParagraphStyleCharacterStyle",
        paragraphStyleId: "body",
        characterStyleId: "ghost",
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "SetParagraphStyleCharacterStyle",
        paragraphStyleId: "body",
        characterStyleId: "",
      }),
    );
    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });
});

describe("UpdateNamedStyle", () => {
  it("updating a character style changes how dependent runs resolve", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const run = paragraph(start).runs[1]!;
    // `accent` sets no size: the run still inherits the paragraph style's 18, not the default.
    expect(resolveRunStyle(start, paragraph(start), run).fontSizePt).toBe(18);

    store.execute({
      type: "UpdateNamedStyle",
      styleKind: "character",
      styleId: "accent",
      style: { fontFamily: "NewFace", fontSizePt: 30 },
    });

    const doc = store.getDocument();
    expect(doc.styles.character["accent"]).toEqual({
      id: "accent",
      name: "Accent",
      fontFamily: "NewFace",
      color: "#ff0000",
      fontSizePt: 30,
    });
    const resolved = resolveRunStyle(doc, paragraph(doc), run);
    expect(resolved.fontFamily).toBe("NewFace");
    expect(resolved.fontSizePt).toBe(30);
    // Untouched runs keep resolving through the paragraph style.
    expect(resolveRunStyle(doc, paragraph(doc), { text: "plain" }).fontSizePt).toBe(18);
  });

  it("updating a paragraph style changes its resolution and is undo-exact", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { name: "Body large", fontSizePt: 24, align: "center" },
    });
    const doc = store.getDocument();
    expect(doc.styles.paragraph["body"]!.name).toBe("Body large");
    expect(resolveRunStyle(doc, paragraph(doc), { text: "x" }).fontSizePt).toBe(24);

    const reverted = store.undo();
    expect(reverted).toEqual(start);
    expect(resolveRunStyle(reverted!, paragraph(reverted!), { text: "x" }).fontSizePt).toBe(18);
  });

  it("can point a paragraph style at a character style, subject to referential integrity", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { characterStyleId: "accent" },
    });
    expect(
      resolveRunStyle(store.getDocument(), paragraph(store.getDocument()), { text: "x" })
        .fontFamily,
    ).toBe("AccentFace");
    expect(store.undo()).toEqual(start);

    expectCommandError("invalid-style", () =>
      store.execute({
        type: "UpdateNamedStyle",
        styleKind: "paragraph",
        styleId: "body",
        style: { characterStyleId: "ghost" },
      }),
    );
    expect(store.getDocument()).toEqual(start);
  });

  it("produces valid Immer patches whose inverse restores the starting document", () => {
    for (const command of [
      {
        type: "UpdateNamedStyle",
        styleKind: "character",
        styleId: "accent",
        style: { color: "#00ff00" },
      },
      {
        type: "UpdateNamedStyle",
        styleKind: "paragraph",
        styleId: "body",
        style: { lineHeight: 1.5 },
      },
      {
        type: "SetParagraphStyleCharacterStyle",
        paragraphStyleId: "body",
        characterStyleId: "accent",
      },
    ] satisfies Command[]) {
      const start = namedStylesDoc();
      const result = applyCommand(start, command);
      expect(result.patches.length).toBeGreaterThan(0);
      expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
    }
  });

  it("rejects an unchanged id, unknown fields, invalid values and missing styles", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    expectCommandError("invalid-style", () =>
      store.execute({
        type: "UpdateNamedStyle",
        styleKind: "paragraph",
        styleId: "body",
        style: { id: "other" },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "UpdateNamedStyle",
        styleKind: "paragraph",
        styleId: "body",
        style: { alias: "typo" },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "UpdateNamedStyle",
        styleKind: "paragraph",
        styleId: "body",
        style: { fontSizePt: 0 },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "UpdateNamedStyle",
        styleKind: "character",
        styleId: "accent",
        style: { fontWeight: 500 },
      }),
    );
    expectCommandError("missing-style", () =>
      store.execute({
        type: "UpdateNamedStyle",
        styleKind: "character",
        styleId: "ghost",
        style: { color: "#00ff00" },
      }),
    );

    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });
});

describe("CreateStyle", () => {
  it("creates a character style that runs can use, and undo removes the entry exactly", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    store.execute({
      type: "CreateStyle",
      styleKind: "character",
      style: { id: "note", name: "Note", fontFamily: "NoteFace", color: "#00ff00" },
    });

    const doc = store.getDocument();
    expect(doc.styles.character["note"]).toEqual({
      id: "note",
      name: "Note",
      fontFamily: "NoteFace",
      color: "#00ff00",
    });
    expect(
      resolveRunStyle(doc, paragraph(doc), { text: "fresh", styleId: "note" }).fontFamily,
    ).toBe("NoteFace");

    const reverted = store.undo();
    expect(reverted).toEqual(start);
    expect("note" in reverted!.styles.character).toBe(false);
    expect(store.redo()).toEqual(doc);
  });

  it("creates a paragraph style that points at an existing character style", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "CreateStyle",
      styleKind: "paragraph",
      style: { id: "quote", name: "Quote", characterStyleId: "accent", fontSizePt: 9 },
    });

    const doc = store.getDocument();
    expect(doc.styles.paragraph["quote"]).toEqual({
      id: "quote",
      name: "Quote",
      characterStyleId: "accent",
      fontSizePt: 9,
    });
    expect(store.undo()).toEqual(start);
  });

  it("refuses duplicate ids, unknown fields, invalid values and dangling references", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    expectCommandError("style-exists", () =>
      store.execute({
        type: "CreateStyle",
        styleKind: "character",
        style: { id: "accent", name: "Accent again" },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "CreateStyle",
        styleKind: "character",
        style: { id: "typo", name: "Typo", alias: "not-a-field" },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "CreateStyle",
        styleKind: "character",
        style: { id: "nameless", name: "" },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "CreateStyle",
        styleKind: "character",
        style: { name: "No id" },
      }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({
        type: "CreateStyle",
        styleKind: "paragraph",
        style: { id: "dangling", name: "Dangling", characterStyleId: "ghost" },
      }),
    );
    expectCommandError("invalid-command", () =>
      store.execute({
        type: "CreateStyle",
        styleKind: "table",
        style: { id: "nope", name: "Nope" },
      } as unknown as Command),
    );

    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });

  it("produces valid Immer patches whose inverse removes the created entry", () => {
    const start = namedStylesDoc();
    const result = applyCommand(start, {
      type: "CreateStyle",
      styleKind: "paragraph",
      style: { id: "caption", name: "Caption", fontSizePt: 8 },
    });
    expect(result.patches.length).toBeGreaterThan(0);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
    expect("caption" in result.document.styles.paragraph).toBe(true);
  });
});

describe("DeleteStyle", () => {
  it("removes an unreferenced style cleanly and undo restores the entry", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({ type: "DeleteStyle", styleKind: "character", styleId: "spare" });

    const doc = store.getDocument();
    expect("spare" in doc.styles.character).toBe(false);
    expect(Object.keys(doc.styles.character)).toEqual(["accent"]);

    const reverted = store.undo();
    expect(reverted).toEqual(start);
    expect(reverted!.styles.character["spare"]).toEqual({ id: "spare", name: "Spare" });
    expect(store.redo()).toEqual(doc);
  });

  it("removes an unreferenced paragraph style cleanly", () => {
    const start = namedStylesDoc();
    const withOrphan = applyCommand(start, {
      type: "CreateStyle",
      styleKind: "paragraph",
      style: { id: "orphan", name: "Orphan" },
    }).document;
    const store = new DocumentStore({ initialDocument: withOrphan, now: () => 0 });
    store.execute({ type: "DeleteStyle", styleKind: "paragraph", styleId: "orphan" });
    expect("orphan" in store.getDocument().styles.paragraph).toBe(false);
    expect(store.undo()).toEqual(withOrphan);
  });

  it("refuses to delete a character style still referenced by a run (style-in-use)", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    expectCommandError("style-in-use", () =>
      store.execute({ type: "DeleteStyle", styleKind: "character", styleId: "accent" }),
    );
    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });

  it("refuses to delete a character style referenced by a paragraph style (style-in-use)", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    // Point `body` at `accent`, then make the only run stop using it: the paragraph style alone
    // still holds the reference.
    store.execute({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: "accent",
    });
    store.execute({
      type: "UpdateText",
      storyId: "s1",
      paragraphs: [{ id: "p1", styleId: "body", runs: [{ text: "plain" }] }],
    });
    const beforeDelete = store.getDocument();
    expectCommandError("style-in-use", () =>
      store.execute({ type: "DeleteStyle", styleKind: "character", styleId: "accent" }),
    );
    expect(store.getDocument()).toEqual(beforeDelete);
  });

  it("refuses to delete a paragraph style still referenced by a paragraph (style-in-use)", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    expectCommandError("style-in-use", () =>
      store.execute({ type: "DeleteStyle", styleKind: "paragraph", styleId: "body" }),
    );
    expect(store.getDocument()).toEqual(start);
  });

  it("rejects an unknown style id with missing-style and leaves the document untouched", () => {
    const start = namedStylesDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    expectCommandError("missing-style", () =>
      store.execute({ type: "DeleteStyle", styleKind: "character", styleId: "ghost" }),
    );
    expectCommandError("missing-style", () =>
      store.execute({ type: "DeleteStyle", styleKind: "paragraph", styleId: "" }),
    );
    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });

  it("produces valid Immer patches whose inverse restores the deleted entry", () => {
    const start = namedStylesDoc();
    const result = applyCommand(start, {
      type: "DeleteStyle",
      styleKind: "character",
      styleId: "spare",
    });
    expect(result.patches.length).toBeGreaterThan(0);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
    expect("spare" in result.document.styles.character).toBe(false);
  });
});

/**
 * `ApplyNamedStyle` is the "apply" leg of the issue-#51 style triad: create/update/delete name a
 * style, and this command points existing paragraphs and runs at it (or clears the pointer with
 * `null`). Nothing in the document is copied — the cascade in `resolveRunStyle` does the rest, so
 * editing the style later keeps every dependent paragraph in sync.
 */
describe("ApplyNamedStyle", () => {
  function applyDoc(): Document {
    return parseDocument({
      schemaVersion: 1,
      id: "doc-2",
      title: "Apply named styles",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      },
      styles: {
        paragraph: {
          body: { id: "body", name: "Body", fontSizePt: 11 },
          heading: { id: "heading", name: "Heading", fontSizePt: 24, fontWeight: 700 },
        },
        character: {
          accent: { id: "accent", name: "Accent", color: "#ff0000" },
          muted: { id: "muted", name: "Muted", color: "#888888", italic: true },
        },
      },
      stories: {
        s2: {
          id: "s2",
          paragraphs: [
            {
              id: "a",
              styleId: "body",
              runs: [{ text: "one" }, { text: "two", styleId: "accent" }, { text: "three" }],
            },
            { id: "b", runs: [{ text: "four" }] },
          ],
        },
      },
      pages: [{ id: "page-1", objects: [] }],
    });
  }

  function storyParagraph(document: Document, index: number): Paragraph {
    return document.stories["s2"]!.paragraphs[index]!;
  }

  it("applies a character style to the selected runs and re-resolves only those runs", () => {
    const start = applyDoc();
    const result = applyCommand(start, {
      type: "ApplyNamedStyle",
      styleKind: "character",
      storyId: "s2",
      paragraphIds: ["a"],
      runIndices: [0, 2],
      styleId: "muted",
    });

    const runs = storyParagraph(result.document, 0).runs;
    expect(runs.map((run) => run.styleId)).toEqual(["muted", "accent", "muted"]);

    const first = resolveRunStyle(result.document, storyParagraph(result.document, 0), runs[0]!);
    expect(first.italic).toBe(true);
    expect(first.color).toBe("#888888");
    expect(first.fontSizePt).toBe(11); // inherited from the paragraph style, untouched
    // The run that was not selected keeps its own style.
    const middle = resolveRunStyle(result.document, storyParagraph(result.document, 0), runs[1]!);
    expect(middle.color).toBe("#ff0000");
    expect(middle.italic).toBe(false);
  });

  it("applies a paragraph style to the selected paragraphs and re-resolves their runs", () => {
    const start = applyDoc();
    const result = applyCommand(start, {
      type: "ApplyNamedStyle",
      styleKind: "paragraph",
      storyId: "s2",
      paragraphIds: ["b"],
      styleId: "heading",
    });

    expect(storyParagraph(result.document, 1).styleId).toBe("heading");
    // Paragraph 0 was not selected.
    expect(storyParagraph(result.document, 0).styleId).toBe("body");

    const retitled = resolveRunStyle(
      result.document,
      storyParagraph(result.document, 1),
      storyParagraph(result.document, 1).runs[0]!,
    );
    expect(retitled.fontSizePt).toBe(24);
    expect(retitled.fontWeight).toBe(700);
  });

  it("defaults to every run in the paragraph when runIndices is omitted", () => {
    const start = applyDoc();
    const result = applyCommand(start, {
      type: "ApplyNamedStyle",
      styleKind: "character",
      storyId: "s2",
      paragraphIds: ["a"],
      styleId: "muted",
    });
    expect(storyParagraph(result.document, 0).runs.map((run) => run.styleId)).toEqual([
      "muted",
      "muted",
      "muted",
    ]);
  });

  it("clears the reference with null and undo restores the exact previous JSON", () => {
    const start = applyDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const before = JSON.stringify(store.getDocument());

    store.execute({
      type: "ApplyNamedStyle",
      styleKind: "character",
      storyId: "s2",
      paragraphIds: ["a"],
      runIndices: [1],
      styleId: null,
    });
    const cleared = storyParagraph(store.getDocument(), 0).runs[1]!;
    expect("styleId" in cleared).toBe(false);

    const undone = store.undo();
    expect(undone).not.toBeNull();
    // `toEqual` treats a present-but-undefined key as equal; JSON equality does not.
    expect(JSON.stringify(store.getDocument())).toBe(before);

    store.redo();
    expect("styleId" in storyParagraph(store.getDocument(), 0).runs[1]!).toBe(false);
  });

  it("round-trips through undo and redo with the exact document JSON", () => {
    const start = applyDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const before = JSON.stringify(start);

    store.execute({
      type: "ApplyNamedStyle",
      styleKind: "paragraph",
      storyId: "s2",
      paragraphIds: ["a", "b"],
      styleId: "heading",
    });
    const applied = JSON.stringify(store.getDocument());
    expect(applied).not.toBe(before);
    expect(store.historySize).toBe(1);

    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(before);
    store.redo();
    expect(JSON.stringify(store.getDocument())).toBe(applied);
  });

  it("produces valid Immer patches whose inverse restores the starting document", () => {
    const start = applyDoc();
    const result = applyCommand(start, {
      type: "ApplyNamedStyle",
      styleKind: "character",
      storyId: "s2",
      paragraphIds: ["a"],
      runIndices: [0],
      styleId: "muted",
    });
    expect(result.patches.length).toBeGreaterThan(0);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("coalesces repeated applications of the same style but starts a new undo step for a different style", () => {
    const store = new DocumentStore({ initialDocument: applyDoc(), now: () => 0 });
    const apply = (styleId: string) => () =>
      store.execute({
        type: "ApplyNamedStyle",
        styleKind: "character",
        storyId: "s2",
        paragraphIds: ["a"],
        runIndices: [0],
        styleId,
      });

    apply("muted")();
    apply("muted")();
    expect(store.historySize).toBe(1);
    apply("accent")();
    expect(store.historySize).toBe(2);
  });

  it("rejects unknown styles, bad selections and kind mismatches, leaving everything untouched", () => {
    const start = applyDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const base = {
      type: "ApplyNamedStyle" as const,
      styleKind: "character" as const,
      storyId: "s2",
      paragraphIds: ["a"],
    };

    // Unknown style id (and a character id used as a paragraph style).
    expectCommandError("missing-style", () => store.execute({ ...base, styleId: "ghost" }));
    expectCommandError("missing-style", () =>
      store.execute({ ...base, styleKind: "paragraph", styleId: "accent" }),
    );
    // Empty / unknown / duplicate / non-string paragraph selections. A paragraph id is stable, so
    // an id that is gone is `missing-paragraph` rather than a silently skipped position.
    expectCommandError("invalid-command", () =>
      store.execute({ ...base, paragraphIds: [], styleId: "muted" }),
    );
    expectCommandError("missing-paragraph", () =>
      store.execute({ ...base, paragraphIds: ["zzz"], styleId: "muted" }),
    );
    expectCommandError("invalid-command", () =>
      store.execute({ ...base, paragraphIds: ["a", "a"], styleId: "muted" }),
    );
    expectCommandError("invalid-command", () =>
      store.execute({ ...base, paragraphIds: [0 as unknown as string], styleId: "muted" }),
    );
    // A run index pinned to nothing in one of the selected paragraphs ("b" has a single run).
    expectCommandError("invalid-command", () =>
      store.execute({ ...base, paragraphIds: ["a", "b"], runIndices: [2], styleId: "muted" }),
    );
    // Negative and duplicate run indices.
    expectCommandError("invalid-command", () =>
      store.execute({ ...base, runIndices: [-1], styleId: "muted" }),
    );
    expectCommandError("invalid-command", () =>
      store.execute({ ...base, runIndices: [1, 1], styleId: "muted" }),
    );
    // runIndices belong to character styles only.
    expectCommandError("invalid-command", () =>
      store.execute({
        ...base,
        styleKind: "paragraph",
        runIndices: [0],
        styleId: "heading",
      }),
    );
    // Unknown story, and a non-string/null style id.
    expectCommandError("missing-story", () =>
      store.execute({ ...base, storyId: "nope", styleId: "muted" }),
    );
    expectCommandError("invalid-style", () =>
      store.execute({ ...base, styleId: 42 as unknown as string }),
    );

    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });
});
