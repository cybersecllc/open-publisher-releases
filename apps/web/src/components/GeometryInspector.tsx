import { useId, useRef, useState } from "react";

import type { DisplayUnit, PageObject } from "@opub/core";

import {
  formatGeometryInput,
  formatRotationInput,
  geometryInputStep,
  isLengthField,
  parseGeometryInput,
  type GeometryField,
} from "../lib/geometryInput.js";
import { useDocumentStore } from "../state/documentStore.js";

/**
 * Editable geometry for the one selected object (issue #186).
 *
 * X, Y, Width, Height and Rotation are shown in the document's `displayUnit` and committed as a
 * single `SetObjectGeometry` command through the store's command engine — never local state. One
 * committed edit is therefore one undo step, and the canvas repaints from the document.
 *
 * The field being typed in holds a draft string so clearing it does not fight the user; the moment
 * it commits (Enter or blur) or is abandoned (Escape) the document's value is shown again. An edit
 * the invariants would refuse (a width under 1 pt, a non-number) dispatches nothing at all, so a
 * refused keystroke never enters the undo history.
 *
 * Editing is refused for a locked object and for a child of a group: a lock applies to the whole
 * subtree in `@opub/core`'s `assertUnlocked`, and a group child's geometry lives in the group's
 * local space, so it is edited by resizing or rotating the group itself.
 */

const GEOMETRY_FIELDS = [
  { field: "x", label: "X", testId: "inspector-selection-x" },
  { field: "y", label: "Y", testId: "inspector-selection-y" },
  { field: "width", label: "Width", testId: "inspector-selection-width" },
  { field: "height", label: "Height", testId: "inspector-selection-height" },
  { field: "rotationDeg", label: "Rotation", testId: "inspector-selection-rotation" },
] as const satisfies readonly { field: GeometryField; label: string; testId: string }[];

/** A line or arrow holds one axis at exactly 0 pt; only that axis may be typed as 0. */
function allowsZeroDimension(object: PageObject, field: GeometryField): boolean {
  if (field !== "width" && field !== "height") return false;
  if (object.type !== "shape" || (object.shapeKind !== "line" && object.shapeKind !== "arrow")) {
    return false;
  }
  return object[field] === 0;
}

function GeometryFieldInput({
  object,
  pageId,
  unit,
  field,
  label,
  testId,
  disabled,
}: {
  object: PageObject;
  pageId: string;
  unit: DisplayUnit;
  field: GeometryField;
  label: string;
  testId: string;
  disabled: boolean;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const [draft, setDraft] = useState<string | null>(null);
  const skipCommit = useRef(false);
  const inputId = useId();

  const stored = object[field];
  const formatted = isLengthField(field)
    ? formatGeometryInput(stored, unit)
    : formatRotationInput(stored);
  const value = draft ?? formatted;
  const allowZero = allowsZeroDimension(object, field);

  /**
   * Commits one edit: a valid, changed value becomes one `SetObjectGeometry` patch. Anything else
   * (invalid, unchanged) dispatches nothing and the field falls back to the document's value.
   */
  const commit = (text: string) => {
    setDraft(null);
    const next = parseGeometryInput(text, field, unit, { allowZeroDimension: allowZero });
    if (next === null || next === stored) return;
    executeCommand({
      type: "SetObjectGeometry",
      pageId,
      objects: [{ id: object.id, [field]: next }],
    });
  };

  return (
    <label htmlFor={inputId} className="flex items-center justify-between gap-2">
      <span className="text-neutral-400">{label}</span>
      <span className="flex items-center gap-1">
        <input
          id={inputId}
          data-testid={testId}
          aria-label={`${label} in ${field === "rotationDeg" ? "degrees" : unit}`}
          type="number"
          inputMode="decimal"
          step={isLengthField(field) ? geometryInputStep(unit) : 1}
          value={value}
          disabled={disabled}
          title={
            disabled
              ? "Locked or grouped objects cannot be changed here"
              : `${label} in ${unit === "pt" ? "points" : unit}`
          }
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              // Abandon the draft: blur would otherwise commit the half-typed value.
              skipCommit.current = true;
              setDraft(null);
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => {
            if (skipCommit.current) {
              skipCommit.current = false;
              return;
            }
            commit(event.currentTarget.value);
          }}
          className="w-20 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums disabled:opacity-50"
        />
        <span className="w-5 text-neutral-400">{field === "rotationDeg" ? "°" : unit}</span>
      </span>
    </label>
  );
}

/**
 * The Selection section's geometry block: five numeric inputs in the document's display unit,
 * each committing one undoable `SetObjectGeometry`, disabled for locked or grouped objects.
 */
export function GeometryInspector({
  object,
  pageId,
  unit,
  locked,
  inGroup,
}: {
  object: PageObject;
  pageId: string;
  unit: DisplayUnit;
  locked: boolean;
  inGroup: boolean;
}) {
  const disabled = locked || inGroup;

  return (
    <fieldset
      data-testid="inspector-geometry"
      data-unit={unit}
      data-disabled={disabled ? "true" : "false"}
      className="flex flex-col gap-1"
    >
      <legend className="text-neutral-400">Geometry</legend>
      {GEOMETRY_FIELDS.map((meta) => (
        <GeometryFieldInput
          key={`${object.id}:${meta.field}`}
          object={object}
          pageId={pageId}
          unit={unit}
          field={meta.field}
          label={meta.label}
          testId={meta.testId}
          disabled={disabled}
        />
      ))}
      {locked && (
        <p data-testid="inspector-geometry-locked" className="text-[10px] text-neutral-400">
          Locked — unlock the object to change its geometry.
        </p>
      )}
      {inGroup && !locked && (
        <p data-testid="inspector-geometry-grouped" className="text-[10px] text-neutral-400">
          Grouped — resize or rotate the group instead.
        </p>
      )}
    </fieldset>
  );
}
