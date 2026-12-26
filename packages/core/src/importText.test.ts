/**
 * Tests for the Word/Markdown text importer (#489).
 *
 * The `.docx` fixtures are real ZIP archives built in `test/fixtures/importText.ts`, so these tests
 * exercise the same hardened reader the editor uses — not a mock. The archive-safety cases patch or
 * corrupt those bytes directly.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  OpubError,
  applyCommand,
  importDocxToParagraphs,
  importMarkdownToParagraphs,
  importedParagraphTexts,
  parseDocument,
  type UpdateText,
} from "@opub/core";
import { FIXTURES } from "../test/fixtures/documents.js";
import { ARTICLE_MARKDOWN, articleDocx, buildDocx } from "../test/fixtures/importText.js";

/** Patches one central-directory entry's declared uncompressed size, leaving the data untouched. */
function lieAboutEntrySize(archive: Uint8Array, uncompressedSize: number): Uint8Array {
  const bytes = archive.slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 4 <= bytes.length; i += 1) {
    if (view.getUint32(i, true) === 0x02014b50) {
      view.setUint32(i + 24, uncompressedSize, true);
      return bytes;
    }
  }
  throw new Error("fixture has no central directory");
}

describe("importDocxToParagraphs", () => {
  it("maps paragraphs, runs and lists from a .docx", () => {
    const paragraphs = importDocxToParagraphs(articleDocx());

    expect(importedParagraphTexts(paragraphs)).toEqual([
      "Spring Field Notes",
      "The meadow opened early this year, and the cranes returned before the thaw.",
      "Sightings",
      "First light",
      "Second pass",
      "Count the nests",
      "Filed by the field desk.",
    ]);
    // The heading paragraph is bold without an explicit w:b, so it reads as a heading.
    expect(paragraphs[0]!.runs[0]!.fontWeight).toBe(700);

    const body = paragraphs[1]!.runs;
    expect(body).toContainEqual({ text: "opened early", fontWeight: 700 });
    expect(body).toContainEqual({ text: "cranes", italic: true });
    expect(body).toContainEqual({ text: "before the thaw", underline: true });

    expect(paragraphs[3]!.listType).toBe("bullet");
    expect(paragraphs[4]!.listType).toBe("bullet");
    expect(paragraphs[5]!.listType).toBe("numbered");
    expect(paragraphs[6]!.listType).toBeUndefined();

    // Ids are unique and deterministic for one import.
    const ids = paragraphs.map((paragraph) => paragraph.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(importDocxToParagraphs(articleDocx())).toEqual(paragraphs);
  });

  it("rejects a ZIP bomb or an oversized entry before inflating it", () => {
    const bomb = lieAboutEntrySize(articleDocx(), 300 * 1024 * 1024);
    expect(() => importDocxToParagraphs(bomb)).toThrow(OpubError);
    try {
      importDocxToParagraphs(bomb);
    } catch (err) {
      expect((err as OpubError).code).toBe("docx-too-large");
      expect((err as OpubError).message).toContain("too large to import");
    }
  });

  it("rejects corrupt archives with a typed, plain-English error", () => {
    const corrupt = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
    try {
      importDocxToParagraphs(corrupt);
      throw new Error("expected a rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(OpubError);
      expect((err as OpubError).code).toBe("docx-unreadable");
      expect((err as OpubError).message).toContain("could not be read");
    }
  });

  it("refuses a ZIP that is not a Word document", () => {
    const notWord = buildDocx({ "notes.txt": "hello" });
    expect(() => importDocxToParagraphs(notWord)).toThrow(/no Word parts/);
  });

  it("never expands a DOCTYPE or entity declaration", () => {
    const xxe = buildDocx({
      "word/document.xml":
        '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY boom "boom">]>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        "<w:body><w:p><w:r><w:t>&boom;</w:t></w:r></w:p></w:body></w:document>",
    });
    try {
      importDocxToParagraphs(xxe);
      throw new Error("expected a rejection");
    } catch (err) {
      expect((err as OpubError).code).toBe("docx-unreadable");
      expect((err as OpubError).message).toContain("never expanded");
    }
  });
});

describe("importMarkdownToParagraphs", () => {
  it("maps headings, inline marks, bullets and numbering", () => {
    const paragraphs = importMarkdownToParagraphs(ARTICLE_MARKDOWN);

    expect(importedParagraphTexts(paragraphs)).toEqual([
      "Spring Field Notes",
      "The meadow opened early this year, and the cranes returned before the thaw.",
      "Sightings",
      "First light",
      "Second pass",
      "Count the nests",
      "File the report",
    ]);

    expect(paragraphs[0]!.runs.every((run) => run.fontWeight === 700)).toBe(true);
    expect(paragraphs[1]!.runs).toContainEqual({ text: "opened early", fontWeight: 700 });
    expect(paragraphs[1]!.runs).toContainEqual({ text: "cranes", italic: true });
    expect(paragraphs[3]!.listType).toBe("bullet");
    expect(paragraphs[5]!.listType).toBe("numbered");
  });

  it("treats plain .txt as Markdown without markers", () => {
    const paragraphs = importMarkdownToParagraphs("First line\nsecond line.\n\nNext paragraph.");
    expect(importedParagraphTexts(paragraphs)).toEqual([
      "First line second line.",
      "Next paragraph.",
    ]);
    expect(paragraphs[0]!.runs).toEqual([{ text: "First line second line." }]);
  });

  it("keeps underscores inside words and escapes literal markers", () => {
    const paragraphs = importMarkdownToParagraphs("snake_case_name stays, \\*not italic\\*.");
    expect(paragraphs[0]!.runs).toEqual([{ text: "snake_case_name stays, *not italic*." }]);
  });

  it("rejects empty input", () => {
    expect(() => importMarkdownToParagraphs("   \n\n")).toThrow(/no readable text/);
  });
});

describe("import as one undoable UpdateText", () => {
  it("apply then undo is the identity", () => {
    const doc = parseDocument(FIXTURES.newsletter);
    const storyId = Object.keys(doc.stories)[0]!;
    const command: UpdateText = {
      type: "UpdateText",
      storyId,
      paragraphs: importMarkdownToParagraphs(ARTICLE_MARKDOWN, { paragraphIdPrefix: "undo" }),
    };

    const result = applyCommand(doc, command);
    expect(result.document.stories[storyId]!.paragraphs).toHaveLength(7);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(doc);
  });
});
