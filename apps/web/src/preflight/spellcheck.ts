/**
 * Offline spelling check for document stories (issue #491, M9.5).
 *
 * 100% offline, deterministic, and non-blocking: the module reads a `Document`, walks the story
 * text a frame actually paints, and returns plain issue records. Nothing here touches layout,
 * measurement, the network, or the export gate — a preflight export never waits for this, and a
 * clean document never pays for it at all.
 *
 * ## What is checked
 *
 * The same text find & replace searches: a story's joined run text, and only stories at least one
 * text frame paints (on a page or a master). Stories no frame paints are not checked, because
 * text nobody can see is not a typo the reader will meet.
 *
 * ## What is never flagged
 *
 * Text that is not prose is protected by span, not by guessing at the word:
 *
 *   - URLs (`https://…`, `www.…`, `mailto:…`) and e-mail addresses.
 *   - numbers, including `12,345.67`, `50%`, `3:1` and `1-2`.
 *   - merge tokens of any shape (`{{FirstName}}`) and the reserved layout tokens
 *     (`{{pageNumber}}`, `{{pageCount}}`), which the paginator expands at layout time.
 *   - all-caps acronyms (`NASA`) and single letters (`a`, `I` — the list carries `a` anyway).
 *   - words the caller passes in `ignoreWords`: the session's "Ignore once" list plus the
 *     document's persisted "Ignore in document" list.
 *
 * Possessives (`Scott's`), hyphenated compounds (`print-ready`, each part checked) and common
 * inflections (`walks`, `walked`, `walking`) resolve against the word list, so a small list still
 * covers ordinary prose.
 *
 * ## Suggestions
 *
 * Edit distance against the bundled list: Damerau-Levenshtein (a transposition is one edit, so
 * `teh` suggests `the`), distance 1-2, distance 1 only for words of four letters or fewer where
 * distance 2 produces mostly noise. Ranking is deterministic — distance, then length difference,
 * then alphabetical — and the suggestion is case-shaped to the misspelling (`Teh` → `The`).
 *
 * ## The word lists
 *
 * Two vendored assets beside this file, both read at build time and parsed once per session, so
 * the check stays offline: nothing is fetched, and there is no service to reach.
 *
 *   - `english-words.60.txt`: SCOWL/ESDB size 60, the size classes `<= 60` of the English,
 *     American and British lists — common prose plus US/UK inflections and marketing vocabulary
 *     (~79.7k entries), vendored with its copyright notice in `english-words.60.COPYRIGHT.txt`
 *     (source: https://github.com/en-wl/wordlist). Size 10 (~4.4k) flagged ordinary words such as
 *     `Untitled`, `toolbar` and `brochure` on the app's own starter document (issue #583).
 *   - `app-vocabulary.txt`: first-party product and editor terms the general list lacks (`opub`,
 *     `preflight`, `duotone`, `webinar`, the file formats), under the project's own licence in
 *     `app-vocabulary.COPYRIGHT.txt`. Kept apart so the upstream list stays verbatim.
 *
 * Keeping them next to the checker means no package manifest and no asset entry — the license test
 * enumerates `package.json` manifests, not data files, and each licence file travels with its list.
 * Attribution lives in those notices (and `docs/`), not in the panel's chrome.
 *
 * ## Replace
 *
 * `replacementCommand` returns the ONE `UpdateText` a Replace dispatches. It builds that command
 * through `@opub/core`'s `replaceMatch`, so run formatting is preserved exactly as find & replace
 * preserves it (the replacement takes the first covered run's formatting; untouched runs are
 * copied verbatim) and a story painted by a locked frame returns `null` instead of mutating.
 */
import {
  replaceMatch,
  type Document,
  type FindMatch,
  type PageObject,
  type Paragraph,
  type UpdateText,
} from "@opub/core";

import englishWordsText from "./english-words.60.txt?raw";
import appVocabularyText from "./app-vocabulary.txt?raw";

/**
 * Where the bundled lists came from, for tests and docs. The spell-check panel renders it in its
 * footer attribution alongside the idle status so the licence stays visible in the UI.
 */
export const DICTIONARY_SOURCE =
  "SCOWL/ESDB size 60 (Kevin Atkinson, permissive) + Open Publisher app vocabulary";

/** Default number of suggestions per issue, matching the panel's chip row. */
export const DEFAULT_MAX_SUGGESTIONS = 5;

/** One misspelling, addressable enough to jump to and to replace. */
export interface SpellIssue {
  /** Stable identity for React keys: story, paragraph and offsets. */
  readonly id: string;
  readonly storyId: string;
  readonly paragraphId: string;
  /** 0-based index of the paragraph inside the story. */
  readonly paragraphIndex: number;
  /** UTF-16 offsets into the paragraph's joined run text, `[start, end)`. */
  readonly start: number;
  readonly end: number;
  /** The word exactly as authored. */
  readonly text: string;
  /** Page that paints the story, or `null` when only a master page paints it. */
  readonly pageIndex: number | null;
  /** Master page that paints the story, present only for a master-only story. */
  readonly masterPageId?: string;
  /** A text frame that paints this story; the panel selects it when the issue is clicked. */
  readonly frameId: string;
  /** The frame's author-set name, else a readable fallback for the panel. */
  readonly frameName: string;
  /** `true` when a frame painting the story (or its group) is locked: Replace is refused. */
  readonly locked: boolean;
  /** Closest dictionary words, best first; empty when nothing is within the distance cap. */
  readonly suggestions: readonly string[];
}

/** Inputs the panel may tune; every default is deterministic. */
export interface SpellCheckOptions {
  /** Override the bundled word list (tests, and a future user dictionary). */
  readonly dictionary?: ReadonlySet<string>;
  /** Words to accept without flagging: session ignores plus the document's ignores. */
  readonly ignoreWords?: Iterable<string>;
  /** Suggestions kept per issue; defaults to {@link DEFAULT_MAX_SUGGESTIONS}. */
  readonly maxSuggestions?: number;
}

/**
 * Parses a word-list asset: one lowercase word per line, `#` comment lines and blanks skipped.
 * Exported so a future user dictionary can be read through the same, tested rule.
 */
export function parseWordList(text: string): Set<string> {
  const words = new Set<string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const word = line.toLowerCase();
    if (/^[a-z]+(?:['-][a-z]+)*$/u.test(word)) words.add(word);
  }
  return words;
}

/**
 * The bundled dictionary, parsed once per session: the SCOWL list and the app vocabulary merged
 * into one set. `parseWordList` is the only reader, so both files obey the same tested shape.
 */
const BUNDLED_DICTIONARY: ReadonlySet<string> = (() => {
  const merged = parseWordList(englishWordsText);
  for (const word of parseWordList(appVocabularyText)) merged.add(word);
  return merged;
})();

/** How many words the bundled lists carry; the panel reports this instead of the licence line. */
export const DICTIONARY_WORD_COUNT = BUNDLED_DICTIONARY.size;

/** A character range that must not be treated as prose. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * Spans that are never prose. Each pattern is global and used with `matchAll`, which clones the
 * expression, so no `lastIndex` leaks between calls.
 */
const PROTECTED_PATTERNS: readonly RegExp[] = [
  // URL with a scheme (`https://`, `mailto:`, `file://`), or a bare `www.` host.
  /(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)[^\s<>"'`]+/giu,
  // E-mail address.
  /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/giu,
  // Any `{{…}}` token: merge fields and the reserved page tokens alike.
  /\{\{[^{}]*\}\}/gu,
  // A number, with the separators a number carries in print (`1,000`, `50%`, `3:1`, `1-2`).
  /\p{N}[\p{N}.,:/%+\u2013-]*/gu,
];

/** Every protected span in `text`, sorted and merged. */
function protectedSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const pattern of PROTECTED_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (match[0].length === 0) continue;
      spans.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  spans.sort((left, right) => left.start - right.start);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      merged.push(span);
    }
  }
  return merged;
}

/** `true` when `[start, end)` touches any protected span. */
function touchesProtected(spans: readonly Span[], start: number, end: number): boolean {
  // Spans are sorted and disjoint; a binary search keeps a long paragraph cheap.
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const span = spans[middle]!;
    if (end <= span.start) high = middle - 1;
    else if (start >= span.end) low = middle + 1;
    else return true;
  }
  return false;
}

/** A candidate word: offsets into the paragraph text plus the authored token. */
interface Token {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Word tokens: letters, with internal apostrophes (straight or curly) and hyphens. */
const WORD_PATTERN = /\p{L}[\p{L}\p{M}]*(?:['\u2019\u2013-]\p{L}[\p{L}\p{M}]*)*/gu;

/**
 * Normalizes a token for dictionary lookup: lowercase, accent-folded (`café` → `cafe`, because the
 * bundled lists are ASCII) and with a curly apostrophe straightened.
 */
function normalizeWord(word: string): string {
  return word
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .normalize("NFC");
}

/** Suffixes tried after the direct lookup, longest first so `ies` wins over `s`. */
const SUFFIXES: readonly { readonly suffix: string; readonly replacement: string }[] = [
  { suffix: "ies", replacement: "y" },
  { suffix: "ied", replacement: "y" },
  { suffix: "ing", replacement: "" },
  { suffix: "est", replacement: "" },
  { suffix: "ness", replacement: "" },
  { suffix: "ment", replacement: "" },
  { suffix: "ed", replacement: "" },
  { suffix: "er", replacement: "" },
  { suffix: "ly", replacement: "" },
  { suffix: "es", replacement: "" },
  { suffix: "s", replacement: "" },
];

/**
 * `true` when one un-suffixed form of `word` is in the list. Tried in order: the word itself, its
 * possessive, its plural/verb forms (including a doubled consonant and a restored final `e`), so
 * `running` → `run`, `making` → `make`, `cities` → `city`.
 */
function knownForm(word: string, dictionary: ReadonlySet<string>): boolean {
  if (dictionary.has(word)) return true;
  if (word.endsWith("'s") && dictionary.has(word.slice(0, -2))) return true;
  if (word.endsWith("'") && dictionary.has(word.slice(0, -1))) return true;
  for (const { suffix, replacement } of SUFFIXES) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length) + replacement;
    if (stem.length < 2) continue;
    if (dictionary.has(stem)) return true;
    // A doubled final consonant before the suffix: `running` → `runn` → `run`.
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      if (dictionary.has(stem.slice(0, -1))) return true;
    }
    // A final `e` the suffix dropped: `making` → `mak` → `make`.
    if (replacement === "" && dictionary.has(`${stem}e`)) return true;
  }
  return false;
}

/** `true` when a whole token is known: each hyphen-separated part must be. */
function isKnown(word: string, dictionary: ReadonlySet<string>): boolean {
  const normalized = normalizeWord(word);
  const parts = normalized.split("-").filter((part) => part.length > 0);
  if (parts.length === 0) return true;
  return parts.every((part) => knownForm(part, dictionary));
}

/**
 * `true` for tokens that are never prose misspellings: single letters, and all-caps words —
 * acronyms (`NASA`), and shouted contractions (`YOU'RE`), which carry an apostrophe.
 */
function isSkippable(token: string): boolean {
  if (token.length < 2) return true;
  return /\p{Lu}/u.test(token) && token === token.toUpperCase();
}

/**
 * Optimal-string-alignment edit distance (Levenshtein plus adjacent transposition), giving up as
 * soon as every cell in a row exceeds `max`. Returns `max + 1` when the true distance is larger.
 */
export function editDistance(left: string, right: string, max: number = 2): number {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let previous = new Array<number>(right.length + 1);
  let current = new Array<number>(right.length + 1);
  let beforePrevious: number[] | null = null;
  for (let column = 0; column <= right.length; column += 1) previous[column] = column;
  for (let row = 1; row <= left.length; row += 1) {
    current[0] = row;
    let rowMinimum = row;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      let value = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + cost,
      );
      if (
        beforePrevious !== null &&
        row > 1 &&
        column > 1 &&
        left[row - 1] === right[column - 2] &&
        left[row - 2] === right[column - 1]
      ) {
        value = Math.min(value, beforePrevious[column - 2]! + 1);
      }
      current[column] = value;
      rowMinimum = Math.min(rowMinimum, value);
    }
    if (rowMinimum > max) return max + 1;
    beforePrevious = previous;
    previous = current;
    current = new Array<number>(right.length + 1);
  }
  return previous[right.length]!;
}

/** Gives a lowercase suggestion the misspelling's case: `teh` → `the`, `Teh` → `The`. */
function matchCase(original: string, suggestion: string): string {
  const first = original[0];
  if (first === undefined || first !== first.toUpperCase()) return suggestion;
  return suggestion.slice(0, 1).toUpperCase() + suggestion.slice(1);
}

/**
 * Words of each length, built once per dictionary. An 80k-entry list is only scanned for the
 * lengths a suggestion can actually reach, so checking a noisy document stays interactive.
 */
const LENGTH_INDEXES = new WeakMap<ReadonlySet<string>, ReadonlyMap<number, readonly string[]>>();

function wordsByLength(dictionary: ReadonlySet<string>): ReadonlyMap<number, readonly string[]> {
  const cached = LENGTH_INDEXES.get(dictionary);
  if (cached !== undefined) return cached;
  const index = new Map<number, string[]>();
  for (const word of dictionary) {
    const bucket = index.get(word.length);
    if (bucket === undefined) index.set(word.length, [word]);
    else bucket.push(word);
  }
  LENGTH_INDEXES.set(dictionary, index);
  return index;
}

/**
 * The closest dictionary words to `word`, best first. Ranking is deterministic: distance, then
 * length difference, then the candidate's position in the dictionary (SCOWL's size classes run
 * most-common first, so `teh` reaches `the` before `meh`), then alphabetical. Distance 1 only for
 * words of four letters or fewer, where distance 2 is mostly noise.
 */
export function suggestWords(
  word: string,
  dictionary: ReadonlySet<string> = BUNDLED_DICTIONARY,
  maxSuggestions: number = DEFAULT_MAX_SUGGESTIONS,
): string[] {
  const normalized = normalizeWord(word);
  if (maxSuggestions <= 0) return [];
  const maxDistance = normalized.replace(/[^a-z]/gu, "").length <= 4 ? 1 : 2;
  interface Candidate {
    readonly word: string;
    readonly distance: number;
    readonly lengthDelta: number;
    /** Position in the dictionary: lower is more common, for the bundled list. */
    readonly rank: number;
  }
  const candidates: Candidate[] = [];
  const byLength = wordsByLength(dictionary);
  for (
    let length = normalized.length - maxDistance;
    length <= normalized.length + maxDistance;
    length += 1
  ) {
    const bucket = byLength.get(length);
    if (bucket === undefined) continue;
    for (const [rank, candidate] of bucket.entries()) {
      if (candidate === normalized) continue;
      const lengthDelta = Math.abs(candidate.length - normalized.length);
      const distance = editDistance(normalized, candidate, maxDistance);
      if (distance > maxDistance) continue;
      candidates.push({ word: candidate, distance, lengthDelta, rank });
    }
  }
  candidates.sort(
    (left, right) =>
      left.distance - right.distance ||
      left.lengthDelta - right.lengthDelta ||
      left.rank - right.rank ||
      (left.word < right.word ? -1 : left.word > right.word ? 1 : 0),
  );
  return candidates
    .slice(0, Math.max(0, maxSuggestions))
    .map((entry) => matchCase(word, entry.word));
}

/** Where a story is painted, and whether that paint is locked. */
interface StoryLocation {
  readonly pageIndex: number | null;
  readonly masterPageId?: string;
  readonly frameId: string;
  readonly frameName: string;
  readonly locked: boolean;
}

/** Reads one object list's text frames, descending into groups with the inherited lock. */
function collectFrames(
  objects: readonly PageObject[],
  inheritedLock: boolean,
  pageIndex: number | null,
  masterPageId: string | undefined,
  into: Map<string, StoryLocation[]>,
): void {
  for (const object of objects) {
    const locked = inheritedLock || object.locked;
    if (object.type === "group") {
      collectFrames(object.children, locked, pageIndex, masterPageId, into);
      continue;
    }
    if (object.type !== "text") continue;
    const location: StoryLocation = {
      pageIndex,
      frameId: object.id,
      frameName: object.name?.trim() || `Text frame ${object.id}`,
      locked,
    };
    const list = into.get(object.storyId) ?? [];
    list.push(masterPageId === undefined ? location : { ...location, masterPageId });
    into.set(object.storyId, list);
  }
}

/** Every story the document paints, in page order and then master-page order. */
function storyLocations(doc: Document): Map<string, StoryLocation[]> {
  const locations = new Map<string, StoryLocation[]>();
  doc.pages.forEach((page, pageIndex) => {
    collectFrames(page.objects, false, pageIndex, undefined, locations);
  });
  for (const [masterPageId, master] of Object.entries(doc.masterPages)) {
    collectFrames(master.objects, false, null, masterPageId, locations);
  }
  return locations;
}

/** The joined run text of a paragraph, exactly what find & replace scans. */
export function paragraphText(paragraph: Paragraph): string {
  return paragraph.runs.map((run) => run.text).join("");
}

/** One paragraph's prose tokens, minus protected spans. */
function proseTokens(text: string): Token[] {
  const spans = protectedSpans(text);
  const tokens: Token[] = [];
  for (const match of text.matchAll(WORD_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    if (touchesProtected(spans, start, end)) continue;
    if (isSkippable(match[0])) continue;
    tokens.push({ start, end, text: match[0] });
  }
  return tokens;
}

/**
 * Checks every story the document paints and returns each misspelling with its frame, offsets and
 * suggestions, in page order, then story, paragraph and offset order — the order the panel lists
 * and the order a reviewer reads the document in.
 */
export function checkSpelling(doc: Document, options: SpellCheckOptions = {}): SpellIssue[] {
  const dictionary = options.dictionary ?? BUNDLED_DICTIONARY;
  const maxSuggestions = options.maxSuggestions ?? DEFAULT_MAX_SUGGESTIONS;
  const ignored = new Set<string>();
  for (const word of options.ignoreWords ?? []) ignored.add(normalizeWord(word.trim()));

  const locations = storyLocations(doc);
  const issues: SpellIssue[] = [];
  for (const [storyId, story] of Object.entries(doc.stories)) {
    const frames = locations.get(storyId);
    if (frames === undefined) continue;
    const primary = frames[0]!;
    const locked = frames.some((frame) => frame.locked);
    for (const [paragraphIndex, paragraph] of story.paragraphs.entries()) {
      const text = paragraphText(paragraph);
      if (text.length === 0) continue;
      for (const token of proseTokens(text)) {
        const normalized = normalizeWord(token.text);
        if (ignored.has(normalized)) continue;
        if (isKnown(token.text, dictionary)) continue;
        const issue: SpellIssue = {
          id: `${storyId}:${paragraph.id}:${token.start}-${token.end}`,
          storyId,
          paragraphId: paragraph.id,
          paragraphIndex,
          start: token.start,
          end: token.end,
          text: token.text,
          pageIndex: primary.pageIndex,
          frameId: primary.frameId,
          frameName: primary.frameName,
          locked,
          suggestions: suggestWords(token.text, dictionary, maxSuggestions),
        };
        issues.push(
          primary.masterPageId === undefined
            ? issue
            : { ...issue, masterPageId: primary.masterPageId },
        );
      }
    }
  }

  issues.sort((left, right) => {
    const pageLeft = left.pageIndex ?? Number.MAX_SAFE_INTEGER;
    const pageRight = right.pageIndex ?? Number.MAX_SAFE_INTEGER;
    if (pageLeft !== pageRight) return pageLeft - pageRight;
    if (left.storyId !== right.storyId) return left.storyId < right.storyId ? -1 : 1;
    if (left.paragraphIndex !== right.paragraphIndex) {
      return left.paragraphIndex - right.paragraphIndex;
    }
    return left.start - right.start;
  });
  return issues;
}

/**
 * The one `UpdateText` that fixes `issue` with `replacement`, or `null` when the document changed
 * since the issue was found (the offsets no longer address the same word) or a locked frame paints
 * the story. The caller runs it through the editor's one `DocumentStore.executeCommand`, so the
 * Replace is a single undo step, exactly like a find & replace.
 */
export function replacementCommand(
  doc: Document,
  issue: SpellIssue,
  replacement: string,
): UpdateText | null {
  const match: FindMatch = {
    storyId: issue.storyId,
    paragraphId: issue.paragraphId,
    paragraphIndex: issue.paragraphIndex,
    start: issue.start,
    end: issue.end,
    text: issue.text,
    pageIndex: issue.pageIndex,
    frameId: issue.frameId,
    ...(issue.masterPageId === undefined ? {} : { masterPageId: issue.masterPageId }),
  };
  return replaceMatch(doc, match, replacement);
}
