import { describe, expect, it } from "vitest";

import {
  MAX_IGNORED_WORDS,
  SPELL_IGNORES_STORAGE_KEY,
  clearSpellIgnores,
  ignoreSpellWord,
  loadSpellIgnores,
  parseSpellIgnores,
  type SpellIgnoreStorage,
} from "./spellIgnores.js";

/**
 * Issue #491: "Ignore in document" words live outside the document model, so the storage rules —
 * total reads, lowercasing, bounded growth, one document per key — are tested here rather than
 * through the panel.
 */

function fakeStorage(): SpellIgnoreStorage & { readonly raw: () => string | null } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    raw: () => map.get(SPELL_IGNORES_STORAGE_KEY) ?? null,
  };
}

describe("spell ignores", () => {
  it("reads garbage, truncated JSON and wrong shapes as an empty map", () => {
    expect(parseSpellIgnores(null)).toEqual({});
    expect(parseSpellIgnores("not json")).toEqual({});
    expect(parseSpellIgnores('{"doc-1": "recieve"}')).toEqual({});
    expect(parseSpellIgnores('{"doc-1": ["recieve", 7, "", "recieve"]}')).toEqual({
      "doc-1": ["recieve"],
    });
  });

  it("stores a word lowercased and keeps it out of other documents", () => {
    const storage = fakeStorage();

    ignoreSpellWord("doc-1", "Recieve", storage);

    expect([...loadSpellIgnores("doc-1", storage)]).toEqual(["recieve"]);
    expect([...loadSpellIgnores("doc-2", storage)]).toEqual([]);
  });

  it("is idempotent: ignoring the same word twice keeps one entry", () => {
    const storage = fakeStorage();

    ignoreSpellWord("doc-1", "recieve", storage);
    ignoreSpellWord("doc-1", "RECIEVE", storage);

    expect([...loadSpellIgnores("doc-1", storage)]).toEqual(["recieve"]);
  });

  it("bounds the list, dropping the oldest word", () => {
    const storage = fakeStorage();

    for (let index = 0; index <= MAX_IGNORED_WORDS; index += 1) {
      ignoreSpellWord("doc-1", `word${index}`, storage);
    }

    const words = [...loadSpellIgnores("doc-1", storage)];
    expect(words).toHaveLength(MAX_IGNORED_WORDS);
    expect(words).not.toContain("word0");
    expect(words).toContain(`word${MAX_IGNORED_WORDS}`);
  });

  it("clears one document's ignores without touching the others", () => {
    const storage = fakeStorage();
    ignoreSpellWord("doc-1", "recieve", storage);
    ignoreSpellWord("doc-2", "speling", storage);

    clearSpellIgnores("doc-1", storage);

    expect([...loadSpellIgnores("doc-1", storage)]).toEqual([]);
    expect([...loadSpellIgnores("doc-2", storage)]).toEqual(["speling"]);
  });
});
