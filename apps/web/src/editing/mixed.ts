/**
 * Mixed-value resolution for the formatting controls (#178, acceptance 2).
 *
 * A control reads one value per field from the range or paragraph scope it targets. When the
 * targeted runs/paragraphs disagree — half a selection bold, a frame whose paragraphs carry
 * different line heights — the control must report `mixed` rather than the first target's value,
 * which would make a toggle read "off" beside formatted text and a click quietly clear it.
 *
 * `"mixed"` is a UI marker, never a document value: no control writes it and no command carries
 * it. The character resolver (`components/characterFormatDisplay.ts`) and the paragraph resolver
 * (`editing/paragraphFormat.ts`) both import these helpers so every surface answers the same way.
 */

/** A control value: the shared value, or the marker for "several values". */
export type Mixed<T> = T | "mixed";

/** `true` when the control should render as mixed rather than as `value`. */
export function isMixed<T>(value: Mixed<T>): value is "mixed" {
  return value === "mixed";
}

/** The shared value, or `"mixed"` when the values disagree. Needs at least one value. */
export function common<T>(values: readonly T[]): Mixed<T> {
  const first = values[0];
  if (first === undefined) throw new Error("common() needs at least one value");
  return values.every((value) => value === first) ? first : "mixed";
}

/**
 * Combines per-scope results (several selected frames, each with its own story) into one reading.
 *
 * A scope that is itself mixed makes the whole reading mixed; otherwise the concrete values are
 * compared the same way runs and paragraphs are.
 */
export function mergeMixed<T>(values: readonly Mixed<T>[]): Mixed<T> {
  if (values.some((value) => value === "mixed")) return "mixed";
  return common(values as readonly T[]);
}
