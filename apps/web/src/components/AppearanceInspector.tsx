/**
 * Fill, stroke, opacity, corner-radius and image-mask controls for the selected shape, text frame
 * or image frame (#187, #211).
 *
 * Fill lives in `FillInspector` (#266) because it also owns the gradient editor; this panel owns
 * everything else in `docs/SPEC.md` §3.2's appearance set: stroke colour / width / dash, opacity,
 * corner radius and the image mask shape.
 *
 * Three rules keep it consistent with the rest of the Inspector:
 *
 *   - Every edit is ONE `SetObjectStyle` command built by an exported, pure function below, so each
 *     change is exactly one undo step and undo is the identity (the command carries only the fields
 *     it changes). A patch that would not change anything returns `null` and dispatches nothing.
 *   - Values are normalised through the same helpers the quick-format bar uses
 *     (`selection/quickFormat.ts`) — never a second copy of the clamping rules. Points stay points:
 *     the inputs are labelled `pt`, and no display-unit conversion happens here.
 *   - A control that cannot apply to the selected object type is not rendered at all: corner radius
 *     only exists on rect-like shapes and image frames (`supportsCornerRadius`), the mask shape only
 *     on image frames, dash only on `ShapeObject` (the schema has `strokeDash` nowhere else). A
 *     locked object keeps its controls but disables them — the command engine refuses edits to it,
 *     so offering an enabled control would only surface an `object-locked` error.
 *
 * The mask geometry itself lives in `@opub/core`'s `mask.ts`; this panel only picks the enum value.
 */
import type {
  ImageFrameObject,
  ImageMaskShape,
  SetObjectStyle,
  ShapeObject,
  TextFrameObject,
} from "@opub/core";

import {
  normalizeStrokeWidth,
  opacityPatch,
  opacityPercent,
  strokeColourPatch,
  supportsCornerRadius,
} from "../selection/quickFormat.js";
import { useDocumentStore } from "../state/documentStore.js";

/** Anything this panel can style. Table and group objects have no appearance controls. */
export type StyledObject = ShapeObject | TextFrameObject | ImageFrameObject;

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------------------------
// Stroke dash
// ---------------------------------------------------------------------------------------------

/**
 * One dash preset: the select's value/label and the `strokeDash` array it writes. Patterns are in
 * points, like every other length in the document; `solid` clears the field (rather than writing an
 * empty array) so a solid stroke serialises exactly as a pre-#187 document did.
 */
export interface StrokeDashPreset {
  readonly value: "solid" | "dashed" | "dotted";
  readonly label: string;
  readonly pattern: number[] | undefined;
}

export const STROKE_DASH_PRESETS: readonly StrokeDashPreset[] = [
  { value: "solid", label: "Solid", pattern: undefined },
  { value: "dashed", label: "Dashed", pattern: [4, 2] },
  { value: "dotted", label: "Dotted", pattern: [1, 2] },
];

export type StrokeDashMode = "solid" | "dashed" | "dotted" | "custom";

/** The `strokeDash` array a preset writes (`undefined` clears it). */
export function strokeDashPattern(mode: StrokeDashMode): number[] | undefined {
  return STROKE_DASH_PRESETS.find((preset) => preset.value === mode)?.pattern;
}

/**
 * Which preset the shape's `strokeDash` is: an absent or empty array is `solid`, a preset's exact
 * pattern reads as that preset, anything else (a page-border template's own dash) is `custom`.
 */
export function strokeDashModeOf(shape: ShapeObject): StrokeDashMode {
  const dash = shape.strokeDash;
  if (dash === undefined || dash.length === 0) return "solid";
  for (const preset of STROKE_DASH_PRESETS) {
    const pattern = preset.pattern;
    if (pattern === undefined || pattern.length !== dash.length) continue;
    if (pattern.every((value, index) => value === dash[index])) return preset.value;
  }
  return "custom";
}

// ---------------------------------------------------------------------------------------------
// Command builders: one SetObjectStyle each, `null` when nothing would change
// ---------------------------------------------------------------------------------------------

/**
 * Stroke colour. A colour on a zero-width stroke would be invisible, so — exactly like the
 * quick-format bar — the same command gives it the default 1 pt width: one undo step for what the
 * user sees change.
 */
export function strokeColourCommand(
  pageId: string,
  object: StyledObject,
  colour: string,
): SetObjectStyle | null {
  const patch = strokeColourPatch(object, colour);
  if (object.strokeColor === colour && patch.strokeWidthPt === undefined) return null;
  return { type: "SetObjectStyle", pageId, objectId: object.id, style: { ...patch } };
}

/** Clears the stroke (`strokeColor: null` = no border), keeping the width for re-enabling it. */
export function strokeClearCommand(pageId: string, object: StyledObject): SetObjectStyle | null {
  if (object.strokeColor === null || object.strokeColor === undefined) return null;
  return { type: "SetObjectStyle", pageId, objectId: object.id, style: { strokeColor: null } };
}

/** Stroke width in points: clamped at zero and rounded to the schema's two decimals. */
export function strokeWidthCommand(
  pageId: string,
  object: StyledObject,
  value: number,
): SetObjectStyle | null {
  const width = normalizeStrokeWidth(value);
  if (width === object.strokeWidthPt) return null;
  return { type: "SetObjectStyle", pageId, objectId: object.id, style: { strokeWidthPt: width } };
}

/** Dash pattern for a shape; `null` when the chosen preset is already the stored one. */
export function strokeDashCommand(
  pageId: string,
  shape: ShapeObject,
  mode: StrokeDashMode,
): SetObjectStyle | null {
  if (mode === "custom" || mode === strokeDashModeOf(shape)) return null;
  const pattern = strokeDashPattern(mode);
  return {
    type: "SetObjectStyle",
    pageId,
    objectId: shape.id,
    style: pattern === undefined ? { strokeDash: undefined } : { strokeDash: [...pattern] },
  };
}

/** Opacity from a 0–100 percentage, clamped onto the schema's `0..1`. */
export function opacityCommand(
  pageId: string,
  object: StyledObject,
  percent: number,
): SetObjectStyle | null {
  const patch = opacityPatch(percent);
  if (patch.opacity === object.opacity) return null;
  return { type: "SetObjectStyle", pageId, objectId: object.id, style: { ...patch } };
}

/** Corner radius in points, for the object types that have one (rect shapes and image frames). */
export function cornerRadiusCommand(
  pageId: string,
  object: ShapeObject | ImageFrameObject,
  value: number,
): SetObjectStyle | null {
  const radius = normalizeStrokeWidth(value);
  if (radius === (object.cornerRadiusPt ?? 0)) return null;
  return { type: "SetObjectStyle", pageId, objectId: object.id, style: { cornerRadiusPt: radius } };
}

// ---------------------------------------------------------------------------------------------
// Image mask shape
// ---------------------------------------------------------------------------------------------

/** The mask shapes `ImageMaskShapeSchema` accepts, with the labels the select shows. */
export interface MaskShapeChoice {
  readonly value: ImageMaskShape;
  readonly label: string;
}

export const MASK_SHAPE_CHOICES: readonly MaskShapeChoice[] = [
  { value: "none", label: "None" },
  { value: "circle", label: "Circle" },
  { value: "rounded", label: "Rounded" },
];

/**
 * Image mask shape. Geometry is not derived here: core's `mask.ts` owns it, this only picks the
 * enum value the canvas and the PDF exporter already read. The schema defaults to `none`, so an
 * absent field compares as `none` and re-picking it dispatches nothing.
 */
export function maskShapeCommand(
  pageId: string,
  object: ImageFrameObject,
  maskShape: ImageMaskShape,
): SetObjectStyle | null {
  if (maskShape === (object.maskShape ?? "none")) return null;
  return { type: "SetObjectStyle", pageId, objectId: object.id, style: { maskShape } };
}

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

const LABEL_ROW = "flex items-center justify-between gap-2";
const LABEL = "text-neutral-400";
const NUMBER_INPUT =
  "w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums disabled:opacity-50";
const COLOUR_INPUT =
  "h-6 w-16 rounded border border-neutral-600 bg-neutral-900 disabled:opacity-50";
const SELECT_INPUT =
  "rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50";

const LOCKED_TITLE = "This object is locked — unlock it to change its appearance";

/**
 * Stroke, opacity and corner radius for one selected object. Rendered by `Inspector` only for a
 * single shape / text frame / image frame; `locked` mirrors the object's `locked` flag.
 */
export function AppearanceInspector({
  object,
  pageId,
  locked,
}: {
  object: StyledObject;
  pageId: string;
  locked: boolean;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const title = locked ? LOCKED_TITLE : undefined;

  const run = (command: SetObjectStyle | null) => {
    if (command !== null) executeCommand(command);
  };

  const dashMode = object.type === "shape" ? strokeDashModeOf(object) : "solid";
  const strokeCleared = object.strokeColor === null || object.strokeColor === undefined;
  const percent = opacityPercent(object);
  // A circle mask derives its own radius from the frame's shorter side (core's `mask.ts`), so the
  // corner-radius input would be a dead control: disable rather than remove it so the field does
  // not jump in and out of the panel as the mask changes.
  const circleMask = object.type === "image" && object.maskShape === "circle";

  return (
    <fieldset data-testid="inspector-appearance" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Appearance</legend>

      <fieldset data-testid="inspector-stroke" className="flex flex-col gap-1">
        <legend className="text-neutral-400">Stroke</legend>

        <div className={LABEL_ROW}>
          <span className={LABEL}>Colour</span>
          <div className="flex items-center gap-1">
            <input
              data-testid="stroke-colour"
              aria-label="Stroke colour"
              type="color"
              disabled={locked}
              title={title}
              value={object.strokeColor?.slice(0, 7) ?? "#000000"}
              onChange={(event) => run(strokeColourCommand(pageId, object, event.target.value))}
              className={COLOUR_INPUT}
            />
            <button
              type="button"
              data-testid="stroke-none"
              aria-label="No stroke"
              aria-pressed={strokeCleared}
              disabled={locked}
              title={title ?? "Remove the stroke"}
              onClick={() => run(strokeClearCommand(pageId, object))}
              className={`rounded border px-1 py-0.5 ${
                strokeCleared
                  ? "border-indigo-400 bg-indigo-500/25 text-neutral-100"
                  : "border-neutral-600 text-neutral-200 hover:bg-neutral-700"
              } disabled:opacity-50`}
            >
              None
            </button>
          </div>
        </div>

        <label className={LABEL_ROW}>
          <span className={LABEL}>Width (pt)</span>
          <input
            data-testid="stroke-width"
            aria-label="Stroke width in points"
            type="number"
            min={0}
            step={0.5}
            disabled={locked}
            title={title}
            value={object.strokeWidthPt}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed !== null) run(strokeWidthCommand(pageId, object, parsed));
            }}
            className={NUMBER_INPUT}
          />
        </label>

        {/* The schema only has `strokeDash` on shapes; a frame's border is always solid. */}
        {object.type === "shape" && (
          <label className={LABEL_ROW}>
            <span className={LABEL}>Dash</span>
            <select
              data-testid="stroke-dash"
              aria-label="Stroke dash pattern"
              disabled={locked}
              title={title}
              value={dashMode}
              onChange={(event) =>
                run(strokeDashCommand(pageId, object, event.target.value as StrokeDashMode))
              }
              className={SELECT_INPUT}
            >
              {STROKE_DASH_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
              {dashMode === "custom" && <option value="custom">Custom</option>}
            </select>
          </label>
        )}
      </fieldset>

      <label className={LABEL_ROW}>
        <span className={LABEL}>Opacity</span>
        <input
          data-testid="object-opacity"
          aria-label="Opacity percentage"
          type="range"
          min={0}
          max={100}
          step={1}
          disabled={locked}
          title={title}
          value={percent}
          onChange={(event) => run(opacityCommand(pageId, object, Number(event.target.value)))}
          className="w-16"
        />
        <span data-testid="object-opacity-value" className="w-8 text-right tabular-nums">
          {percent}%
        </span>
      </label>

      {/* `maskShape` exists only on image frames in the schema. */}
      {object.type === "image" && (
        <label className={LABEL_ROW}>
          <span className={LABEL}>Mask</span>
          <select
            data-testid="mask-shape"
            aria-label="Image mask shape"
            disabled={locked}
            title={title}
            value={object.maskShape ?? "none"}
            onChange={(event) =>
              run(maskShapeCommand(pageId, object, event.target.value as ImageMaskShape))
            }
            className={SELECT_INPUT}
          >
            {MASK_SHAPE_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
      )}

      {(object.type === "image" || (object.type === "shape" && supportsCornerRadius(object))) && (
        <label className={LABEL_ROW}>
          <span className={LABEL}>Radius (pt)</span>
          <input
            data-testid="corner-radius"
            aria-label="Corner radius in points"
            type="number"
            min={0}
            step={1}
            disabled={locked || circleMask}
            title={circleMask ? "A circle mask sets the corner radius itself" : title}
            value={object.cornerRadiusPt ?? 0}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed !== null) run(cornerRadiusCommand(pageId, object, parsed));
            }}
            className={NUMBER_INPUT}
          />
        </label>
      )}
    </fieldset>
  );
}
