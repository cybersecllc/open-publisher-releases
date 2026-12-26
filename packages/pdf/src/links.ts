/**
 * PDF `/Link` annotations (#486) — the clickable rectangles behind hyperlinks.
 *
 * A link reaches this module from one of two places in the document model:
 *
 *   - `PageObject.link` — the object's own frame (`x`, `y`, `width`, `height`) is the target area.
 *   - `TextRun.link` — carried through the layout engine as `LayoutRun.link`, so the target area is
 *     the run's measured advance (`x`..`x + widthPt`) on its line's baseline. The exporter never
 *     re-measures or re-wraps: it only turns bounds the engine produced into a `/Rect`.
 *
 * Both become a standard annotation dictionary:
 *
 *     << /Type /Annot /Subtype /Link /Rect [x1 y1 x2 y2] /Border [0 0 0] /F 4
 *        /A << /S /URI /URI (https://example.com) >> >>
 *
 * or, for an internal link, a GoTo destination that is a direct page reference:
 *
 *     << /Type /Annot /Subtype /Link /Rect [x1 y1 x2 y2] /Border [0 0 0] /F 4
 *        /Dest [<page ref> /XYZ 0 <top> 0] >>
 *
 * Coordinates go through {@link toPdfY}, the package's single y-flip. The bleed offset that
 * `render.ts` applies to content as a graphics-state translate must be applied to a `/Rect` by
 * hand, because an annotation's rectangle lives in default user space and never sees the CTM; the
 * caller passes `offsetXPt`/`offsetYPt` for exactly that reason.
 */
import { PDFName, PDFString, type PDFDocument, type PDFPage, type PDFRef } from "pdf-lib";

import type { Link, PageObject } from "@opub/core";
import type { FrameLayout } from "@opub/layout";

import { toPdfY } from "./coords.js";

/**
 * Vertical extent of a linked run, as a fraction of its point size, measured down from the
 * baseline. The exporter does not have glyph bounds and must not measure text, so the clickable
 * band is the run's em box: generous enough to be easy to hit, tight enough never to swallow a
 * neighbouring line at normal leading.
 */
export const LINK_ASCENT_RATIO = 0.8;
export const LINK_DESCENT_RATIO = 0.2;

/**
 * Escapes a URL for a PDF literal string (`(...)`).
 *
 * pdf-lib's `PDFString.of` stores the value verbatim and its writer emits `(` + value + `)` with no
 * escaping, so a `)` in an href would terminate the string early and let the rest of the href be
 * read as PDF tokens — an annotation dictionary the schema allowlist never approved. `\`, `(` and
 * `)` are the three characters a literal must escape; the reader (`decodeText`) reverses exactly
 * that, so the viewer still sees the original URL.
 */
export function escapePdfLiteral(value: string): string {
  return value.replace(/[\\()]/g, (character) => `\\${character}`);
}

/** Everything {@link annotatePageLinks} needs; all geometry is in trim-space points. */
export interface LinkAnnotationDeps {
  readonly pdfDoc: PDFDocument;
  /** The page whose `/Annots` array receives the new entries. */
  readonly page: PDFPage;
  /** The page's objects, bottom-to-top, as painted (master objects first). */
  readonly objects: readonly PageObject[];
  /** The text frame layouts painted on this page, keyed by frame id. */
  readonly frameLayouts: ReadonlyMap<string, FrameLayout>;
  /** Every page of the PDF, in document order — the GoTo destination table. */
  readonly pages: readonly PDFPage[];
  /** Document page id -> page index, for resolving `{ kind: "page" }` links. */
  readonly pageIndexById: ReadonlyMap<string, number>;
  /** Trim height, the value the y-flip is taken against. */
  readonly pageHeightPt: number;
  /** Bleed offset already applied to content; annotations must match it. */
  readonly offsetXPt: number;
  readonly offsetYPt: number;
}

/** Emits one `/Link` annotation per linked object and per linked text run painted on this page. */
export function annotatePageLinks(deps: LinkAnnotationDeps): void {
  const annots: PDFRef[] = [];

  walkObjects(deps, deps.objects, 0, 0, annots);

  for (const layout of deps.frameLayouts.values()) {
    for (const line of layout.lines) {
      for (const run of line.runs) {
        const link = run.link;
        if (link === undefined || run.text.length === 0 || !(run.widthPt > 0)) continue;
        const top = line.baselineY - run.fontSizePt * LINK_ASCENT_RATIO;
        const height = run.fontSizePt * (LINK_ASCENT_RATIO + LINK_DESCENT_RATIO);
        annots.push(makeAnnotation(deps, link, rectOf(deps, run.x, top, run.widthPt, height)));
      }
    }
  }

  if (annots.length === 0) return;
  deps.page.node.set(PDFName.of("Annots"), deps.pdfDoc.context.obj(annots));
}

/**
 * Object-level links, including links on objects nested in groups. Group children are positioned
 * relative to the group, so the walk accumulates the group's `x`/`y` exactly as `paintGroup` in
 * `objects.ts` does; hidden objects paint nothing and therefore link nothing.
 */
function walkObjects(
  deps: LinkAnnotationDeps,
  objects: readonly PageObject[],
  offsetX: number,
  offsetY: number,
  annots: PDFRef[],
): void {
  for (const object of objects) {
    if (!object.visible) continue;
    if (object.link !== undefined) {
      annots.push(
        makeAnnotation(
          deps,
          object.link,
          rectOf(deps, object.x + offsetX, object.y + offsetY, object.width, object.height),
        ),
      );
    }
    if (object.type === "group") {
      walkObjects(deps, object.children, offsetX + object.x, offsetY + object.y, annots);
    }
  }
}

/**
 * A trim-space box (`x`, `y` top-left, `+y` down) as a PDF `/Rect`, normalized to
 * bottom-left/upper-right and shifted by the bleed offset. The flip is `toPdfY`, nothing else.
 */
function rectOf(
  deps: LinkAnnotationDeps,
  xPt: number,
  yTopPt: number,
  widthPt: number,
  heightPt: number,
): readonly [number, number, number, number] {
  const x1 = xPt + deps.offsetXPt;
  const x2 = xPt + widthPt + deps.offsetXPt;
  const yBottom = toPdfY(deps.pageHeightPt, yTopPt + heightPt) + deps.offsetYPt;
  const yTop = toPdfY(deps.pageHeightPt, yTopPt) + deps.offsetYPt;
  return [Math.min(x1, x2), Math.min(yBottom, yTop), Math.max(x1, x2), Math.max(yBottom, yTop)];
}

/** Builds the annotation dictionary for one link and registers it in the document context. */
function makeAnnotation(
  deps: LinkAnnotationDeps,
  link: Link,
  rect: readonly [number, number, number, number],
): PDFRef {
  const { context } = deps.pdfDoc;
  const common = {
    Type: "Annot",
    Subtype: "Link",
    Rect: [...rect],
    Border: [0, 0, 0],
    // Print: a hyperlink inside a printed page is meaningless, but the flag keeps viewers from
    // hiding the annotation entirely on pages that are exported with marks.
    F: 4,
  };

  if (link.kind === "url") {
    return context.register(
      context.obj({
        ...common,
        A: {
          Type: "Action",
          S: "URI",
          // Escaped before it becomes a literal: pdf-lib writes `(` + the stored value + `)` and
          // escapes nothing, so an href containing `)` (legal and common — Wikipedia article URLs
          // are full of them) would close the string and splice tokens into the action dictionary,
          // bypassing the scheme allowlist. Escaping `\`, `(` and `)` is exactly what a PDF literal
          // needs, and pdf-lib's reader (`decodeText`) unescapes them back to the original href.
          URI: PDFString.of(escapePdfLiteral(link.href)),
        },
      }),
    );
  }

  const pageIndex = deps.pageIndexById.get(link.pageId);
  const target = pageIndex === undefined ? undefined : deps.pages[pageIndex];
  if (target === undefined) {
    // A dangling page link is an invariant violation (`dangling-link-target`); reaching here means
    // the document was exported without validation, and silently dropping the link would hide it.
    throw new Error(`Link points at missing page "${link.pageId}"`);
  }
  // `/XYZ` with a null-friendly top-left: x = 0, y = the destination page's top edge, no zoom.
  const top = toPdfY(deps.pageHeightPt, 0) + deps.offsetYPt;
  return context.register(context.obj({ ...common, Dest: [target.ref, "XYZ", 0, top, 0] }));
}
