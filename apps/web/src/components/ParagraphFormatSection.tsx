/**
 * Paragraph formatting controls for a selected (or edited) text frame (issue #191).
 *
 * `@opub/layout` already resolves and lays out every field this panel writes — alignment,
 * line height, paragraph spacing, first-line indent and list type. The panel therefore only
 * exposes controls: it never measures, re-wraps or repaints text itself, and it never invents a
 * second document. Every edit is one typed `UpdateText` command addressed to the frame's story
 * (a story is shared by every frame in its chain), so the canvas, the editor and the PDF exporter
 * all read the same paragraphs and a single undo step reverts one change.
 *
 * The pure `paragraphFormatCommand` below carries the whole contract — which paragraphs are
 * targeted, what the next story looks like, and `null` for a no-op — so the unit tests assert the
 * command payload and undo without a DOM.
 *
 * What the controls *show* comes from `paragraphFormatDisplay` (#178, acceptance 2): the same
 * `resolveParagraphStyle` cascade the engine laid out with, resolved over exactly the paragraphs a
 * click writes. A frame whose paragraphs disagree on a field reports `mixed` — no button pressed,
 * an empty input with a `Mixed` placeholder — so a control never paints the first paragraph's value
 * beside the second paragraph's and quietly offer to overwrite it.
 *
 * Drop cap (#265) is the one control that does not write a paragraph field through `UpdateText`:
 * `SetParagraphDropCapLines` addresses a single paragraph by id, so its pure helper
 * (`paragraphDropCapCommand`) never fans out over a story.
 */
import {
  type Document,
  type DropCapLines,
  type Paragraph,
  type SetParagraphDropCapLines,
  type TextFrameObject,
} from "@opub/core";
import { resolveParagraphStyle } from "@opub/layout";

import {
  applyParagraphFormat,
  isMixed,
  paragraphFormatCommand,
  paragraphFormatDisplay,
  type Mixed,
  type ParagraphFormatPatch,
} from "../editing/paragraphFormat.js";
import { useDocumentStore } from "../state/documentStore.js";

/**
 * The pure contract lives in `editing/paragraphFormat.ts`, shared with the selection
 * quick-format bar (#271) so both write the same `UpdateText`; re-exported here for the callers
 * that already import it from this panel.
 */
export { applyParagraphFormat, paragraphFormatCommand, paragraphFormatDisplay };
export type { ParagraphFormatPatch };

/** The four horizontal alignments the schema accepts, in button order. */
export const PARAGRAPH_ALIGNMENTS = [
  { value: "left", label: "Left" },
  { value: "center", label: "Center" },
  { value: "right", label: "Right" },
  { value: "justify", label: "Justify" },
] as const;

/** The list styles the schema accepts, in select order. */
export const PARAGRAPH_LIST_TYPES = [
  { value: "none", label: "None" },
  { value: "bullet", label: "Bullet" },
  { value: "numbered", label: "Numbered" },
] as const;

/**
 * The drop-cap spans the panel offers, in select order (#265).
 *
 * The schema accepts `0 | 2 | 3 | 4`; `4` is listed even though the issue asked for Off/2/3 so a
 * document authored at four lines through another client shows its real value instead of silently
 * reading as "Off". `1` is not a value at all — a cap must span at least two baselines.
 */
export const PARAGRAPH_DROP_CAP_LINES = [
  { value: 0, label: "Off" },
  { value: 2, label: "2 lines" },
  { value: 3, label: "3 lines" },
  { value: 4, label: "4 lines" },
] as const satisfies readonly { value: DropCapLines; label: string }[];

/** The issue's bounds for the line-height multiplier; the schema is wider, this panel is not. */
export const LINE_HEIGHT_MIN = 1;
export const LINE_HEIGHT_MAX = 3;
export const LINE_HEIGHT_STEP = 0.05;

/** Clamps to the panel's `1.0–3.0` band and snaps to the `0.05` step the input advertises. */
export function normalizeLineHeight(value: number): number {
  const clamped = Math.min(LINE_HEIGHT_MAX, Math.max(LINE_HEIGHT_MIN, value));
  return Number((Math.round(clamped / LINE_HEIGHT_STEP) * LINE_HEIGHT_STEP).toFixed(2));
}

/** Spacing is non-negative in the schema; two decimals is finer than any real layout difference. */
export function normalizeSpacing(value: number): number {
  return Math.max(0, Math.round(value * 100) / 100);
}

/** Indent may be negative in the schema; keep two decimals for the input. */
export function normalizeIndent(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The reading a numeric input renders: the shared value, or an empty field that says `Mixed`.
 *
 * A mixed field must not carry a value — typing over a number that only belongs to *some* of the
 * targeted paragraphs is exactly the silent overwrite `mixed` exists to prevent. The empty string
 * is what the input shows until the user types a new value.
 */
export function numberFieldProps(value: Mixed<number>): {
  value: string;
  "data-mixed"?: "true";
  placeholder?: string;
} {
  if (isMixed(value)) return { value: "", "data-mixed": "true", placeholder: "Mixed" };
  return { value: String(value) };
}

/**
 * The one `SetParagraphDropCapLines` the drop-cap control issues, or `null` when it is a no-op.
 *
 * A drop cap belongs to a *single* paragraph, so this never fans out over the story the way
 * `paragraphFormatCommand` does: a caret session edits the caret's paragraph, and a frame
 * selection edits the paragraph the rest of this panel is already showing (`paragraphs[0]`).
 * An out-of-range index is a no-op rather than a command built from a stale caret.
 */
export function paragraphDropCapCommand(
  storyId: string,
  paragraphs: readonly Paragraph[],
  paragraphIndex: number | null,
  lines: DropCapLines,
): SetParagraphDropCapLines | null {
  const paragraph = paragraphs[paragraphIndex ?? 0];
  if (paragraph === undefined) return null;
  // `0` and an unset field are the same state: no cap.
  if ((paragraph.dropCapLines ?? 0) === lines) return null;
  return { type: "SetParagraphDropCapLines", storyId, paragraphId: paragraph.id, lines };
}

/** `true` when the paragraph index is a real paragraph of the story. */
function inRange(paragraphIndex: number | null, length: number): number | null {
  return paragraphIndex !== null && paragraphIndex >= 0 && paragraphIndex < length
    ? paragraphIndex
    : null;
}

/** The engine's line-height default, shown when a scope has no paragraph to resolve against. */
const DEFAULT_LINE_HEIGHT = 1.2;

/**
 * Paragraph section of the Inspector for one text frame.
 *
 * `document` is read for the story and the named-style cascade, so the inputs show the value the
 * layout engine actually used (`paragraphFormatDisplay` → `resolveParagraphStyle`) rather than the
 * raw inline field. `paragraphIndex` is set while a canvas edit session is on this frame: the
 * controls then edit the caret's paragraph, and a frame selection edits every paragraph of the
 * story.
 */
export function ParagraphFormatSection({
  frame,
  document,
  paragraphIndex = null,
}: {
  frame: TextFrameObject;
  document: Document;
  paragraphIndex?: number | null;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const story = document.stories[frame.storyId];
  if (story === undefined) return null;

  const paragraphs = story.paragraphs;
  const target = inRange(paragraphIndex, paragraphs.length);
  const scoped = target === null ? null : target;
  // Same scope a click writes: the caret's paragraph while editing, every paragraph otherwise.
  const display = paragraphFormatDisplay(document, paragraphs, target);

  // Drop cap is the one control outside `ParagraphFormatDisplay`: it is addressed by paragraph id,
  // so it keeps reading that single paragraph's cascade value directly.
  const dropCapParagraph = paragraphs[target ?? 0];
  const dropCapLines =
    dropCapParagraph === undefined
      ? 0
      : (resolveParagraphStyle(document, dropCapParagraph).dropCapLines ?? 0);

  const align = display?.align ?? "left";
  const alignMixed = display !== null && isMixed(align);
  const listType = display?.listType ?? "none";
  const listMixed = display !== null && isMixed(listType);
  const lineHeight = display?.lineHeight ?? DEFAULT_LINE_HEIGHT;
  const spaceBefore = display?.spaceBeforePt ?? 0;
  const spaceAfter = display?.spaceAfterPt ?? 0;
  const firstLineIndent = display?.firstLineIndentPt ?? 0;

  const scopeHint =
    target === null
      ? paragraphs.length > 1
        ? "Applies to every paragraph in this frame."
        : null
      : "Applies to the paragraph at the caret.";

  const apply = (patch: ParagraphFormatPatch) => {
    const command = paragraphFormatCommand(frame.storyId, paragraphs, patch, scoped);
    if (command !== null) executeCommand(command);
  };

  const numberChange = (
    value: string,
    normalize: (parsed: number) => number,
    key: keyof ParagraphFormatPatch,
  ) => {
    const parsed = Number(value);
    if (value.trim() === "" || !Number.isFinite(parsed)) return;
    apply({ [key]: normalize(parsed) });
  };

  return (
    <fieldset data-testid="inspector-paragraph" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Paragraph</legend>

      <div className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Align</span>
        <div data-testid="paragraph-align" className="grid grid-cols-4 gap-1">
          {PARAGRAPH_ALIGNMENTS.map((option) => {
            // No reading at all (empty story) presses nothing rather than claiming "left".
            const pressed =
              display === null ? false : alignMixed ? "mixed" : align === option.value;
            return (
              <button
                key={option.value}
                type="button"
                data-testid={`paragraph-align-${option.value}`}
                aria-label={`Align ${option.label}`}
                aria-pressed={pressed}
                data-mixed={alignMixed ? "true" : undefined}
                title={
                  alignMixed
                    ? "Align paragraphs (mixed)"
                    : `Align paragraphs ${option.label.toLowerCase()}`
                }
                onClick={() => apply({ align: option.value })}
                className={`rounded border px-1 py-0.5 text-neutral-200 ${
                  alignMixed
                    ? "border-dashed border-indigo-300 bg-indigo-500/15 text-neutral-100"
                    : pressed
                      ? "border-indigo-400 bg-indigo-500/25 text-neutral-100"
                      : "border-neutral-600 hover:bg-neutral-700"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Line height</span>
        <input
          data-testid="paragraph-line-height"
          aria-label="Line height"
          type="number"
          min={LINE_HEIGHT_MIN}
          max={LINE_HEIGHT_MAX}
          step={LINE_HEIGHT_STEP}
          {...numberFieldProps(lineHeight)}
          onChange={(event) => numberChange(event.target.value, normalizeLineHeight, "lineHeight")}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Space before</span>
        <input
          data-testid="paragraph-space-before"
          aria-label="Space before paragraph in points"
          type="number"
          min={0}
          step={1}
          {...numberFieldProps(spaceBefore)}
          onChange={(event) => numberChange(event.target.value, normalizeSpacing, "spaceBeforePt")}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Space after</span>
        <input
          data-testid="paragraph-space-after"
          aria-label="Space after paragraph in points"
          type="number"
          min={0}
          step={1}
          {...numberFieldProps(spaceAfter)}
          onChange={(event) => numberChange(event.target.value, normalizeSpacing, "spaceAfterPt")}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">First-line indent</span>
        <input
          data-testid="paragraph-first-line-indent"
          aria-label="First-line indent in points"
          type="number"
          step={1}
          {...numberFieldProps(firstLineIndent)}
          onChange={(event) =>
            numberChange(event.target.value, normalizeIndent, "firstLineIndentPt")
          }
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">List</span>
        <select
          data-testid="paragraph-list-type"
          aria-label="List style"
          data-mixed={listMixed ? "true" : undefined}
          value={listMixed ? "" : listType}
          onChange={(event) => {
            // The empty option is only ever the "Mixed" placeholder; it writes nothing.
            if (event.target.value === "") return;
            apply({ listType: event.target.value as Paragraph["listType"] });
          }}
          className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          {listMixed ? (
            <option value="" disabled>
              Mixed
            </option>
          ) : null}
          {PARAGRAPH_LIST_TYPES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Drop cap</span>
        <select
          data-testid="paragraph-drop-cap"
          aria-label="Drop cap lines"
          title="Spans the paragraph's opening glyph across this many line heights"
          value={String(dropCapLines)}
          onChange={(event) => {
            const command = paragraphDropCapCommand(
              frame.storyId,
              paragraphs,
              scoped,
              Number(event.target.value) as DropCapLines,
            );
            if (command !== null) executeCommand(command);
          }}
          className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          {PARAGRAPH_DROP_CAP_LINES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      {scopeHint !== null && <p className="text-[10px] text-neutral-400">{scopeHint}</p>}
    </fieldset>
  );
}
