/**
 * Text-wrap controls for the selected shape or image frame (#188).
 *
 * `wrap: { mode, marginPt }` has been on every object since the schema landed, and
 * `@opub/layout` already implements both modes plus the snapping class rule; what was missing was
 * any way for a user to set it. This panel is that control, and nothing more:
 *
 *   - It edits the two schema fields and no others. `marginPt` is canonical points, exactly as the
 *     layout engine reads it — no unit conversion happens here (the input is labelled `pt`).
 *   - It never predicts a line position. Whether text flows beside or below the object is
 *     `@opub/layout`'s decision alone; the canvas affordance (`selection/wrapOutline.ts` → the
 *     dashed rectangle in `SelectionOverlay`) only shows the exclusion rect from the same numbers.
 *   - Every edit is ONE `SetObjectStyle` command built by an exported, pure function below, so each
 *     change is exactly one undo step and undo is the identity. `SetObjectStyle` already whitelists
 *     `wrap` for every object type (`STYLEABLE_FIELDS_BY_TYPE` in `@opub/core`), so this is a
 *     control over an existing command, not a new mutation path.
 *   - The schema accepts `wrap` as a whole object, never a partial patch, so each builder writes
 *     both fields with the other one carried over unchanged.
 *   - Only shapes and images are offered. A text frame that wrapped would be an obstacle for other
 *     text, which is not what this issue asked for, and alpha-mask wrap is an explicit v1 non-goal.
 */
import type { ImageFrameObject, SetObjectStyle, ShapeObject, Wrap } from "@opub/core";

import { normalizeStrokeWidth } from "../selection/quickFormat.js";
import { useDocumentStore } from "../state/documentStore.js";

/** Anything this panel can wrap: a shape or an image frame, never text, table or group. */
export type WrappableObject = ShapeObject | ImageFrameObject;

/** The three modes `WrapSchema` accepts, with the labels the select shows. */
export interface WrapModeChoice {
  readonly value: Wrap["mode"];
  readonly label: string;
}

export const WRAP_MODE_CHOICES: readonly WrapModeChoice[] = [
  { value: "none", label: "None" },
  { value: "bounding-box", label: "Bounding box" },
  { value: "top-and-bottom", label: "Top and bottom" },
];

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------------------------
// Command builders: one SetObjectStyle each, `null` when nothing would change
// ---------------------------------------------------------------------------------------------

/**
 * The wrap mode. The margin rides along unchanged because the schema replaces the whole `wrap`
 * object — writing a mode without it would reset a margin the user had set.
 */
export function wrapModeCommand(
  pageId: string,
  object: WrappableObject,
  mode: Wrap["mode"],
): SetObjectStyle | null {
  if (mode === object.wrap.mode) return null;
  return {
    type: "SetObjectStyle",
    pageId,
    objectId: object.id,
    style: { wrap: { mode, marginPt: object.wrap.marginPt } },
  };
}

/**
 * The wrap margin in points, for whichever mode is currently set.
 *
 * Normalised through the quick-format bar's point normaliser (non-negative, two decimals — the
 * schema's `NonNegativePt`), the same one the stroke-width field uses, rather than a second copy of
 * the clamping rule.
 */
export function wrapMarginCommand(
  pageId: string,
  object: WrappableObject,
  marginPt: number,
): SetObjectStyle | null {
  const margin = normalizeStrokeWidth(marginPt);
  if (margin === object.wrap.marginPt) return null;
  return {
    type: "SetObjectStyle",
    pageId,
    objectId: object.id,
    style: { wrap: { mode: object.wrap.mode, marginPt: margin } },
  };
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

const LOCKED_TITLE = "This object is locked — unlock it to change how text wraps around it";

/**
 * Wrap mode and margin for one selected shape or image frame. Rendered by `Inspector` for exactly
 * those two types; `locked` mirrors the object's `locked` flag.
 */
export function WrapSection({
  object,
  pageId,
  locked,
}: {
  object: WrappableObject;
  pageId: string;
  locked: boolean;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const title = locked ? LOCKED_TITLE : undefined;
  const mode = object.wrap.mode;
  // A margin on `none` reserves nothing, so the field is disabled rather than removed: the panel
  // does not reflow as the mode changes, and the stored margin survives a round trip through
  // `none`.
  const marginDisabled = locked || mode === "none";

  const run = (command: SetObjectStyle | null) => {
    if (command !== null) executeCommand(command);
  };

  return (
    <fieldset data-testid="inspector-wrap" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Text wrap</legend>

      <label className={LABEL_ROW}>
        <span className={LABEL}>Mode</span>
        <select
          data-testid="wrap-mode"
          aria-label="Text wrap mode"
          disabled={locked}
          title={title}
          value={mode}
          onChange={(event) =>
            run(wrapModeCommand(pageId, object, event.target.value as Wrap["mode"]))
          }
          className={SELECT_INPUT}
        >
          {WRAP_MODE_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>

      <label className={LABEL_ROW}>
        <span className={LABEL}>Margin (pt)</span>
        <input
          data-testid="wrap-margin"
          aria-label="Text wrap margin in points"
          type="number"
          min={0}
          step={1}
          disabled={marginDisabled}
          title={
            mode === "none"
              ? "Choose a wrap mode to set a margin"
              : (title ?? "Space reserved around the object")
          }
          value={object.wrap.marginPt}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) run(wrapMarginCommand(pageId, object, parsed));
          }}
          className={NUMBER_INPUT}
        />
      </label>
    </fieldset>
  );
}
