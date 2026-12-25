/**
 * Star geometry controls (#51).
 *
 * A selected star exposes its point count and its inner/outer radius ratio. Both edits are a
 * `SetObjectStyle` command built by {@link starGeometryCommand}, so they land in undo history and
 * the canvas re-renders from the document. Values are clamped inside `starGeometry.ts` before the
 * command is built — the schema rejects an out-of-range star, and `validateDocument` requires both
 * fields whenever `shapeKind === "star"`.
 *
 * Number inputs, not sliders: the ratio's legal range is the open `(0, 1)` and the exact value
 * matters for parity with the PDF renderer, so the user types or steps a precise number.
 */
import type { ShapeObject } from "@opub/core";

import { useDocumentStore } from "../state/documentStore.js";
import {
  MAX_STAR_INNER_RADIUS_RATIO,
  MAX_STAR_POINTS,
  MIN_STAR_INNER_RADIUS_RATIO,
  MIN_STAR_POINTS,
  starGeometryCommand,
  starGeometryOf,
} from "../selection/starGeometry.js";

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Points + inner-radius ratio for one selected star shape. */
export function StarInspector({ object, pageId }: { object: ShapeObject; pageId: string }) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const geometry = starGeometryOf(object);

  const apply = (patch: { points?: number; innerRadiusRatio?: number }) => {
    const command = starGeometryCommand(pageId, object, patch);
    if (command !== null) executeCommand(command);
  };

  return (
    <fieldset data-testid="inspector-star" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Star</legend>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Points</span>
        <input
          data-testid="star-points"
          aria-label="Star points"
          type="number"
          min={MIN_STAR_POINTS}
          max={MAX_STAR_POINTS}
          step={1}
          value={geometry.points}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) apply({ points: parsed });
          }}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Inner radius</span>
        <input
          data-testid="star-inner-ratio"
          aria-label="Star inner radius ratio"
          type="number"
          min={MIN_STAR_INNER_RADIUS_RATIO}
          max={MAX_STAR_INNER_RADIUS_RATIO}
          step={0.01}
          value={geometry.innerRadiusRatio}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) apply({ innerRadiusRatio: parsed });
          }}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <p className="text-[10px] text-neutral-400">
        Inner radius is a fraction of the outer radius, between 0 and 1.
      </p>
    </fieldset>
  );
}
