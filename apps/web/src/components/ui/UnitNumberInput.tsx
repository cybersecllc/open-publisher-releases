/**
 * A numeric length field in the document's display unit (issue #270).
 *
 * Points are canonical: the document stores points, the field shows whatever `displayUnit` the
 * document is set to (in / mm / cm / pt), and the conversion happens here — at the UI boundary —
 * through `@opub/core`'s `toPt`/`fromPt` (1 in = 72 pt). Committing writes points back, so the
 * model never holds inches or millimetres and the layout engine never sees a converted value.
 *
 * The field is uncontrolled on purpose: the draft text belongs to the browser while the user is
 * typing, and the component re-keys the input on `value`/`unit` so a committed or externally
 * changed value replaces the draft. That is also what keeps this testable without a DOM — the
 * commit decision is the exported `resolveUnitInput`, and the input's own handlers call it.
 *
 * Commit-on-blur (and Enter, which prevents the dialog's submit): a draft that parses to a finite
 * number commits in points; a blank, malformed, NaN or infinite draft **reverts** the field to the
 * document's value rather than writing `NaN` into the model. A draft that parses to the value
 * already stored is reported as `unchanged`, so an idle focus/blur does not push an undo step.
 */
import { fromPt, toPt, type DisplayUnit } from "@opub/core";
import type { KeyboardEvent, ReactNode } from "react";

/**
 * Decimals kept per unit. Points are the finest unit a document is authored in, so one decimal is
 * enough there; inches and metric units need two to stay useful at document scale. Same rule as the
 * live transform HUD (`selection/hudMath.ts`), so the two readouts agree.
 */
export function unitDecimals(unit: DisplayUnit): number {
  return unit === "pt" ? 1 : 2;
}

/**
 * A point value as text in `unit`, with trailing zeros trimmed (`1.50` → `1.5`, `2.00` → `2`).
 * Display only: the trimmed number is never persisted.
 */
export function formatUnitValue(points: number, unit: DisplayUnit): string {
  if (!Number.isFinite(points)) throw new Error(`points must be finite (got ${points})`);
  return String(Number(fromPt(points, unit).toFixed(unitDecimals(unit))));
}

/**
 * Parses a draft into **points**, or `null` when it is not a usable number.
 *
 * `Number("")` is `0`, which would silently collapse a cleared field to the page's origin, and
 * `Number("abc")` is `NaN` — both are rejected here, as are `Infinity` (from `"1e999"`) and a
 * literal `"NaN"`. A comma decimal separator is not accepted; the shell's fields all parse with
 * `Number`, and accepting one here would make two kinds of input mean different things.
 */
export function parseUnitInput(draft: string, unit: DisplayUnit): number | null {
  const text = draft.trim();
  if (text === "") return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return toPt(value, unit);
}

/** What a blur/Enter on the field should do. */
export type UnitCommit =
  | { readonly kind: "commit"; readonly points: number }
  | { readonly kind: "unchanged" }
  | { readonly kind: "revert" };

/**
 * The commit decision for a draft, given the value the document currently holds. Pure, so the
 * "commit on blur, never write NaN" contract is asserted without a browser.
 *
 * "Unchanged" is decided on the **display grid**, not on exact float equality. Metric conversions
 * are not exact in binary floating point — `2.54 cm` parses to `72.00000000000001` pt, not `72` —
 * and the field cannot express anything finer than the two decimals it shows. Comparing the
 * formatted values means the field's own text is a no-op: an idle focus/blur, or typing back the
 * number already on screen, cannot push a 1e-14 edit and an undo step into the document.
 */
export function resolveUnitInput(draft: string, unit: DisplayUnit, current: number): UnitCommit {
  const points = parseUnitInput(draft, unit);
  if (points === null) return { kind: "revert" };
  if (points === current) return { kind: "unchanged" };
  if (formatUnitValue(points, unit) === formatUnitValue(current, unit)) {
    return { kind: "unchanged" };
  }
  return { kind: "commit", points };
}

export function UnitNumberInput({
  id,
  label,
  value,
  unit,
  onCommit,
  disabled = false,
  min,
  max,
  testId,
  hint,
  hintId,
}: {
  /** Id of the `<input>`; the label's `htmlFor` points at it. */
  id: string;
  label: string;
  /** The document's canonical value, in points. */
  value: number;
  /** The document's active display unit. */
  unit: DisplayUnit;
  /** Receives the committed value in points. Never called with `NaN` or an unchanged value. */
  onCommit: (points: number) => void;
  /** Locked objects: the field is read-only and unfocusable. */
  disabled?: boolean;
  min?: number;
  max?: number;
  testId?: string;
  hint?: ReactNode;
  hintId?: string;
}) {
  function commit(input: HTMLInputElement): void {
    const decision = resolveUnitInput(input.value, unit, value);
    if (decision.kind === "commit") onCommit(decision.points);
    // Normalise either way: a revert restores the document's value, a commit shows the value the
    // parent is about to store. `value`/`unit` also re-key the input, so this covers the render
    // that has not happened yet.
    input.value = formatUnitValue(decision.kind === "commit" ? decision.points : value, unit);
  }

  return (
    <div className="flex flex-col gap-0.5 py-0.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-neutral-400">
          {label}
        </label>
        <span className="flex items-center gap-1">
          <input
            id={id}
            key={`${value}|${unit}`}
            data-testid={testId}
            type="number"
            inputMode="decimal"
            step="any"
            min={min}
            max={max}
            defaultValue={formatUnitValue(value, unit)}
            disabled={disabled}
            aria-describedby={hintId}
            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
              if (event.key !== "Enter") return;
              // Enter commits the field instead of submitting the surrounding form/dialog.
              event.preventDefault();
              commit(event.currentTarget);
            }}
            onBlur={(event) => commit(event.currentTarget)}
            className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-xs text-neutral-200 tabular-nums disabled:cursor-not-allowed disabled:border-neutral-700 disabled:text-neutral-500"
          />
          <span aria-hidden="true" className="w-4 text-[11px] text-neutral-400">
            {unit}
          </span>
        </span>
      </div>
      {hint !== undefined && (
        <span id={hintId} className="text-[11px] text-neutral-400">
          {hint}
        </span>
      )}
    </div>
  );
}
