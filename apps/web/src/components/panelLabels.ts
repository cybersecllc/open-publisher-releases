/**
 * Non-printing fold/panel labels for folded templates (#224).
 *
 * A folded template names its panels in `Page.panelLabels` (schema, `packages/core`) and cuts them
 * with its vertical fold guides. Neither half alone is a label: the names say *what* a panel is, the
 * guides say *where* its edges are. This module is the one place the two are combined, and it is a
 * pure function of its arguments so the derivation can be unit-tested without a DOM, a layout
 * result or a font registry.
 *
 * The presentation boundary the feature is built on:
 *
 *   - labels are **not** page objects and never reach `Document.stories`. `@opub/layout` only reads
 *     objects and guides, and `@opub/pdf` only paints `LayoutResult`, so neither can see a label —
 *     `tests/panel-labels.test.ts` asserts that against an exported PDF;
 *   - the caller (`PageView`) draws the returned rectangles as `aria-hidden` chrome above the
 *     page's top edge, and the print stylesheet hides them with the rest of the editor chrome;
 *   - no command is involved. The labels come from template metadata, so nothing mutates the
 *     document to show them.
 *
 * Relational rule (kept here, not in Zod): a page has one panel between each pair of adjacent fold
 * edges, so `panelLabels` must name exactly as many panels as the folds cut. A page whose guides and
 * labels disagree is not answered with a guess — it gets no labels at all. Fold positions that are
 * outside the page, non-finite or coincident are treated as no fold, for the same reason.
 */

/** A guide as far as the derivation needs it: the `Guide` shape, structurally. */
export interface FoldGuideLike {
  readonly axis: "x" | "y";
  readonly positionPt: number;
}

/** One panel label placed over its panel, in page points relative to the page's top-left. */
export interface PanelLabelPlacement {
  readonly label: string;
  /** Left edge of the panel the label names, in page points. */
  readonly leftPt: number;
  /** Width of that panel, in page points; the label is centred across it. */
  readonly widthPt: number;
}

/**
 * Places `labels` over the panels that `guides` cut across a `pageWidthPt`-wide page.
 *
 * Only vertical guides (`axis: "x"`) fold a page into side-by-side panels. Edges are the page's own
 * left and right edges plus each in-range fold, sorted: `n` folds make `n + 1` panels, left to right,
 * which is the order `panelLabels` is authored in.
 *
 * Returns `[]` when the page has no labels, no usable fold, or a fold count that disagrees with the
 * label count — a page never gets a label it cannot point at.
 */
export function panelLabelPlacements(
  pageWidthPt: number,
  guides: readonly FoldGuideLike[],
  labels: readonly string[],
): readonly PanelLabelPlacement[] {
  if (!Number.isFinite(pageWidthPt) || pageWidthPt <= 0) return [];
  if (labels.length === 0) return [];

  const folds: number[] = [];
  for (const guide of guides) {
    if (guide.axis !== "x") continue;
    const position = guide.positionPt;
    if (!Number.isFinite(position)) continue;
    // A fold on the trim edge cuts nothing, and a guide dragged off the page is not a fold.
    if (position <= 0 || position >= pageWidthPt) continue;
    // Two guides at the same point are one fold; a zero-width panel would be unlabelable.
    if (folds.some((existing) => Math.abs(existing - position) < 0.01)) continue;
    folds.push(position);
  }
  folds.sort((a, b) => a - b);

  // No fold means no panels to name: a label is only ever placed over a panel a fold cut, so an
  // unfoldable page (single-panel) draws nothing even when metadata claims one name.
  if (folds.length === 0) return [];

  const panelCount = folds.length + 1;
  if (labels.length !== panelCount) return [];

  const edges = [0, ...folds, pageWidthPt];
  const placements: PanelLabelPlacement[] = [];
  for (let index = 0; index < panelCount; index += 1) {
    const leftPt = edges[index] as number;
    const rightPt = edges[index + 1] as number;
    placements.push({ label: labels[index] as string, leftPt, widthPt: rightPt - leftPt });
  }
  return placements;
}
