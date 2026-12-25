/**
 * Master-page view helpers (#34 UI slice).
 *
 * Everything the Master Pages panel and the page-numbers inspector show is derived here, from the
 * parsed document alone: which masters exist, which pages use each of them, whether a master's text
 * carries the reserved `{{pageNumber}}` / `{{pageCount}}` tokens, and what those tokens resolve to
 * on a given page. No React, no DOM, no store — the components are thin over these functions and
 * the unit tests in `tests/unit/master-pages-ui.test.ts` exercise them without a browser.
 *
 * Token detection mirrors `packages/layout/src/tokens.ts` (braces, optional surrounding whitespace,
 * no nested braces) and the *resolution* is that same engine's `expandTokens`, not a second
 * implementation: the preview in the inspector must print what the paginator will paint.
 */
import type { MasterPage, PageObject, Story, TextFrameObject, Document } from "@opub/core";
import { expandTokens } from "@opub/layout";

/** Which reserved page tokens a master's text uses, and the frames that carry them. */
export interface MasterTokenUsage {
  readonly usesPageNumber: boolean;
  readonly usesPageCount: boolean;
  /** Text-frame ids (nested group children included) whose story text carries a page token. */
  readonly frameIds: readonly string[];
}

/** One master page plus everything the panel needs to show it, derived from the document. */
export interface MasterPageEntry {
  readonly id: string;
  readonly name: string;
  /** The schema's watermark layer flag; absent means "not a watermark". */
  readonly watermark: boolean;
  readonly objectCount: number;
  /** 0-based indices of the pages that name this master, in document order. */
  readonly pageIndices: readonly number[];
  readonly pageIds: readonly string[];
  readonly tokens: MasterTokenUsage;
}

/** One master text frame's token content: the authored template and what it resolves to here. */
export interface TokenPreviewRow {
  readonly frameId: string;
  readonly storyId: string;
  /** The story's text with the tokens left as authored (paragraphs joined with newlines). */
  readonly template: string;
  /** The same text with `{{pageNumber}}` / `{{pageCount}}` expanded for this page. */
  readonly resolved: string;
}

/** What the page-numbers inspector shows for the active page. */
export interface PageNumberReport {
  /** 1-based number of the page being viewed. */
  readonly pageNumber: number;
  readonly pageCount: number;
  readonly masterId: string | null;
  readonly masterName: string | null;
  /** Token rows from the active page's master (empty when there is no master or it has none). */
  readonly rows: readonly TokenPreviewRow[];
  /** Document-wide problems, in master order. Empty means nothing to warn about. */
  readonly warnings: readonly string[];
}

const NO_TOKENS: MasterTokenUsage = { usesPageNumber: false, usesPageCount: false, frameIds: [] };

/** Same token shape as the layout engine: `{{`, optional whitespace, a brace-free name, `}}`. */
const TOKEN_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** The reserved paginator token names, in the order the UI lists them. */
export const PAGE_TOKEN_NAMES = ["pageNumber", "pageCount"] as const;

export type PageTokenName = (typeof PAGE_TOKEN_NAMES)[number];

/** Which reserved page tokens `text` contains. Other `{{…}}` tokens (merge fields) are ignored. */
export function pageTokensIn(text: string): { pageNumber: boolean; pageCount: boolean } {
  const found = { pageNumber: false, pageCount: false };
  if (!text.includes("{{")) return found;
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const name = (match[1] ?? "").trim();
    if (name === "pageNumber") found.pageNumber = true;
    else if (name === "pageCount") found.pageCount = true;
  }
  return found;
}

/** Every text frame in `objects`, descending into groups. */
export function textFramesIn(objects: readonly PageObject[]): TextFrameObject[] {
  const frames: TextFrameObject[] = [];
  for (const object of objects) {
    if (object.type === "text") frames.push(object);
    else if (object.type === "group") frames.push(...textFramesIn(object.children));
  }
  return frames;
}

/** A story's text as authored, one line per paragraph (what the token preview starts from). */
export function storyText(story: Story | undefined): string {
  if (story === undefined) return "";
  return story.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join("\n");
}

/** The active page's master, or `null` when the page has none (or names a missing one). */
export function masterForPage(document: Document, pageIndex: number): MasterPage | null {
  const page = document.pages[pageIndex];
  if (page === undefined) return null;
  const masterId = page.masterPageId;
  if (masterId === null || masterId === undefined) return null;
  return document.masterPages[masterId] ?? null;
}

/** 0-based indices of every page that names `masterId`, in document order. */
export function pagesUsingMaster(document: Document, masterId: string): number[] {
  const indices: number[] = [];
  document.pages.forEach((page, index) => {
    if (page.masterPageId === masterId) indices.push(index);
  });
  return indices;
}

/** Which page tokens one master's text uses, and on which frames. */
export function masterTokenUsage(document: Document, master: MasterPage): MasterTokenUsage {
  const frameIds: string[] = [];
  let usesPageNumber = false;
  let usesPageCount = false;
  for (const frame of textFramesIn(master.objects)) {
    const found = pageTokensIn(storyText(document.stories[frame.storyId]));
    if (!found.pageNumber && !found.pageCount) continue;
    frameIds.push(frame.id);
    usesPageNumber = usesPageNumber || found.pageNumber;
    usesPageCount = usesPageCount || found.pageCount;
  }
  return { usesPageNumber, usesPageCount, frameIds };
}

/** Every master in the document with its usage, in `document.masterPages` key order. */
export function masterPageEntries(document: Document): MasterPageEntry[] {
  return Object.values(document.masterPages).map((master) => {
    const pageIndices = pagesUsingMaster(document, master.id);
    return {
      id: master.id,
      name: master.name,
      watermark: master.watermark === true,
      objectCount: master.objects.length,
      pageIndices,
      pageIds: pageIndices.map((index) => document.pages[index]!.id),
      tokens: masterTokenUsage(document, master),
    };
  });
}

/**
 * Masters whose text uses a page token but which no page uses.
 *
 * A footer master that no page is assigned to renders nowhere, so `{{pageNumber}}` there is dead
 * text: the panel and the inspector both warn about it by name instead of leaving the user to
 * notice that the footer simply is not there.
 */
export function unassignedTokenMasters(document: Document): MasterPageEntry[] {
  return masterPageEntries(document).filter(
    (entry) =>
      entry.pageIndices.length === 0 && (entry.tokens.usesPageNumber || entry.tokens.usesPageCount),
  );
}

/** The token names a usage object carries, as `{{pageNumber}}`-style strings for messages. */
export function tokenLabels(tokens: MasterTokenUsage): string[] {
  const labels: string[] = [];
  if (tokens.usesPageNumber) labels.push("{{pageNumber}}");
  if (tokens.usesPageCount) labels.push("{{pageCount}}");
  return labels;
}

/** The warning message for a master that uses page tokens and is assigned nowhere. */
export function unassignedTokenWarning(entry: MasterPageEntry): string {
  return `Master “${entry.name}” uses ${tokenLabels(entry.tokens).join(" / ")} but is not assigned to any page.`;
}

/** Expands a story's page tokens for one page, paragraph by paragraph (newlines preserved). */
export function resolveStoryTokens(
  story: Story | undefined,
  context: { pageNumber: number; pageCount: number },
): string {
  if (story === undefined) return "";
  return story.paragraphs
    .map((paragraph) => expandTokens(paragraph.runs.map((run) => run.text).join(""), context).text)
    .join("\n");
}

/** Everything the page-numbers inspector shows for `pageIndex`. */
export function pageNumberReport(document: Document, pageIndex: number): PageNumberReport {
  const pageNumber = pageIndex + 1;
  const pageCount = document.pages.length;
  const master = masterForPage(document, pageIndex);
  const warnings = unassignedTokenMasters(document).map(unassignedTokenWarning);

  if (master === null) {
    return {
      pageNumber,
      pageCount,
      masterId: null,
      masterName: null,
      rows: [],
      warnings,
    };
  }

  const context = { pageNumber, pageCount };
  const rows: TokenPreviewRow[] = textFramesIn(master.objects)
    .map((frame) => {
      const story = document.stories[frame.storyId];
      const template = storyText(story);
      const found = pageTokensIn(template);
      if (!found.pageNumber && !found.pageCount) return null;
      return {
        frameId: frame.id,
        storyId: frame.storyId,
        template,
        resolved: resolveStoryTokens(story, context),
      };
    })
    .filter((row): row is TokenPreviewRow => row !== null);

  return { pageNumber, pageCount, masterId: master.id, masterName: master.name, rows, warnings };
}

/** One-line summary of a token usage for compact UI: `{{pageNumber}} of {{pageCount}}`. */
export function tokenSummary(tokens: MasterTokenUsage): string {
  if (tokens.usesPageNumber && tokens.usesPageCount) return "{{pageNumber}} of {{pageCount}}";
  return tokenLabels(tokens).join("") || "none";
}

/**
 * The panel's one-line usage summary: `1, 2, 3` for up to three pages, then `1, 2, 3 (+n)`. Keeps
 * the rail to one line per master however many pages use it.
 */
export function usageSummary(pageIndices: readonly number[]): string {
  if (pageIndices.length === 0) return "Not assigned";
  const shown = pageIndices.slice(0, 3).map((index) => index + 1);
  const extra = pageIndices.length - shown.length;
  return `Pages ${shown.join(", ")}${extra > 0 ? ` (+${extra})` : ""}`;
}

/**
 * Why the Delete button is disabled, in plain English, or `null` when it is enabled (#219).
 *
 * This is the panel's enable rule for deletion, kept pure and exported so the unit test in
 * `tests/unit/master-panel-enable-rules.test.ts` can pin it without a browser: a master that any
 * page names cannot be deleted, because the command refuses a document with a dangling
 * `masterPageId`. The panel still carries the reason as the button's `title`, but a tooltip is not
 * an explanation: a disabled button is skipped by the tab order and a title is not announced, so
 * the reason also renders as visible text tied to the button with `aria-describedby`.
 */
export function deleteBlockedReason(pageIndices: readonly number[]): string | null {
  if (pageIndices.length === 0) return null;
  const shown = pageIndices.slice(0, 3).map((index) => index + 1);
  const extra = pageIndices.length - shown.length;
  const where = `page${shown.length === 1 ? "" : "s"} ${shown.join(", ")}${
    extra > 0 ? ` (+${extra})` : ""
  }`;
  return `In use on ${where}: clear it there first.`;
}

/**
 * A default name for a new master page that no master in `document` carries yet: `Master 1`,
 * `Master 2`, … Names are the only user-facing identifier the panel and the Layers badge show, so
 * two masters must not read the same — the id (which the schema only requires to be non-empty and
 * unique) stays opaque.
 */
export function nextMasterName(document: Document): string {
  const taken = new Set(Object.values(document.masterPages).map((master) => master.name));
  for (let index = 1; ; index += 1) {
    const name = `Master ${index}`;
    if (!taken.has(name)) return name;
  }
}

export { NO_TOKENS };
