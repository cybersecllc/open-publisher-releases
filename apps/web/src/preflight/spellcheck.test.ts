import { DocumentSchema, DocumentStore, type Document, type Paragraph } from "@opub/core";
import { TEMPLATE_IDS, createTemplate } from "@opub/templates";
import { describe, expect, it } from "vitest";

import {
  DICTIONARY_WORD_COUNT,
  checkSpelling,
  editDistance,
  parseWordList,
  paragraphText,
  replacementCommand,
  suggestWords,
} from "./spellcheck.js";
import { createStarterDocument } from "../state/starterDocument.js";
import {
  addToUserDictionary,
  loadUserDictionary,
  type SpellIgnoreStorage,
} from "./spellIgnores.js";

/**
 * Issue #491: the offline checker flags prose, never markup, and a Replace is one undoable
 * command that keeps run formatting. These tests drive `checkSpelling` and `replacementCommand`
 * only — no layout, no DOM, no network — which is the contract the panel relies on.
 */

const PAGE_SETUP = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
  bleedPt: 0,
};

function paragraph(id: string, runs: Paragraph["runs"]): Paragraph {
  return { id, runs };
}

/** One text frame on page 1, painting `storyId`. */
function documentWith(
  paragraphs: readonly Paragraph[],
  options: { storyId?: string; locked?: boolean; name?: string; framed?: boolean } = {},
): Document {
  const storyId = options.storyId ?? "story-1";
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "doc-1",
    title: "Spell",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    stories: { [storyId]: { id: storyId, paragraphs } },
    pages: [
      {
        id: "page-1",
        objects:
          options.framed === false
            ? []
            : [
                {
                  id: "frame-1",
                  type: "text",
                  name: options.name,
                  x: 54,
                  y: 54,
                  width: 300,
                  height: 200,
                  storyId,
                  locked: options.locked ?? false,
                },
              ],
      },
    ],
  });
}

describe("checkSpelling", () => {
  it("flags a misspelling with its frame and the closest dictionary word", () => {
    const doc = documentWith([paragraph("para-1", [{ text: "Please recieve the proof." }])], {
      name: "Body",
    });

    const issues = checkSpelling(doc);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      text: "recieve",
      pageIndex: 0,
      frameId: "frame-1",
      frameName: "Body",
      locked: false,
    });
    expect(issues[0]!.suggestions).toContain("receive");
    // The offsets address the word inside the paragraph's joined run text.
    expect(
      paragraphText(doc.stories["story-1"]!.paragraphs[0]!).slice(issues[0]!.start, issues[0]!.end),
    ).toBe("recieve");
  });

  it("does not flag merge tokens, reserved page tokens, URLs, e-mails or numbers", () => {
    const doc = documentWith([
      paragraph("para-1", [
        {
          text:
            "Hello {{FirstName}} {{pageNumber}} {{ pageCount }} at https://example.com/teh, " +
            "www.exmaple.com or hello@exmaple.com before 12,345.67 on 2026-12-26 at 50%.",
        },
      ]),
    ]);

    expect(checkSpelling(doc)).toEqual([]);
  });

  it("accepts words the caller ignores, case-insensitively", () => {
    const doc = documentWith([paragraph("para-1", [{ text: "Recieve the note." }])]);

    expect(checkSpelling(doc, { ignoreWords: ["recieve"] })).toEqual([]);
    expect(checkSpelling(doc).map((issue) => issue.text)).toEqual(["Recieve"]);
  });

  it("does not check a story no frame paints", () => {
    const doc = documentWith([paragraph("para-1", [{ text: "recieve" }])], { framed: false });

    expect(checkSpelling(doc)).toEqual([]);
  });

  it("marks a story painted by a locked frame as locked", () => {
    const doc = documentWith([paragraph("para-1", [{ text: "recieve" }])], { locked: true });

    expect(checkSpelling(doc).map((issue) => issue.locked)).toEqual([true]);
  });

  it("accepts possessives, hyphenated compounds and ordinary inflections", () => {
    const doc = documentWith([
      paragraph("para-1", [
        {
          text: "The author's print-ready files are walking, walked and received by the printers.",
        },
      ]),
    ]);

    expect(checkSpelling(doc)).toEqual([]);
  });
});

describe("replacementCommand", () => {
  function boldFirstWordDocument(): Document {
    return documentWith([
      paragraph("para-1", [
        { text: "Please " },
        { text: "recieve", fontWeight: 700 },
        { text: " the proof." },
      ]),
    ]);
  }

  it("builds one UpdateText that keeps the covered run's formatting", () => {
    const doc = boldFirstWordDocument();
    const [issue] = checkSpelling(doc);
    expect(issue).toBeDefined();

    const command = replacementCommand(doc, issue!, "receive");

    expect(command?.type).toBe("UpdateText");
    expect(command?.paragraphs[0]!.runs.map((run) => run.text)).toEqual([
      "Please ",
      "receive",
      " the proof.",
    ]);
    expect(command?.paragraphs[0]!.runs[1]!.fontWeight).toBe(700);
    expect(command?.paragraphs[0]!.runs[0]!.fontWeight).toBeUndefined();
  });

  it("is a single undo step: one command, one undo, original text and formatting back", () => {
    const doc = boldFirstWordDocument();
    const [issue] = checkSpelling(doc);
    const command = replacementCommand(doc, issue!, "receive");
    expect(command).not.toBeNull();

    const store = new DocumentStore({ initialDocument: doc });
    store.execute(command!);

    const replaced = store.getDocument().stories["story-1"]!.paragraphs[0]!;
    expect(paragraphText(replaced)).toBe("Please receive the proof.");
    expect(replaced.runs[1]!.fontWeight).toBe(700);

    // The one history entry means one undo restores the whole story.
    expect(store.canUndo).toBe(true);
    expect(store.undo()).not.toBeNull();
    const restored = store.getDocument().stories["story-1"]!.paragraphs[0]!;
    expect(paragraphText(restored)).toBe("Please recieve the proof.");
    expect(restored.runs[1]!.fontWeight).toBe(700);
    expect(store.canUndo).toBe(false);
  });

  it("returns null when the document changed under the issue", () => {
    const doc = boldFirstWordDocument();
    const [issue] = checkSpelling(doc);
    const changed = DocumentSchema.parse({
      ...structuredClone(doc),
      stories: {
        "story-1": {
          id: "story-1",
          paragraphs: [paragraph("para-1", [{ text: "Something else entirely." }])],
        },
      },
    });

    expect(replacementCommand(changed, issue!, "receive")).toBeNull();
  });

  it("returns null for a story a locked frame paints", () => {
    const doc = documentWith([paragraph("para-1", [{ text: "recieve" }])], { locked: true });
    const [issue] = checkSpelling(doc);

    expect(replacementCommand(doc, issue!, "receive")).toBeNull();
  });
});

describe("bundled dictionary (issue #583)", () => {
  /**
   * Ordinary English the size-10 list flagged on the app's own content — the words the issue names
   * plus the month and weekday names the built-in templates print. None of these may ever come back
   * as a misspelling; a template's proper names and brand are a separate matter (no dictionary
   * accepts every person's name).
   */
  const ORDINARY_WORDS = new Set([
    "untitled",
    "toolbar",
    "opub",
    "brochure",
    "newsletter",
    "email",
    "website",
    "flyer",
    "postcard",
    "business",
    "cards",
    "certificate",
    "greeting",
    "wayfinding",
    "am",
    "pm",
    "you're",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ]);

  it("ships the size-60 lists rather than the 4k size-10 list", () => {
    expect(DICTIONARY_WORD_COUNT).toBeGreaterThan(50_000);
  });

  it("finds nothing to flag in the default starter document", () => {
    expect(checkSpelling(createStarterDocument())).toEqual([]);
  });

  it("flags no ordinary English word in any built-in template", () => {
    const flagged = new Set<string>();
    for (const id of TEMPLATE_IDS) {
      for (const issue of checkSpelling(createTemplate(id))) {
        flagged.add(issue.text.toLowerCase().replace(/[\u2018\u2019]/gu, "'"));
      }
    }

    expect([...flagged].filter((word) => ORDINARY_WORDS.has(word))).toEqual([]);
  });

  it("accepts US and UK spellings and folds accented words onto their ASCII form", () => {
    const doc = documentWith([
      paragraph("para-1", [
        {
          text: "The catalogue, the programme and the colour brochure are customized for the café's résumé.",
        },
      ]),
    ]);

    expect(checkSpelling(doc)).toEqual([]);
  });

  it("still flags a genuine misspelling in a document full of ordinary words", () => {
    const doc = documentWith([
      paragraph("para-1", [{ text: "Untitled brochure artwork recieved from the toolbar." }]),
    ]);

    expect(checkSpelling(doc).map((issue) => issue.text)).toEqual(["recieved"]);
  });
});

describe("persistent user dictionary (issue #583)", () => {
  /** A `localStorage` stand-in: the raw string is all a reload can see. */
  function fakeStorage(): SpellIgnoreStorage & { readonly raw: () => string | null } {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      raw: () => [...map.values()][0] ?? null,
    };
  }

  /** What the panel does on a later visit: read the stored words back out of the store. */
  function reReadFrom(storage: { raw: () => string | null }): Set<string> {
    return loadUserDictionary({ getItem: () => storage.raw(), setItem: () => undefined });
  }

  it("stops flagging a word after 'Add to dictionary' and a re-read from storage", () => {
    const doc = documentWith([paragraph("para-1", [{ text: "Our Zorbify flyer." }])]);
    const storage = fakeStorage();

    // Before: the checker has nothing to go on, so the author's own word is a misspelling.
    expect(checkSpelling(doc).map((issue) => issue.text)).toEqual(["Zorbify"]);

    addToUserDictionary("Zorbify", storage);

    // After: a fresh read of the same store — no in-memory carry-over — is enough.
    expect(checkSpelling(doc, { ignoreWords: reReadFrom(storage) })).toEqual([]);
  });

  it("accepts the added word in a different document too, unlike a document ignore", () => {
    const storage = fakeStorage();
    const first = documentWith([paragraph("para-1", [{ text: "A Zorbify proof." }])]);
    const second = DocumentSchema.parse({
      ...structuredClone(first),
      id: "doc-2",
      pages: [{ id: "page-2", objects: first.pages[0]!.objects }],
    });

    addToUserDictionary("zorbify", storage);

    expect(checkSpelling(second, { ignoreWords: reReadFrom(storage) })).toEqual([]);
  });
});

describe("word list and suggestions", () => {
  it("parses the comment-headed asset and skips anything that is not a word", () => {
    const dictionary = parseWordList("# header\n\nreceive\nwalk\nnot a word\nCafé\n");

    expect([...dictionary].sort()).toEqual(["receive", "walk"]);
  });

  it("suggests transpositions at distance one", () => {
    expect(editDistance("teh", "the")).toBe(1);
    expect(suggestWords("teh")).toContain("the");
  });

  it("returns suggestions best first and no more than asked for", () => {
    const suggestions = suggestWords("recieve", undefined, 3);

    expect(suggestions.length).toBeLessThanOrEqual(3);
    expect(suggestions[0]).toBe("receive");
  });

  it("case-shapes a suggestion to the misspelling", () => {
    expect(suggestWords("Teh")).toContain("The");
  });
});
