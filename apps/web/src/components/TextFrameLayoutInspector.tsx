/**
 * Layout controls for the selected text frame (#189): columns and gutter, per-side padding and
 * vertical alignment.
 *
 * The schema (`TextFrameObject`), `@opub/layout` and `@opub/pdf` already honour these fields; this
 * panel is the missing surface. Three rules match the rest of the Inspector:
 *
 *   - Every edit is ONE exported, pure command builder below returning `SetObjectStyle`, addressed
 *     to the frame's real page and carrying only the field it changes — so each change is exactly
 *     one undo step and undo is the identity. A value that would not change anything returns `null`
 *     and dispatches nothing.
 *   - Everything here is points, labelled `pt`: no display-unit conversion, no layout maths. Line
 *     breaks stay in `@opub/layout`; the canvas re-lays out from the document after the command.
 *   - A control that cannot apply is not rendered (this panel only ever mounts for a text frame,
 *     `supportsTextLayout`), and a locked object keeps its controls but disables them — the
 *     command engine would reject the edit, so an enabled control could only raise `object-locked`.
 *
 * Padding is per side because that is what the schema stores (`paddingPt: { top, right, bottom,
 * left }`); there is no uniform padding field to invent. Gutter is disabled while there is a single
 * column, mirroring the image panel's Scale field: the value stays visible and editable as soon as a
 * second column exists.
 */
import type { PageObject, SetObjectStyle, TextFrameObject } from "@opub/core";

import { normalizeStrokeWidth } from "../selection/quickFormat.js";
import { useDocumentStore } from "../state/documentStore.js";

/** The column counts the panel offers; the schema itself permits 1..50. */
export const TEXT_COLUMN_COUNTS = [1, 2, 3, 4, 5, 6] as const;

export type VerticalAlign = TextFrameObject["verticalAlign"];
export type PaddingSide = keyof TextFrameObject["paddingPt"];

export const PADDING_SIDES: readonly PaddingSide[] = ["top", "right", "bottom", "left"];

export const VERTICAL_ALIGN_CHOICES: readonly { value: VerticalAlign; label: string }[] = [
  { value: "top", label: "Top" },
  { value: "middle", label: "Middle" },
  { value: "bottom", label: "Bottom" },
];

/** This panel's controls exist only for text frames; every other object type renders nothing. */
export function supportsTextLayout(object: PageObject): object is TextFrameObject {
  return object.type === "text";
}

// ---------------------------------------------------------------------------------------------
// Command builders: one SetObjectStyle each, `null` when nothing would change
// ---------------------------------------------------------------------------------------------

/** Column count, clamped to the panel's 1–6 and rounded to the schema's integer. */
export function columnsCommand(
  pageId: string,
  frame: TextFrameObject,
  columns: number,
): SetObjectStyle | null {
  if (!Number.isFinite(columns)) return null;
  const count = Math.max(1, Math.min(6, Math.round(columns)));
  if (count === frame.columns) return null;
  return { type: "SetObjectStyle", pageId, objectId: frame.id, style: { columns: count } };
}

/** Column gutter in points: non-negative and two decimals, through the shared normaliser. */
export function columnGutterCommand(
  pageId: string,
  frame: TextFrameObject,
  value: number,
): SetObjectStyle | null {
  const gutter = normalizeStrokeWidth(value);
  if (gutter === frame.columnGutterPt) return null;
  return { type: "SetObjectStyle", pageId, objectId: frame.id, style: { columnGutterPt: gutter } };
}

/**
 * One padding side in points. `paddingPt` is a whole object in the schema, so the command writes
 * the complete four-side value with only the edited side changed — the other sides are copied
 * through untouched, and undo still carries one field.
 */
export function paddingCommand(
  pageId: string,
  frame: TextFrameObject,
  side: PaddingSide,
  value: number,
): SetObjectStyle | null {
  const padding = normalizeStrokeWidth(value);
  if (padding === frame.paddingPt[side]) return null;
  return {
    type: "SetObjectStyle",
    pageId,
    objectId: frame.id,
    style: { paddingPt: { ...frame.paddingPt, [side]: padding } },
  };
}

/** Vertical alignment of the frame's text (`top` / `middle` / `bottom`). */
export function verticalAlignCommand(
  pageId: string,
  frame: TextFrameObject,
  verticalAlign: VerticalAlign,
): SetObjectStyle | null {
  if (verticalAlign === frame.verticalAlign) return null;
  return { type: "SetObjectStyle", pageId, objectId: frame.id, style: { verticalAlign } };
}

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

const LABEL_ROW = "flex items-center justify-between gap-2";
const LABEL = "text-neutral-400";
const NUMBER_INPUT =
  "w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums disabled:opacity-50";
const SELECT_INPUT =
  "rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50";

const LOCKED_TITLE = "This object is locked — unlock it to change its layout";

const SIDE_LABELS: Readonly<Record<PaddingSide, string>> = {
  top: "Top",
  right: "Right",
  bottom: "Bottom",
  left: "Left",
};

/**
 * Columns, gutter, padding and vertical alignment for one selected text frame. Rendered by
 * `Inspector` only when the single selection is a text frame; `locked` mirrors the object's lock.
 */
export function TextFrameLayoutInspector({
  frame,
  pageId,
  locked,
}: {
  frame: TextFrameObject;
  pageId: string;
  locked: boolean;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const title = locked ? LOCKED_TITLE : undefined;

  const run = (command: SetObjectStyle | null) => {
    if (command !== null) executeCommand(command);
  };

  return (
    <fieldset data-testid="inspector-text-layout" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Text layout</legend>

      <label className={LABEL_ROW}>
        <span className={LABEL}>Columns</span>
        <select
          data-testid="text-columns"
          aria-label="Text columns"
          disabled={locked}
          title={title}
          value={frame.columns}
          onChange={(event) => run(columnsCommand(pageId, frame, Number(event.target.value)))}
          className={SELECT_INPUT}
        >
          {TEXT_COLUMN_COUNTS.map((count) => (
            <option key={count} value={count}>
              {count}
            </option>
          ))}
        </select>
      </label>

      <label className={LABEL_ROW}>
        <span className={frame.columns > 1 ? LABEL : "text-neutral-400"}>Gutter (pt)</span>
        <input
          data-testid="text-column-gutter"
          aria-label="Column gutter in points"
          type="number"
          min={0}
          step={1}
          disabled={locked || frame.columns <= 1}
          title={
            frame.columns <= 1 ? "Gutter applies once the frame has more than one column" : title
          }
          value={frame.columnGutterPt}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) run(columnGutterCommand(pageId, frame, parsed));
          }}
          className={NUMBER_INPUT}
        />
      </label>

      <fieldset data-testid="text-padding" className="flex flex-col gap-1">
        <legend className="text-neutral-400">Padding (pt)</legend>
        {PADDING_SIDES.map((side) => (
          <label key={side} className={LABEL_ROW}>
            <span className={LABEL}>{SIDE_LABELS[side]}</span>
            <input
              data-testid={`text-padding-${side}`}
              aria-label={`Padding ${side} in points`}
              type="number"
              min={0}
              step={1}
              disabled={locked}
              title={title}
              value={frame.paddingPt[side]}
              onChange={(event) => {
                const parsed = parseNumber(event.target.value);
                if (parsed !== null) run(paddingCommand(pageId, frame, side, parsed));
              }}
              className={NUMBER_INPUT}
            />
          </label>
        ))}
      </fieldset>

      <label className={LABEL_ROW}>
        <span className={LABEL}>Vertical align</span>
        <select
          data-testid="text-vertical-align"
          aria-label="Vertical alignment"
          disabled={locked}
          title={title}
          value={frame.verticalAlign}
          onChange={(event) =>
            run(verticalAlignCommand(pageId, frame, event.target.value as VerticalAlign))
          }
          className={SELECT_INPUT}
        >
          {VERTICAL_ALIGN_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
