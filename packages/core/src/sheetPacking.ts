/**
 * Mail-merge sheet packing (issue #467) — one distinct record per slot of a multi-up sheet.
 *
 * The two built-in multi-up templates author a single sheet page whose text frames all share one
 * story: thirty label frames pointing at `s-al-address`, six badge frames at `s-nb-badge`. That is
 * the right model for editing (change the block once, all slots follow), but expanding it record by
 * record produces one full sheet per record — page 1 repeats Person 1 thirty times. Classic label
 * mail merge instead puts consecutive records in consecutive slots: 30 records fill one sheet, 35
 * records fill two with five blank slots on the second.
 *
 * This module is the packer. It is record-level, so it lives in `@opub/core` next to
 * `expandDocument` and never touches layout, geometry or PDF: it only re-points each slot frame at
 * a story bound to that slot's record. Positions stay whatever the document authored, so the one
 * layout engine still decides where every glyph sits.
 *
 * ## Slot model
 *
 * {@link detectNupSheetPlan} finds the sheet's slots without any template-specific constant: on
 * page 0 it takes the top-level text frames (document order, which the template builders emit in
 * reading order) whose story contains a `{{Field}}` token, groups them by story id and keeps the
 * largest group. Two or more frames sharing a merge story is a multi-up sheet; anything else is a
 * plain document and returns `null`. Nothing is guessed from frame ids, names or geometry.
 *
 * ## Packing
 *
 * {@link packSheets} is a pure function of `(document, records, slotCount)`: it expands the
 * records through `expandDocument` (so binding, blank-paragraph suppression, id suffixes and
 * warnings are exactly the engine's) and then assembles one document per sheet. Sheet `s`, slot
 * `i` (row-major, 0-based) shows record `s · slotCount + i`; the last sheet's unused slots get an
 * empty story, so they print blank instead of repeating a record. Unused slots are reported as
 * `blankSlotsOnLastSheet`.
 *
 * ## Determinism and idempotence
 *
 * The output is a pure function of its inputs, and the input document is never mutated (every
 * sheet is a fresh `structuredClone`). Story ids come straight from `expandDocument`
 * (`<storyId>-r<record number>`, unique inside a sheet because every record appears at most once),
 * while sheet-only ids carry `-sheet<sheet number>`: the document id, the page id, every slot
 * frame id and the empty stories. Running `packSheets` twice on the same document and records
 * therefore produces byte-identical documents (the same bar `expandDocument` is held to), and
 * `structuredClone` of the input before the call compares equal afterwards.
 *
 * ## Limits (deliberate, checked rather than silent)
 *
 * Packing is sheet-level, so it only understands a one-page multi-up sheet with independent
 * (unlinked) slot frames. `packSheets` throws instead of producing wrong output when: the document
 * has more than one page, the requested slot count exceeds the detected slots, or a slot frame is
 * part of a frame chain (a linked chain would have to be cloned per slot, which this slice does
 * not do). Master-page objects come from the sheet's first record; a merge field on a master page
 * is not per-slot in this slice.
 */
import { expandDocument, type MailMergeRecord, type MergeWarning } from "./mailmerge.js";
import type { Document, Page, Paragraph, PageObject, Story, TextFrameObject } from "./schema.js";

/** A multi-up sheet's slot geometry: the frames and the story they all bind. */
export interface NupSheetPlan {
  /** Page the slots live on. Always `0` in this slice. */
  readonly pageIndex: number;
  /** Story every slot frame points at; its paragraphs carry the merge fields. */
  readonly storyId: string;
  /** Slot frame ids in reading order (top-level document order). */
  readonly frameIds: readonly string[];
  /** `frameIds.length`. */
  readonly slotCount: number;
}

/** True when a story contains at least one `{{Field}}` token. */
function storyHasMergeFields(story: Story | undefined): boolean {
  if (story === undefined) return false;
  return story.paragraphs.some((paragraph) =>
    paragraph.runs.some((run) => run.text.includes("{{")),
  );
}

/**
 * Finds the multi-up slot grid of `doc`, or `null` when the document is not a multi-up sheet.
 *
 * Only top-level text frames on page 0 are considered; a frame inside a group is not a slot. Ties
 * between equally sized story groups are broken by first appearance in document order, so the
 * result is deterministic.
 */
export function detectNupSheetPlan(doc: Document): NupSheetPlan | null {
  const page: Page | undefined = doc.pages[0];
  if (page === undefined) return null;

  const byStory = new Map<string, string[]>();
  for (const object of page.objects) {
    if (object.type !== "text") continue;
    if (object.visible === false) continue;
    if (!storyHasMergeFields(doc.stories[object.storyId])) continue;
    const ids = byStory.get(object.storyId);
    if (ids === undefined) byStory.set(object.storyId, [object.id]);
    else ids.push(object.id);
  }

  let best: { storyId: string; frameIds: string[] } | null = null;
  for (const [storyId, frameIds] of byStory) {
    if (best === null || frameIds.length > best.frameIds.length) {
      best = { storyId, frameIds };
    }
  }
  if (best === null || best.frameIds.length < 2) return null;

  return {
    pageIndex: 0,
    storyId: best.storyId,
    frameIds: best.frameIds,
    slotCount: best.frameIds.length,
  };
}

/** Options for {@link packSheets}. */
export interface PackSheetsOptions {
  /**
   * Suffix appended to a record's expanded ids, defaulting to `-r<record number>` (1-based) — the
   * same contract as `expandDocument`.
   */
  readonly idSuffix?: (recordIndex: number) => string;
  /**
   * 0-based sheet numbers to build, in the order given. Omit for every sheet. Used by the preview
   * to build only the sheet a record sits on.
   */
  readonly sheetNumbers?: readonly number[];
}

/** Sheets produced from a record list, plus the warnings raised while binding them. */
export interface PackedSheets {
  readonly sheets: readonly Document[];
  readonly warnings: readonly MergeWarning[];
  /** The slot grid the sheets were packed onto. */
  readonly plan: NupSheetPlan;
  /** Slots actually used per sheet (the argument, not necessarily `plan.slotCount`). */
  readonly slotCount: number;
  /** Number of sheets in the whole job, regardless of `sheetNumbers`. */
  readonly sheetCount: number;
  /** Empty slots on the final sheet; `0` when the record count divides evenly. */
  readonly blankSlotsOnLastSheet: number;
}

const defaultIdSuffix = (recordIndex: number): string => `-r${recordIndex + 1}`;

/** `ceil(records / slots)`; `0` for an empty record list. */
export function packedSheetCount(recordCount: number, slotCount: number): number {
  if (!Number.isInteger(slotCount) || slotCount < 1) {
    throw new RangeError(`slotCount must be a positive integer (got ${String(slotCount)})`);
  }
  if (!Number.isInteger(recordCount) || recordCount < 0) {
    throw new RangeError(`recordCount must be a non-negative integer (got ${String(recordCount)})`);
  }
  return recordCount === 0 ? 0 : Math.ceil(recordCount / slotCount);
}

/** An empty story for a trailing slot: nothing to print, so the slot stays blank. */
function blankStory(id: string): Story {
  return { id, paragraphs: [] };
}

/** Replaces a slot frame with the sheet's own copy pointing at the slot's story. */
function slotFrame(object: TextFrameObject, id: string, storyId: string): TextFrameObject {
  return { ...object, id, storyId, prevFrameId: null, nextFrameId: null };
}

/**
 * Packs `records` onto multi-up sheets: consecutive records fill consecutive slots.
 *
 * See the module docs for the slot model, determinism and the checked limits. Throws a
 * `RangeError` for a bad slot count or sheet selection, and a plain `Error` when the document is
 * not a packable multi-up sheet.
 */
export function packSheets(
  doc: Document,
  records: readonly MailMergeRecord[],
  slotCount: number,
  options: PackSheetsOptions = {},
): PackedSheets {
  const plan = detectNupSheetPlan(doc);
  if (plan === null) {
    throw new Error(
      "This document is not a multi-up sheet: no two text frames on page 1 share a merge-field story.",
    );
  }
  if (!Number.isInteger(slotCount) || slotCount < 2) {
    throw new RangeError(`slotCount must be at least 2 (got ${String(slotCount)})`);
  }
  if (slotCount > plan.slotCount) {
    throw new RangeError(
      `slotCount ${slotCount} exceeds the ${plan.slotCount} slot frame(s) sharing "${plan.storyId}"`,
    );
  }
  if (doc.pages.length !== 1) {
    throw new Error(
      `Sheet packing needs a one-page multi-up sheet; "${doc.id}" has ${doc.pages.length} pages`,
    );
  }

  const page = doc.pages[0];
  if (page === undefined) throw new Error("The document has no pages.");
  const slotFrameIds = plan.frameIds.slice(0, slotCount);
  const firstFrameId = slotFrameIds[0];
  if (firstFrameId === undefined) throw new Error("The sheet has no slot frames.");

  const topLevel = new Map<string, PageObject>();
  for (const object of page.objects) topLevel.set(object.id, object);
  for (const frameId of slotFrameIds) {
    const frame = topLevel.get(frameId);
    if (frame === undefined || frame.type !== "text") {
      throw new Error(`Slot frame "${frameId}" is not a top-level text frame.`);
    }
    if (frame.prevFrameId != null || frame.nextFrameId != null) {
      throw new Error(
        `Slot frame "${frameId}" is part of a frame chain; packing needs independent frames.`,
      );
    }
  }

  const idSuffix = options.idSuffix ?? defaultIdSuffix;
  const sheetCount = packedSheetCount(records.length, slotCount);
  const sheetNumbers = resolveSheetNumbers(options.sheetNumbers, sheetCount);
  const blankSlotsOnLastSheet = records.length === 0 ? 0 : sheetCount * slotCount - records.length;

  if (sheetNumbers.length === 0) {
    return {
      sheets: [],
      warnings: [],
      plan,
      slotCount,
      sheetCount,
      blankSlotsOnLastSheet,
    };
  }

  // One expansion for every record the requested sheets need, so ids and warnings are the
  // engine's own and a subset preview keeps the source row's `-r<n>` suffix.
  const neededIndexes = [
    ...new Set(
      sheetNumbers.flatMap((sheet) => recordIndexesOnSheet(sheet, records.length, slotCount)),
    ),
  ].sort((a, b) => a - b);
  const { documents, warnings } = expandDocument(
    doc,
    { headers: [], rows: records },
    { idSuffix, recordNumbers: neededIndexes.map((index) => index + 1) },
  );
  const expandedByIndex = new Map<number, Document>();
  neededIndexes.forEach((recordIndex, position) => {
    const expanded = documents[position];
    if (expanded !== undefined) expandedByIndex.set(recordIndex, expanded);
  });

  const sheets = sheetNumbers.map((sheetNumber) => {
    const indexes = recordIndexesOnSheet(sheetNumber, records.length, slotCount);
    const firstIndex = indexes[0];
    if (firstIndex === undefined) throw new Error(`Sheet ${sheetNumber + 1} has no records.`);
    const base = expandedByIndex.get(firstIndex);
    if (base === undefined) throw new Error(`Record ${firstIndex + 1} was not expanded.`);

    const sheetSuffix = `-sheet${sheetNumber + 1}`;
    const next = structuredClone(base);
    next.id = `${doc.id}${sheetSuffix}`;
    delete next.mailMerge;

    // Start from the base's non-slot stories, then add one story per slot of this sheet.
    const slotStoryKeys = new Set<string>();
    for (const index of indexes) slotStoryKeys.add(`${plan.storyId}${idSuffix(index)}`);
    const stories: Record<string, Story> = {};
    for (const [key, story] of Object.entries(base.stories)) {
      if (!slotStoryKeys.has(key)) stories[key] = story;
    }

    const frameStories = new Map<string, string>();
    indexes.forEach((recordIndex, slot) => {
      const expanded = expandedByIndex.get(recordIndex);
      const storyKey = `${plan.storyId}${idSuffix(recordIndex)}`;
      const story = expanded?.stories[storyKey];
      if (story === undefined) {
        throw new Error(`Record ${recordIndex + 1} has no story "${storyKey}".`);
      }
      stories[storyKey] = story;
      frameStories.set(slotFrameIds[slot] ?? "", storyKey);
    });
    for (let slot = indexes.length; slot < slotCount; slot += 1) {
      const frameId = slotFrameIds[slot] ?? "";
      const blankId = `${plan.storyId}-sheet${sheetNumber + 1}-blank${slot + 1}`;
      stories[blankId] = blankStory(blankId);
      frameStories.set(frameId, blankId);
    }
    next.stories = stories;

    const baseSuffix = idSuffix(firstIndex);
    next.pages = next.pages.map((basePage, pageIndex) => {
      if (pageIndex !== plan.pageIndex) return basePage;
      const objects = basePage.objects.map((object) => {
        if (object.type !== "text") return object;
        // Base object ids already carry the first record's suffix; match the authored slot id.
        const authored = slotFrameIds.find((frameId) => object.id === `${frameId}${baseSuffix}`);
        const storyId = authored === undefined ? undefined : frameStories.get(authored);
        if (authored === undefined || storyId === undefined) return object;
        return slotFrame(object, `${authored}${sheetSuffix}`, storyId);
      });
      return { ...basePage, id: `${page.id}${sheetSuffix}`, objects };
    });

    return next;
  });

  return { sheets, warnings, plan, slotCount, sheetCount, blankSlotsOnLastSheet };
}

/** 0-based source record indexes shown on one sheet, in slot order. */
function recordIndexesOnSheet(
  sheetNumber: number,
  recordCount: number,
  slotCount: number,
): number[] {
  const indexes: number[] = [];
  for (let slot = 0; slot < slotCount; slot += 1) {
    const recordIndex = sheetNumber * slotCount + slot;
    if (recordIndex < recordCount) indexes.push(recordIndex);
  }
  return indexes;
}

/** Validates and normalises `sheetNumbers`, defaulting to every sheet in order. */
function resolveSheetNumbers(
  sheetNumbers: readonly number[] | undefined,
  sheetCount: number,
): number[] {
  if (sheetNumbers === undefined) {
    return Array.from({ length: sheetCount }, (_unused, index) => index);
  }
  const seen = new Set<number>();
  for (const sheetNumber of sheetNumbers) {
    if (!Number.isInteger(sheetNumber) || sheetNumber < 0 || sheetNumber >= sheetCount) {
      throw new RangeError(
        `sheet number ${sheetNumber} is outside 0..${sheetCount - 1}; the job has ${sheetCount} sheet(s)`,
      );
    }
    if (seen.has(sheetNumber)) {
      throw new RangeError(`sheet number ${sheetNumber} is requested more than once`);
    }
    seen.add(sheetNumber);
  }
  return [...sheetNumbers];
}

/** The paragraph list of one slot's story, for tests and diagnostics. */
export function slotParagraphs(doc: Document, frameId: string): readonly Paragraph[] {
  for (const page of doc.pages) {
    for (const object of page.objects) {
      if (object.type === "text" && object.id === frameId) {
        return doc.stories[object.storyId]?.paragraphs ?? [];
      }
    }
  }
  return [];
}
