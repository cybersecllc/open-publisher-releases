/**
 * Master text editor helpers (#34 UI slice).
 *
 * `paragraphsFromEditorText` is the only writer behind the master textarea, so its contract matters:
 * rebuilding an unchanged story must be a no-op (byte-identical paragraphs), one line maps to one
 * paragraph, block formatting survives, and added lines get deterministic ids.
 */
import { DocumentSchema, type Story } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  editorLines,
  isUnchangedText,
  paragraphsFromEditorText,
  storyEditorText,
} from "../../apps/web/src/masters/masterText.js";

function story(paragraphs: Story["paragraphs"]): Story {
  const document = DocumentSchema.parse({
    schemaVersion: 1,
    id: "text-doc",
    title: "Master text",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    },
    stories: { story: { id: "story", paragraphs } },
    pages: [{ id: "pg-0", objects: [] }],
  });
  return document.stories["story"]!;
}

describe("storyEditorText and editorLines", () => {
  it("shows one line per paragraph and joins runs", () => {
    const value = storyEditorText(
      story([
        { id: "p1", runs: [{ text: "Page " }, { text: "{{pageNumber}}" }] },
        { id: "p2", runs: [{ text: "second" }] },
      ]),
    );
    expect(value).toBe("Page {{pageNumber}}\nsecond");
  });

  it("splits CRLF and classic-Mac line endings into lines", () => {
    expect(editorLines("a\r\nb\rc\nd")).toEqual(["a", "b", "c", "d"]);
    expect(editorLines("")).toEqual([""]);
  });
});

describe("paragraphsFromEditorText", () => {
  it("round-trips an unchanged single-paragraph story without changing it", () => {
    const source = story([{ id: "p1", runs: [{ text: "Page {{pageNumber}} of {{pageCount}}" }] }]);
    const next = paragraphsFromEditorText(source, storyEditorText(source));
    expect(next).toEqual(source.paragraphs);
  });

  it("keeps block formatting and the paragraph id when the text changes", () => {
    const source = story([
      {
        id: "p1",
        styleId: "Footer",
        align: "center",
        lineHeight: 1.2,
        spaceBeforePt: 4,
        spaceAfterPt: 2,
        firstLineIndentPt: 0,
        listType: "none",
        runs: [{ text: "old", fontSizePt: 9 }],
      },
    ]);
    const [paragraph] = paragraphsFromEditorText(source, "new");
    expect(paragraph).toEqual({
      id: "p1",
      styleId: "Footer",
      align: "center",
      lineHeight: 1.2,
      spaceBeforePt: 4,
      spaceAfterPt: 2,
      firstLineIndentPt: 0,
      listType: "none",
      runs: [{ text: "new", fontSizePt: 9 }],
    });
  });

  it("writes the line into the first run and empties the rest, keeping their style", () => {
    const source = story([
      {
        id: "p1",
        runs: [
          { text: "a", fontSizePt: 9 },
          { text: "b", fontSizePt: 14, fontWeight: 700 },
        ],
      },
    ]);
    const [paragraph] = paragraphsFromEditorText(source, "ac");
    expect(paragraph!.runs).toEqual([
      { text: "ac", fontSizePt: 9 },
      { text: "", fontSizePt: 14, fontWeight: 700 },
    ]);
  });

  it("adds paragraphs for new lines, cloning the last paragraph's block formatting", () => {
    const source = story([
      { id: "p1", align: "center", runs: [{ text: "one" }] },
      { id: "p2", align: "right", runs: [{ text: "two" }] },
    ]);
    const next = paragraphsFromEditorText(source, "one\ntwo\nthree\nfour");
    expect(next.map((paragraph) => paragraph.id)).toEqual(["p1", "p2", "story-p3", "story-p4"]);
    expect(next[2]).toMatchObject({ align: "right", runs: [{ text: "three" }] });
    expect(next[3]).toMatchObject({ align: "right", runs: [{ text: "four" }] });
  });

  it("keeps blank lines as empty paragraphs instead of dropping them", () => {
    const source = story([{ id: "p1", runs: [{ text: "one" }] }]);
    const next = paragraphsFromEditorText(source, "one\n\ntwo");
    expect(next).toHaveLength(3);
    expect(next[1]).toMatchObject({ id: "story-p2", runs: [{ text: "" }] });
  });

  it("creates a paragraph with a free id when the derived id is taken", () => {
    const source = story([
      { id: "p1", runs: [{ text: "one" }] },
      { id: "story-p3", runs: [{ text: "two" }] },
    ]);
    const next = paragraphsFromEditorText(source, "one\ntwo\nthree");
    expect(next[2]!.id).toBe("story-p3_2");
  });

  it("gives a story with no paragraphs a single empty paragraph", () => {
    const source = story([]);
    expect(paragraphsFromEditorText(source, "")).toEqual([
      { id: "story-p1", runs: [{ text: "" }] },
    ]);
  });
});

describe("isUnchangedText", () => {
  it("normalises line endings before comparing", () => {
    const source = story([
      { id: "p1", runs: [{ text: "a" }] },
      { id: "p2", runs: [{ text: "b" }] },
    ]);
    expect(isUnchangedText(source, "a\r\nb")).toBe(true);
    expect(isUnchangedText(source, "a\nb\n")).toBe(false);
  });
});
