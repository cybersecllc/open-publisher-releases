import { describe, expect, it } from "vitest";

import {
  MAX_IGNORED_WORDS,
  MAX_USER_DICTIONARY_WORDS,
  SPELL_IGNORES_STORAGE_KEY,
  SPELL_USER_DICTIONARY_STORAGE_KEY,
  addToUserDictionary,
  clearSpellIgnores,
  clearUserDictionary,
  ignoreSpellWord,
  loadSpellIgnores,
  loadUserDictionary,
  parseSpellIgnores,
  parseUserDictionary,
  type SpellIgnoreStorage,
} from "./spellIgnores.js";

/**
 * Issues #491 and #583: "Ignore in document" and "Add to dictionary" words live outside the
 * document model, so the storage rules — total reads, lowercasing, bounded growth, one key per
 * scope — are tested here rather than through the panel.
 */

function fakeStorage(): SpellIgnoreStorage & { readonly raw: (key: string) => string | null } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    raw: (key) => map.get(key) ?? null,
  };
}

/** A fresh store holding exactly the serialized values of `source`: a reload from disk. */
function reloadedFrom(source: { raw: (key: string) => string | null }): SpellIgnoreStorage {
  return {
    getItem: (key) => source.raw(key),
    setItem: () => {
      throw new Error("re-reads are read-only");
    },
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

describe("user dictionary (issue #583)", () => {
  it("reads garbage, a wrong shape and bad entries as the words that are valid", () => {
    expect(parseUserDictionary(null)).toEqual([]);
    expect(parseUserDictionary("not json")).toEqual([]);
    expect(parseUserDictionary('{"word": "opub"}')).toEqual([]);
    expect(parseUserDictionary('["Opub", 7, "", "opub", "flyer"]')).toEqual(["opub", "flyer"]);
  });

  it("persists the word under its own key, lowercased and de-duplicated", () => {
    const storage = fakeStorage();

    const added = addToUserDictionary("Opub", storage);
    addToUserDictionary("OPUB", storage);

    expect([...added]).toEqual(["opub"]);
    expect(storage.raw(SPELL_USER_DICTIONARY_STORAGE_KEY)).toBe('["opub"]');
    // The per-document list is a different store and is untouched.
    expect(storage.raw(SPELL_IGNORES_STORAGE_KEY)).toBeNull();
  });

  it("is document-independent: a word added once is accepted everywhere", () => {
    const storage = fakeStorage();

    addToUserDictionary("zorbify", storage);

    const reloaded = reloadedFrom(storage);
    expect([...loadUserDictionary(reloaded)]).toEqual(["zorbify"]);
    expect([...loadSpellIgnores("doc-1", reloaded)]).toEqual([]);
    expect([...loadSpellIgnores("doc-2", reloaded)]).toEqual([]);
  });

  it("bounds the dictionary, dropping the oldest word", () => {
    const storage = fakeStorage();

    for (let index = 0; index <= MAX_USER_DICTIONARY_WORDS; index += 1) {
      addToUserDictionary(`word${index}`, storage);
    }

    const words = [...loadUserDictionary(storage)];
    expect(words).toHaveLength(MAX_USER_DICTIONARY_WORDS);
    expect(words).not.toContain("word0");
    expect(words).toContain(`word${MAX_USER_DICTIONARY_WORDS}`);
  });

  it("clears the dictionary without touching the document ignores", () => {
    const storage = fakeStorage();
    addToUserDictionary("opub", storage);
    ignoreSpellWord("doc-1", "recieve", storage);

    clearUserDictionary(storage);

    expect([...loadUserDictionary(storage)]).toEqual([]);
    expect([...loadSpellIgnores("doc-1", storage)]).toEqual(["recieve"]);
  });
});
