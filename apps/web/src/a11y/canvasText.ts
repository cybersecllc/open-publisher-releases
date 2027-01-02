/**
 * The selected text frame's words, for assistive technology (#722, audit item A13).
 *
 * The pane's object run (A8) lets a screen-reader user *select* a text frame, and the page-level
 * `page-text` region (A13, `pageText.ts`) reads the page back from `LayoutResult`. What neither
 * gives is the answer to "what did I just select?": the frame's label names its kind, and the
 * glyphs are `<text>` runs, which are presentational.
 *
 * This module answers that from the **document model**, not from the paint:
 *
 *   - the text is the story's own content — `storyText(story.paragraphs)`, the same string the
 *     editor's `<textarea>` edits and the same content `@opub/layout` measures. Runs are
 *     concatenated in the model, so the spaces the author typed survive; nothing here re-measures,
 *     re-wraps or walks the SVG;
 *   - it is derived only when *exactly one* object is selected **and** that object is a text frame.
 *     An empty selection and a multi-selection yield `null`, so the mirror is unmounted rather than
 *     left announcing a stale frame;
 *   - a non-text object yields `null` too: images, shapes and tables still describe only their kind
 *     (recorded as the remaining A13 gap), so this mirror never claims to speak for them;
 *   - visibility is deliberately **not** a filter. A user who selected a hidden frame asked for it,
 *     and withholding its words would be the omission this mirror exists to prevent.
 *
 * ## The announcement cap
 *
 * `CANVAS_TEXT_CAP` bounds what a screen reader is asked to read: the first 500 Unicode code
 * points of the story, plus a single `…` when anything was cut. A frame can hold a whole article,
 * and `aria-describedby` is read *every time the pane is focused or the selection changes* — an
 * unbounded mirror would turn one `Tab` into minutes of speech. 500 characters is a short
 * paragraph: enough to identify the frame's opening and its subject, short enough that stepping
 * through a page stays usable. The cap counts code points (never UTF-16 units) so an emoji or an
 * astral character is never split in half. The full text remains reachable where it always was —
 * `Enter`/`F2` opens the frame in a real `<textarea>`.
 */
import type { PageObject, Story } from "@opub/core";

import { storyText } from "../editing/textEdit.js";

/**
 * The most characters a selected frame announces: the first `CANVAS_TEXT_CAP` code points plus
 * `…` when the story is longer. See the module comment for why this is bounded at all.
 */
export const CANVAS_TEXT_CAP = 500;

/** The `…` appended to an announcement that hit {@link CANVAS_TEXT_CAP}. */
export const CANVAS_TEXT_ELLIPSIS = "…";

/** One selected text frame's announcement, and the identity the mirror element carries. */
export interface CanvasTextMirror {
  /** The selected frame's object id (`data-object-id`). */
  readonly objectId: string;
  /** The frame's story id; the memo key in `PageView` (`data-story-id`). */
  readonly storyId: string;
  /** The announced text: the story's first {@link CANVAS_TEXT_CAP} code points, maybe `…`. */
  readonly text: string;
  /** The story's full length in code points, before the cap. */
  readonly fullLength: number;
  /** True when {@link text} is a prefix of the story rather than all of it. */
  readonly truncated: boolean;
}

/**
 * Finds an object by id, descending into groups — the same walk selection uses.
 *
 * Exported for `canvasObject.ts`, which needs the identical descent for images and tables; two
 * walks would be two answers to "what did the user select".
 */
export function findObject(objects: readonly PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id) return object;
    if (object.type === "group") {
      const child = findObject(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

/**
 * The story of the single selected text frame on this page, or `null`.
 *
 * `null` is the whole rule: an empty selection, a multi-selection, an object not on this page, a
 * hidden-by-the-selection-restore case, or a selected object that is not a text frame all answer
 * `null` here, and the caller renders no mirror. Returning the frame's own ids (not the layout's)
 * is what lets the caller memoise on the story id alone.
 */
export function selectedTextStory(
  objects: readonly PageObject[],
  selectedIds: readonly string[],
): { readonly objectId: string; readonly storyId: string } | null {
  if (selectedIds.length !== 1) return null;
  const id = selectedIds[0];
  if (id === undefined) return null;
  const object = findObject(objects, id);
  if (object === undefined || object.type !== "text") return null;
  return { objectId: object.id, storyId: object.storyId };
}

/**
 * Trims `text` to the announcement cap. Exposed for the test and for the comment's rule.
 *
 * Code points, not UTF-16 units: `Array.from` iterates a string by code point, so a surrogate
 * pair is one character and the ellipsis never lands inside one.
 */
export function capCanvasText(text: string): {
  readonly text: string;
  readonly fullLength: number;
  readonly truncated: boolean;
} {
  const characters = Array.from(text);
  if (characters.length <= CANVAS_TEXT_CAP) {
    return { text, fullLength: characters.length, truncated: false };
  }
  return {
    text: `${characters.slice(0, CANVAS_TEXT_CAP).join("")}${CANVAS_TEXT_ELLIPSIS}`,
    fullLength: characters.length,
    truncated: true,
  };
}

/**
 * The mirror for a resolved selection target, or `null` when there is no such story.
 *
 * The story is the document's own content; a frame whose `storyId` names nothing (a malformed
 * document the invariants should already have refused) yields `null` rather than an empty
 * announcement. `story.paragraphs` is passed to {@link storyText} unchanged — no paragraph is
 * dropped, split or joined here.
 */
export function canvasTextMirror(
  target: { readonly objectId: string; readonly storyId: string },
  story: Story | undefined,
): CanvasTextMirror | null {
  if (story === undefined) return null;
  const full = storyText(story.paragraphs);
  if (full === "") return null;
  const capped = capCanvasText(full);
  return {
    objectId: target.objectId,
    storyId: target.storyId,
    text: capped.text,
    fullLength: capped.fullLength,
    truncated: capped.truncated,
  };
}

/**
 * The whole rule in one call: selection ids + the page's objects + the document's stories.
 *
 * `PageView` uses the two steps separately so it can memoise `canvasTextMirror` on the selected
 * story id; tests use this entry point. Either way the answer depends on the document model only —
 * `LayoutResult` never appears in the signature, which is the "selection never re-lays-out"
 * property made structural.
 */
export function canvasTextForSelection(
  objects: readonly PageObject[],
  stories: Readonly<Record<string, Story>>,
  selectedIds: readonly string[],
): CanvasTextMirror | null {
  const target = selectedTextStory(objects, selectedIds);
  if (target === null) return null;
  return canvasTextMirror(target, stories[target.storyId]);
}
