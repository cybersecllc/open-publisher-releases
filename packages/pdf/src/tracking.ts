/**
 * PDF character spacing (`Tc`) for tracked runs (#481).
 *
 * The layout engine already measured every run with its tracking — `run.widthPt` contains the
 * `(n - 1)` inter-glyph gaps — so the exporter has nothing to measure here. It reads
 * `LayoutRun.letterSpacingPt` off the run it is about to paint, emits it as `Tc` for that run's
 * `Tj`, and clears it afterwards.
 *
 * `Tc` is a text-state parameter: it persists in the graphics state across text objects, so the
 * explicit reset is what keeps a tracked run from leaking spacing into the next one. Setting it
 * between `Tj`s (rather than inside the caller's own `q`/`Q` sandwich) keeps the value visible in
 * the content stream, which is what the parity test asserts.
 */
import { setCharacterSpacing, type PDFOperator } from "pdf-lib";

/** `spacingPt Tc`, or `undefined` for an untracked run, which needs no operator at all. */
export function runTracking(spacingPt: number): PDFOperator | undefined {
  return spacingPt === 0 ? undefined : setCharacterSpacing(spacingPt);
}

/** `0 Tc` — emitted after a tracked run so the next run starts untracked. */
export function resetTracking(): PDFOperator {
  return setCharacterSpacing(0);
}
