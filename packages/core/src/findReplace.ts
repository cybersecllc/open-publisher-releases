/**
 * Find & replace across every story in a document (issue #480, M8.4).
 *
 * Everything here is pure: the three entry points read a `Document`, never mutate it, and hand
 * back either plain match records or typed `UpdateText` commands. The editor runs those commands
 * through its one `DocumentStore`, so a replacement is undoable exactly like typing (Replace All
 * is one batch entry — see `DocumentStore.executeBatch` in `commands.ts`).
 *
 * ## What is searched
 *
 * Only story run text: the text a user types into a text frame. Object ids, style names, table
 * cells and names are never scanned, matching mail merge's rule (`mailmerge.ts`). A story is
 * searched only when at least one text frame paints it, because text nobody can see is not a
 * match; a story referenced by a locked frame (directly, inside a locked group, or anywhere in its
 * chain) is reported as skipped instead of mutated, because a story is shared by every frame that
 * paints it — editing it would silently rewrite the locked frame too.
 *
 * ## Reserved layout tokens
 *
 * `{{pageNumber}}` and `{{pageCount}}` belong to the paginator (`@opub/layout`), not to merge
 * fields and not to find & replace. A query that would land inside one of those tokens is not a
 * match at all: it is neither counted nor replaced, so Replace All can never damage a footer that
 * layout still has to expand.
 *
 * ## Formatting
 *
 * Matches are found against a paragraph's joined run text (so a phrase split across two runs is
 * found), and replacement rewrites run text in place. A match inside one run leaves that run's
 * style untouched and swaps only its characters; a match spanning runs keeps the first run's
 * formatting for the replacement text and empties the tail of the covered runs, so the formatting
 * of every run the match does not touch is preserved exactly.
 */
import type { UpdateText } from "./commands.js";
import type { Document, PageObject, Paragraph, Story, TextFrameObject, TextRun } from "./schema.js";

/** Options shared by finding and replacing. Both default to `false`. */
export interface FindReplaceOptions {
  /** Match case exactly. Default `false` — matching is case-insensitive. */
  readonly caseSensitive?: boolean;
  /** Only match whole words: the characters on both sides must not be letters, digits or `_`. */
  readonly wholeWord?: boolean;
}

/** One match, addressable enough to replace and to jump to. */
export interface FindMatch {
  readonly storyId: string;
  readonly paragraphId: string;
  /** 0-based index of the paragraph inside the story. */
  readonly paragraphIndex: number;
  /** UTF-16 offsets into the paragraph's joined run text, `[start, end)`. */
  readonly start: number;
  readonly end: number;
  /** The matched text exactly as authored (original case). */
  readonly text: string;
  /** Page that paints this story, or `null` when it is painted only on a master page. */
  readonly pageIndex: number | null;
  /** Master page that paints the story, present only for a master-only story. */
  readonly masterPageId?: string;
  /** A text frame that paints this story; the editor selects it when jumping to the match. */
  readonly frameId: string;
}

/** Result of `findDocumentMatches`. */
export interface FindDocumentMatchesResult {
  readonly matches: readonly FindMatch[];
  /**
   * Matches inside stories that at least one locked frame paints. They are deliberately absent
   * from `matches`; the dialog reports this count so a skip is never silent.
   */
  readonly skippedLocked: number;
  /** Number of distinct stories skipped because of a lock. */
  readonly skippedLockedStories: number;
}

/** Result of `replaceAllMatches`. */
export interface ReplaceAllResult {
  /** One `UpdateText` per changed story, in document order. Empty when nothing matched. */
  readonly commands: readonly UpdateText[];
  /** Matches actually replaced across every command. */
  readonly replaced: number;
  /** Matches skipped because a locked frame paints their story. */
  readonly skippedLocked: number;
}

/** Where a story is painted, and whether that paint is locked. */
interface StoryLocation {
  readonly pageIndex: number | null;
  readonly masterPageId?: string;
  readonly frameId: string;
  readonly locked: boolean;
}

const RESERVED_TOKEN = /\{\{\s*(?:pageNumber|pageCount)\s*\}\}/g;

/** `true` when `[start, end)` overlaps a reserved layout token, even by one brace. */
function overlapsReservedToken(text: string, start: number, end: number): boolean {
  RESERVED_TOKEN.lastIndex = 0;
  for (let match = RESERVED_TOKEN.exec(text); match !== null; match = RESERVED_TOKEN.exec(text)) {
    const tokenStart = match.index;
    const tokenEnd = tokenStart + match[0].length;
    if (start < tokenEnd && end > tokenStart) return true;
  }
  return false;
}

/** `true` for letters, digits and `_` — the boundary set a whole-word match uses. */
function isWordChar(character: string | undefined): boolean {
  return character !== undefined && /[\p{L}\p{N}_]/u.test(character);
}

/** One match inside a paragraph, as offsets into its joined text. */
interface TextMatch {
  readonly start: number;
  readonly end: number;
}

/**
 * Finds every non-overlapping occurrence of `query` in `text`, honouring case and whole-word
 * options and refusing to match inside a reserved layout token.
 */
function scanText(text: string, query: string, options: FindReplaceOptions): TextMatch[] {
  if (query.length === 0) return [];
  const caseSensitive = options.caseSensitive === true;
  const wholeWord = options.wholeWord === true;
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const found: TextMatch[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    const end = index + needle.length;
    const boundaryOk = !wholeWord || (!isWordChar(text[index - 1]) && !isWordChar(text[end]));
    const touchesToken = overlapsReservedToken(text, index, end);
    if (boundaryOk && !touchesToken) {
      found.push({ start: index, end });
      from = end;
      continue;
    }
    from = index + 1;
  }
  return found;
}

/** The joined run text of a paragraph — how layout reads it, minus wrapping. */
function paragraphText(paragraph: Paragraph): string {
  return paragraph.runs.map((run) => run.text).join("");
}

/** Reads one story's text frames, descending into groups with the inherited lock. */
function collectFrames(
  objects: readonly PageObject[],
  inheritedLock: boolean,
  into: Map<string, StoryLocation[]>,
  pageIndex: number | null,
  masterPageId: string | undefined,
): void {
  for (const object of objects) {
    const locked = inheritedLock || object.locked;
    if (object.type === "group") {
      collectFrames(object.children, locked, into, pageIndex, masterPageId);
      continue;
    }
    if (object.type !== "text") continue;
    const frame = object as TextFrameObject;
    const locations = into.get(frame.storyId) ?? [];
    const location: StoryLocation = { pageIndex, frameId: frame.id, locked };
    if (masterPageId !== undefined) locations.push({ ...location, masterPageId });
    else locations.push(location);
    into.set(frame.storyId, locations);
  }
}

/** Every story the document paints, in page order and then master-page order. */
function storyLocations(doc: Document): Map<string, StoryLocation[]> {
  const locations = new Map<string, StoryLocation[]>();
  doc.pages.forEach((page, pageIndex) => {
    collectFrames(page.objects, false, locations, pageIndex, undefined);
  });
  for (const [masterPageId, master] of Object.entries(doc.masterPages)) {
    collectFrames(master.objects, false, locations, null, masterPageId);
  }
  return locations;
}

/** The first location, which is the page/frame a Next/Prev jump selects. */
function primaryLocation(locations: readonly StoryLocation[]): StoryLocation {
  // Page frames come first (`storyLocations` walks pages before masters), so a story painted on a
  // page and inherited from a master still jumps to the page the user can see.
  return locations[0]!;
}

/**
 * Finds every occurrence of `query` in the document's story text.
 *
 * Matches come back in page order (page stories before master-only stories), then story,
 * paragraph and offset order. A story painted by a locked frame is skipped: its matches are not
 * in `matches`, and the counts in `skippedLocked` / `skippedLockedStories` say how many were
 * refused. A story no frame paints is not searched.
 */
export function findDocumentMatches(
  doc: Document,
  query: string,
  options: FindReplaceOptions = {},
): FindDocumentMatchesResult {
  const matches: FindMatch[] = [];
  let skippedLocked = 0;
  let skippedLockedStories = 0;
  if (query.length === 0) return { matches, skippedLocked, skippedLockedStories };

  const locations = storyLocations(doc);
  const stories = doc.stories;
  for (const [storyId, story] of Object.entries(stories)) {
    const frames = locations.get(storyId);
    if (frames === undefined) continue;
    const found: FindMatch[] = [];
    for (const [paragraphIndex, paragraph] of story.paragraphs.entries()) {
      const text = paragraphText(paragraph);
      if (text.length === 0) continue;
      for (const match of scanText(text, query, options)) {
        const location = primaryLocation(frames);
        const base = {
          storyId,
          paragraphId: paragraph.id,
          paragraphIndex,
          start: match.start,
          end: match.end,
          text: text.slice(match.start, match.end),
          pageIndex: location.pageIndex,
          frameId: location.frameId,
        };
        found.push(
          location.masterPageId === undefined
            ? base
            : { ...base, masterPageId: location.masterPageId },
        );
      }
    }
    if (found.length === 0) continue;
    // A story is shared by every frame that paints it, so ONE locked frame makes the whole story
    // read-only — not just that frame's slice of it.
    if (frames.some((frame) => frame.locked)) {
      skippedLocked += found.length;
      skippedLockedStories += 1;
      continue;
    }
    matches.push(...found);
  }

  matches.sort((a, b) => {
    const pageA = a.pageIndex ?? Number.MAX_SAFE_INTEGER;
    const pageB = b.pageIndex ?? Number.MAX_SAFE_INTEGER;
    if (pageA !== pageB) return pageA - pageB;
    if (a.storyId !== b.storyId) return a.storyId < b.storyId ? -1 : 1;
    if (a.paragraphIndex !== b.paragraphIndex) return a.paragraphIndex - b.paragraphIndex;
    return a.start - b.start;
  });
  return { matches, skippedLocked, skippedLockedStories };
}

/** `true` when `frameId` is painted by a locked frame or sits inside a locked group. */
function storyIsReplaceable(doc: Document, storyId: string): boolean {
  const frames = storyLocations(doc).get(storyId);
  if (frames === undefined) return false;
  return !frames.some((frame) => frame.locked);
}

/**
 * Builds one story's paragraphs with `matches` replaced by `replacement`, applying them from the
 * end of the paragraph so earlier offsets stay valid. Run objects the match does not touch are
 * copied verbatim; the replacement takes the first covered run's formatting.
 */
function rewriteParagraph(
  paragraph: Paragraph,
  matches: readonly TextMatch[],
  replacement: string,
): Paragraph {
  let runs: TextRun[] = paragraph.runs.map((run) => ({ ...run }));
  // Apply per paragraph, descending, recomputing run spans each time because a previous
  // replacement may have changed the offsets of everything after it.
  for (const match of [...matches].sort((a, b) => b.start - a.start)) {
    const spans: { start: number; end: number }[] = [];
    let cursor = 0;
    for (const run of runs) {
      spans.push({ start: cursor, end: cursor + run.text.length });
      cursor += run.text.length;
    }
    const first = spans.findIndex((span) => match.start >= span.start && match.start < span.end);
    const last = spans.findIndex((span) => match.end > span.start && match.end <= span.end);
    if (first < 0 || last < 0 || last < first) continue;
    const firstSpan = spans[first]!;
    const lastSpan = spans[last]!;
    const head = runs[first]!.text.slice(0, match.start - firstSpan.start);
    const tail = runs[last]!.text.slice(match.end - lastSpan.start);
    if (first === last) {
      runs[first] = { ...runs[first]!, text: head + replacement + tail };
      continue;
    }
    runs[first] = { ...runs[first]!, text: head + replacement };
    for (let index = first + 1; index < last; index += 1) {
      runs[index] = { ...runs[index]!, text: "" };
    }
    runs[last] = { ...runs[last]!, text: tail };
  }
  runs = runs.filter((run, index) => run.text.length > 0 || index === 0);
  return { ...paragraph, runs };
}

/**
 * Turns one already-found match into an `UpdateText` command, or `null` when the match no longer
 * addresses the same text (the document changed since it was found) or its story is locked. The
 * caller runs the command through the editor's `DocumentStore`, so the edit is one undo step.
 */
export function replaceMatch(
  doc: Document,
  match: FindMatch,
  replacement: string,
): UpdateText | null {
  const story = doc.stories[match.storyId];
  if (story === undefined) return null;
  const paragraph = story.paragraphs.find((candidate) => candidate.id === match.paragraphId);
  if (paragraph === undefined) return null;
  const text = paragraphText(paragraph);
  if (text.slice(match.start, match.end) !== match.text) return null;
  if (!storyIsReplaceable(doc, match.storyId)) return null;
  const paragraphs = story.paragraphs.map((candidate) =>
    candidate.id === match.paragraphId
      ? rewriteParagraph(candidate, [{ start: match.start, end: match.end }], replacement)
      : { ...candidate, runs: candidate.runs.map((run) => ({ ...run })) },
  );
  return { type: "UpdateText", storyId: match.storyId, paragraphs };
}

/**
 * Replaces every occurrence of `query` in every replaceable story.
 *
 * Returns one `UpdateText` per changed story. Executing the whole array through
 * `DocumentStore.executeBatch` makes the replacement ONE undo step (the dialog does exactly
 * that), while keeping the command vocabulary typed and per-story. Stories painted by a locked
 * frame are skipped and counted in `skippedLocked`.
 */
export function replaceAllMatches(
  doc: Document,
  query: string,
  replacement: string,
  options: FindReplaceOptions = {},
): ReplaceAllResult {
  const found = findDocumentMatches(doc, query, options);
  const byStory = new Map<string, FindMatch[]>();
  for (const match of found.matches) {
    const list = byStory.get(match.storyId) ?? [];
    list.push(match);
    byStory.set(match.storyId, list);
  }

  const commands: UpdateText[] = [];
  let replaced = 0;
  for (const [storyId, matches] of byStory) {
    const story: Story | undefined = doc.stories[storyId];
    if (story === undefined) continue;
    const byParagraph = new Map<string, TextMatch[]>();
    for (const match of matches) {
      const list = byParagraph.get(match.paragraphId) ?? [];
      list.push({ start: match.start, end: match.end });
      byParagraph.set(match.paragraphId, list);
    }
    let changed = 0;
    for (const list of byParagraph.values()) changed += list.length;
    const paragraphs = story.paragraphs.map((paragraph) => {
      const list = byParagraph.get(paragraph.id);
      return list === undefined
        ? { ...paragraph, runs: paragraph.runs.map((run) => ({ ...run })) }
        : rewriteParagraph(paragraph, list, replacement);
    });
    commands.push({ type: "UpdateText", storyId, paragraphs });
    replaced += changed;
  }

  return { commands, replaced, skippedLocked: found.skippedLocked };
}
