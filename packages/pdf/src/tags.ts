/**
 * Basic PDF structure tagging (#494, M10.1c).
 *
 * The exporter paints one `LayoutResult`; this module derives the structure tree from the marked
 * content that paint produced, so the two can never disagree. Nothing here measures text or runs a
 * second layout: a text block is a run of consecutive `LayoutLine`s that the layout engine already
 * marked with the same `paragraphIndex`, and a figure is an `ImageFrameObject` that already carries
 * `altText`.
 *
 * What is committed (and nothing more):
 *
 *   - `/MarkInfo << /Marked true >>` on the catalog.
 *   - A `/StructTreeRoot` holding one `/Document` element whose children are, in the order the
 *     exporter paints them (page order, then object order — the reading order the layout engine
 *     emits `LayoutResult.frames` in):
 *       - `/P` for each text block, wrapping its glyph runs in `BDC … EMC` with an `/MCID`;
 *       - `/Figure` with `/Alt` for each image that carries alt text.
 *   - A `/ParentTree` number tree plus `/ParentTreeNextKey`, and `/StructParents` on every page
 *     that owns marked content, so a reader can resolve an MCID back to its element.
 *
 * What is deliberately NOT covered — do not read the tree as PDF/UA or WCAG conformance:
 * tables (no `/Table` `/TR` `/TD`), lists (no `/L` `/LI` `/Lbl`), headings (no `/H1`–`/H6`), no
 * `/Artifact` marking for shapes or print marks, no reading-order correction, no `/ActualText`,
 * no `/Scope`/`/Table`-attribute entries, and cell text painted by the `TableObject` painter stays
 * unmarked. `Figure` is emitted only when an image frame carries alt text; an image without alt
 * text adds no marked content, exactly as before #494.
 *
 * Determinism: elements are registered in page order and paint order, MCIDs are dense per page
 * starting at 0, and no call reads a clock or a random source, so the same document and layout
 * serialise to the same bytes.
 */
import {
  PDFDict,
  PDFName,
  PDFNumber,
  PDFOperator,
  PDFOperatorNames,
  PDFString,
  type PDFDocument,
  type PDFObject,
  type PDFRef,
} from "pdf-lib";

import type { LayoutLine } from "@opub/layout";

/** One paragraph's placed lines: a `P` element in the structure tree. */
export interface TaggedTextBlock {
  /** The paragraph index the layout engine stamped on every line of this block. */
  readonly paragraphIndex: number;
  /** The block's lines, in reading order. */
  readonly lines: readonly LayoutLine[];
}

/**
 * Splits one frame's placed lines into paragraph blocks.
 *
 * Layout lines are already in reading order and carry their paragraph index, so a block boundary
 * is exactly a change of `paragraphIndex`. An empty input yields no blocks (a frame the engine
 * placed nothing in has no `P` element).
 */
export function textBlocks(lines: readonly LayoutLine[]): TaggedTextBlock[] {
  const blocks: TaggedTextBlock[] = [];
  for (const line of lines) {
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.paragraphIndex === line.paragraphIndex) {
      blocks[blocks.length - 1] = { ...last, lines: [...last.lines, line] };
      continue;
    }
    blocks.push({ paragraphIndex: line.paragraphIndex, lines: [line] });
  }
  return blocks;
}

/** What a structure-tree consumer registers while painting one page. */
export interface PdfStructureTree {
  /**
   * Registers a `/P` element for one text block and returns its page-local MCID, which the caller
   * must use as the `/MCID` of the `BDC` wrapping that block's glyph runs.
   */
  beginTextBlock(pageIndex: number): number;
  /**
   * Registers a `/Figure` element carrying `altText` and returns its page-local MCID, which the
   * caller must use as the `/MCID` of the figure's `BDC`.
   */
  beginFigure(pageIndex: number, altText: string): number;
  /** Writes `/MarkInfo`, `/StructTreeRoot`, `/ParentTree` and each page's `/StructParents`. */
  finish(pdfDoc: PDFDocument): void;
}

interface StructureEntry {
  readonly kind: "P" | "Figure";
  readonly mcid: number;
  /** UTF-16-safe alt text for a figure; absent on a `P`. */
  readonly altText?: string;
}

/**
 * Creates an empty structure tree. Elements are added while the pages are painted — that is what
 * makes the tree describe exactly the content the exporter emitted — and `finish` writes it into
 * the document once every page exists.
 */
export function createStructureTree(): PdfStructureTree {
  // pageIndex -> entries, with `entries[i].mcid === i` on every page. Insertion order is paint
  // order, which is the reading order the caller paints in.
  const byPage = new Map<number, StructureEntry[]>();

  const entriesFor = (pageIndex: number): StructureEntry[] => {
    const existing = byPage.get(pageIndex);
    if (existing !== undefined) return existing;
    const created: StructureEntry[] = [];
    byPage.set(pageIndex, created);
    return created;
  };

  return {
    beginTextBlock(pageIndex) {
      const entries = entriesFor(pageIndex);
      const mcid = entries.length;
      entries.push({ kind: "P", mcid });
      return mcid;
    },
    beginFigure(pageIndex, altText) {
      const entries = entriesFor(pageIndex);
      const mcid = entries.length;
      entries.push({ kind: "Figure", mcid, altText });
      return mcid;
    },
    finish(pdfDoc) {
      const context = pdfDoc.context;

      // The Document element is registered before its children so every child can name it as
      // `/P` (parent); pdf-lib stores the object under the ref, so filling it afterwards is safe.
      const documentDict = PDFDict.withContext(context);
      const documentRef = context.register(documentDict);

      const pageIndexes = [...byPage.keys()].sort((left, right) => left - right);
      const parentTreeNums: PDFObject[] = [];
      const childRefs: PDFRef[] = [];

      for (const pageIndex of pageIndexes) {
        const entries = byPage.get(pageIndex) ?? [];
        if (entries.length === 0) continue;
        const pageRef = pdfDoc.getPage(pageIndex).ref;
        const elementRefs: PDFRef[] = [];

        for (const entry of entries) {
          const element = context.obj({
            Type: "StructElem",
            S: entry.kind,
            P: documentRef,
            Pg: pageRef,
          });
          if (entry.kind === "Figure" && entry.altText !== undefined) {
            element.set(PDFName.of("Alt"), PDFString.of(entry.altText));
          }
          // One marked-content reference per element: this element's MCID on this page.
          element.set(
            PDFName.of("K"),
            context.obj([context.obj({ Type: "MCR", MCID: entry.mcid, Pg: pageRef })]),
          );
          const elementRef = context.register(element);
          elementRefs.push(elementRef);
          childRefs.push(elementRef);
        }

        // `/ParentTree` maps a page's `/StructParents` key to an array indexed by MCID. MCIDs are
        // dense and assigned in paint order, so the array is exactly the page's element refs.
        const parentArrayRef = context.register(context.obj(elementRefs));
        parentTreeNums.push(PDFNumber.of(pageIndex), parentArrayRef);
        pdfDoc.getPage(pageIndex).node.set(PDFName.of("StructParents"), PDFNumber.of(pageIndex));
      }

      documentDict.set(PDFName.of("Type"), PDFName.of("StructElem"));
      documentDict.set(PDFName.of("S"), PDFName.of("Document"));
      documentDict.set(PDFName.of("K"), context.obj(childRefs));

      const parentTreeRef = context.register(context.obj({ Nums: parentTreeNums }));
      const structTreeRootRef = context.register(
        context.obj({
          Type: "StructTreeRoot",
          K: [documentRef],
          ParentTree: parentTreeRef,
          ParentTreeNextKey: pdfDoc.getPageCount(),
        }),
      );
      documentDict.set(PDFName.of("P"), structTreeRootRef);

      pdfDoc.catalog.set(PDFName.of("StructTreeRoot"), structTreeRootRef);
      pdfDoc.catalog.set(PDFName.of("MarkInfo"), context.obj({ Marked: true }));
    },
  };
}

/**
 * `/<tag> << /MCID n >> BDC` — opens a marked-content sequence whose MCID the structure tree
 * references. The property list is written inline, so tagging adds no indirect object of its own
 * apart from the structure elements themselves.
 */
function markedContentSequence(tag: string, mcid: number, altText?: string): PDFOperator {
  const alt = altText === undefined ? "" : ` /Alt ${PDFString.of(altText).toString()}`;
  return PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [
    PDFName.of(tag),
    `<< /MCID ${String(mcid)}${alt} >>`,
  ]);
}

/** Opens the `/P` marked-content sequence for one text block. */
export function paragraphMarkedContent(mcid: number): PDFOperator {
  return markedContentSequence("P", mcid);
}

/**
 * Opens the `/Figure` marked-content sequence for an image with alt text. `mcid` is omitted only
 * when tagging is off, which keeps the historical `/Figure << /Alt (…) >> BDC` content stream
 * byte-for-byte (the sequence then carries no structure-tree membership).
 */
export function figureMarkedContent(altText: string, mcid?: number): PDFOperator {
  if (mcid === undefined) {
    return PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [
      PDFName.of("Figure"),
      `<< /Alt ${PDFString.of(altText).toString()} >>`,
    ]);
  }
  return markedContentSequence("Figure", mcid, altText);
}

/** `EMC` — closes the innermost marked-content sequence. */
export function endMarkedContent(): PDFOperator {
  return PDFOperator.of(PDFOperatorNames.EndMarkedContent);
}
