/**
 * Words the offline spell checker accepts without being told about the document model (issues
 * #491, #583).
 *
 * Two scopes, because the two answers mean different things:
 *
 *   - **Ignore in document** (`opub.spellIgnores`): "this word is fine *here*" — a client name in
 *     one flyer. Keyed by document id.
 *   - **Add to dictionary** (`opub.spellUserDictionary`): "this word is real *for me*" — the
 *     author's own vocabulary, every document. One flat list, no document id.
 *
 * The document model is the Zod schema, and neither list is content: they never reach the PDF,
 * never affect layout, and an `.opub` written before #491 must stay byte-identical. So both live
 * beside the other display-only preferences (`opub.recentDocuments`, `opub.theme`) in
 * `localStorage`, and this module owns the rules that keep them honest:
 *
 *   - **Total reads.** Truncated JSON, a stale shape, a non-string entry — every one resolves to
 *     the entries that *are* valid, never to an exception. `localStorage` itself can throw (Safari
 *     private mode, a full quota), which reads as "nothing stored".
 *   - **Bounded.** At most {@link MAX_IGNORED_WORDS} words per document and
 *     {@link MAX_IGNORED_DOCUMENTS} documents, newest first; at most
 *     {@link MAX_USER_DICTIONARY_WORDS} dictionary words, newest kept. Neither key can grow
 *     without limit.
 *
 * Words are stored lowercased: the checker compares case-insensitively, so `Recieve` and
 * `recieve` must be one entry, not two.
 */

/** Storage key for the per-document ignore lists. */
export const SPELL_IGNORES_STORAGE_KEY = "opub.spellIgnores";

/** Words kept per document before the oldest is dropped. */
export const MAX_IGNORED_WORDS = 200;

/** Documents kept before the least recently written is dropped. */
export const MAX_IGNORED_DOCUMENTS = 100;

/** Storage key for the author's own dictionary, shared by every document. */
export const SPELL_USER_DICTIONARY_STORAGE_KEY = "opub.spellUserDictionary";

/** Words kept in the user dictionary before the oldest is dropped. */
export const MAX_USER_DICTIONARY_WORDS = 1000;

/** A document id mapped to its ignored words, lowercased. */
export type SpellIgnoreMap = Record<string, string[]>;

/** The slice of `localStorage` this module needs; tests pass a Map-backed fake. */
export interface SpellIgnoreStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Fallback when there is no usable `localStorage` (SSR, a Node test): a process-wide map. */
const memory = new Map<string, string>();

function defaultStorage(): SpellIgnoreStorage | null {
  try {
    if (typeof window === "undefined" || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Parses a stored value into a valid map. Anything that is not an object of arrays of non-empty
 * strings is dropped entry by entry, so one bad document cannot hide the rest.
 */
export function parseSpellIgnores(raw: string | null): SpellIgnoreMap {
  if (raw === null || raw.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const map: SpellIgnoreMap = {};
  for (const [documentId, words] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(words)) continue;
    const kept: string[] = [];
    for (const word of words) {
      if (typeof word !== "string") continue;
      const normalized = word.trim().toLowerCase();
      if (normalized === "" || kept.includes(normalized)) continue;
      kept.push(normalized);
    }
    if (kept.length > 0) map[documentId] = kept.slice(-MAX_IGNORED_WORDS);
  }
  return map;
}

function readMap(storage: SpellIgnoreStorage | null): SpellIgnoreMap {
  if (storage === null) return {};
  try {
    return parseSpellIgnores(storage.getItem(SPELL_IGNORES_STORAGE_KEY));
  } catch {
    return {};
  }
}

function writeMap(storage: SpellIgnoreStorage | null, map: SpellIgnoreMap): void {
  const serialized = JSON.stringify(map);
  if (storage === null) {
    memory.set(SPELL_IGNORES_STORAGE_KEY, serialized);
    return;
  }
  try {
    storage.setItem(SPELL_IGNORES_STORAGE_KEY, serialized);
  } catch {
    // A full or unavailable store is not an error the user should see mid-edit.
  }
}

/** The words this document ignores, as the checker's `ignoreWords` input. */
export function loadSpellIgnores(
  documentId: string,
  storage: SpellIgnoreStorage | null = defaultStorage(),
): Set<string> {
  const map = readMap(storage);
  return new Set(map[documentId] ?? []);
}

/**
 * Adds one word to the document's ignore list and returns the new set. A word already ignored is
 * a no-op (the set comes back equal), so a double click cannot grow the list.
 */
export function ignoreSpellWord(
  documentId: string,
  word: string,
  storage: SpellIgnoreStorage | null = defaultStorage(),
): Set<string> {
  const normalized = word.trim().toLowerCase();
  if (normalized === "") return loadSpellIgnores(documentId, storage);
  const map = readMap(storage);
  const kept = (map[documentId] ?? []).filter((entry) => entry !== normalized);
  kept.push(normalized);
  // Bounded: the newest write is the last key, so the oldest document is the first entry.
  const order = Object.keys(map).filter((id) => id !== documentId);
  order.push(documentId);
  const bounded: SpellIgnoreMap = {};
  for (const id of order.slice(-MAX_IGNORED_DOCUMENTS)) {
    bounded[id] = id === documentId ? kept.slice(-MAX_IGNORED_WORDS) : (map[id] ?? []);
  }
  writeMap(storage, bounded);
  return new Set(bounded[documentId] ?? []);
}

/** Forgets every ignored word for one document (the panel's "Clear ignores" action). */
export function clearSpellIgnores(
  documentId: string,
  storage: SpellIgnoreStorage | null = defaultStorage(),
): void {
  const map = readMap(storage);
  if (map[documentId] === undefined) return;
  delete map[documentId];
  writeMap(storage, map);
}

/**
 * Parses the stored user dictionary. The same total-read rule as {@link parseSpellIgnores}: not
 * JSON, not an array, a non-string entry — each bad entry is dropped and the good ones survive.
 */
export function parseUserDictionary(raw: string | null): string[] {
  if (raw === null || raw.trim() === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const kept: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const normalized = entry.trim().toLowerCase();
    if (normalized === "" || kept.includes(normalized)) continue;
    kept.push(normalized);
  }
  return kept.slice(-MAX_USER_DICTIONARY_WORDS);
}

function readUserDictionary(storage: SpellIgnoreStorage | null): string[] {
  if (storage === null) return [];
  try {
    return parseUserDictionary(storage.getItem(SPELL_USER_DICTIONARY_STORAGE_KEY));
  } catch {
    return [];
  }
}

function writeUserDictionary(storage: SpellIgnoreStorage | null, words: readonly string[]): void {
  const serialized = JSON.stringify(words);
  if (storage === null) {
    memory.set(SPELL_USER_DICTIONARY_STORAGE_KEY, serialized);
    return;
  }
  try {
    storage.setItem(SPELL_USER_DICTIONARY_STORAGE_KEY, serialized);
  } catch {
    // A full or unavailable store is not an error the user should see mid-edit.
  }
}

/**
 * The author's dictionary — words accepted in every document, as the checker's `ignoreWords`
 * input. Unlike {@link loadSpellIgnores} it takes no document id: the point of "Add to dictionary"
 * is that the word is the author's own vocabulary, not one document's exception.
 */
export function loadUserDictionary(
  storage: SpellIgnoreStorage | null = defaultStorage(),
): Set<string> {
  return new Set(readUserDictionary(storage));
}

/**
 * Adds one word to the user dictionary and returns the new set. Already present is a no-op, so a
 * double click cannot grow the list; the oldest word is dropped past
 * {@link MAX_USER_DICTIONARY_WORDS}.
 */
export function addToUserDictionary(
  word: string,
  storage: SpellIgnoreStorage | null = defaultStorage(),
): Set<string> {
  const normalized = word.trim().toLowerCase();
  if (normalized === "") return loadUserDictionary(storage);
  const kept = readUserDictionary(storage).filter((entry) => entry !== normalized);
  kept.push(normalized);
  const bounded = kept.slice(-MAX_USER_DICTIONARY_WORDS);
  writeUserDictionary(storage, bounded);
  return new Set(bounded);
}

/** Forgets the whole user dictionary (the panel's "Clear dictionary" action, if it grows one). */
export function clearUserDictionary(storage: SpellIgnoreStorage | null = defaultStorage()): void {
  writeUserDictionary(storage, []);
}
