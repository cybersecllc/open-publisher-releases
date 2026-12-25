import type { Document, Page, TextFrameObject } from "@opub/core";

import type { TextCaret } from "./textEdit.js";

/**
 * Keyboard entry into canvas text editing (#40, audit item A8/A15).
 *
 * Until now the only way into the text-editing overlay was a double-click on the frame: `PageView`
 * derived the caret from the click point and no key did the same. That made "type into a frame"
 * unreachable for a keyboard-only user, and the commit path left focus on `document.body` because
 * the overlay field simply unmounted.
 *
 * This module holds the decision — *may this frame be edited, and from where does the caret start?*
 * — as a pure function over the document model, so both the canvas key handler and its unit test
 * read the same rule. The store action and the DOM focus are the caller's job.
 *
 * The rule: the frame must exist on the given page, be a text frame, be unlocked (a locked object
 * is not editable from any input), and its story must exist. A caret may be supplied — a
 * double-click supplies the point-derived one — but a keyboard entry starts at the story's first
 * character.
 */
export interface TextEditSeed {
  readonly frameId: string;
  readonly storyId: string;
  readonly pageIndex: number;
  readonly caret: TextCaret;
}

/** Keys that start a text edit on the focused canvas, matching common DTP conventions. */
export const TEXT_EDIT_KEYS: readonly string[] = ["Enter", "F2"];

/** True when the frame on `page` can be opened for text editing. */
export function isEditableTextFrame(page: Page | undefined, frameId: string): boolean {
  if (page === undefined) return false;
  const frame = page.objects.find((object) => object.id === frameId);
  return frame !== undefined && frame.type === "text" && !frame.locked;
}

/**
 * The session a keyboard entry would start for `frameId`, or `null` when that frame is not an
 * editable text frame. `caret` defaults to the start of the story.
 */
export function textEditSeedFor(
  document: Document,
  pageIndex: number,
  frameId: string,
  caret: TextCaret = { paragraphIndex: 0, charOffset: 0 },
): TextEditSeed | null {
  const page = document.pages[pageIndex];
  if (page === undefined) return null;
  const frame = page.objects.find(
    (object): object is TextFrameObject => object.id === frameId && object.type === "text",
  );
  if (frame === undefined || frame.locked) return null;
  if (document.stories[frame.storyId] === undefined) return null;
  return { frameId: frame.id, storyId: frame.storyId, pageIndex, caret };
}

/**
 * The frame a canvas key press should edit: the single selected text frame on the active page.
 *
 * A multi-selection has no obvious caret, so it is not an edit target — pressing Enter on two
 * selected frames must stay a no-op rather than silently pick one.
 */
export function selectedTextFrameId(
  document: Document,
  pageIndex: number,
  selectedObjectIds: readonly string[],
): string | null {
  if (selectedObjectIds.length !== 1) return null;
  const page = document.pages[pageIndex];
  const frameId = selectedObjectIds[0]!;
  return isEditableTextFrame(page, frameId) ? frameId : null;
}
