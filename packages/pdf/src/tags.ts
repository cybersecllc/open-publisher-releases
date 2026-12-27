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
 *       - `/P` for each text block, `/H1`–`/H6` for a block whose paragraph style is a heading and
 *         `/L` for a run of consecutive list paragraphs (one `/LI` per paragraph), each wrapping
 *         its block's glyph runs in `BDC … EMC` with an `/MCID`;
 *       - `/Figure` with `/Alt` for each image that carries alt text;
 *       - `/Table` for each table, whose kids are `/TR` rows of cells. With `headerRows: 0` every
 *         row is a direct `/TR` child of `/Table` and every cell is a `/TD`. With `headerRows > 0`
 *         the leading `headerRows` rows are `/TR` children of a `/THead` element and their cells
 *         are `/TH` with `/Scope /Column`; the remaining rows are `/TR` children of a `/TBody`
 *         element and their cells are `/TD` (a table whose rows are all headers has no `/TBody`).
 *         Each cell's painted text lines are wrapped in `TD`/`TH … EMC` with an `/MCID` registered
 *         under that cell, and a merged anchor cell carries `/ColSpan`/`/RowSpan` on the same `/A`
 *         attribute dictionary (covered positions emit no cell, which is exactly what the painter
 *         draws). `headerRows` defaults to `0`, so a pre-existing table keeps the historical shape.
 *   - A `/ParentTree` number tree plus `/ParentTreeNextKey`, and `/StructParents` on every page
 *     that owns marked content, so a reader can resolve an MCID back to its element.
 *
 * How a text block picks its element ({@link textBlocks}): the layout engine stamps every line with
 * the `paragraphIndex` it came from, and the exporter resolves that paragraph's style through the
 * document (`story.paragraphs[i].styleId` → `styles.paragraph[styleId]`). A style named `Heading 1`
 * … `Heading 6` (case-insensitive, the space optional) tags the block `/H1` … `/H6`; a paragraph
 * whose resolved `listType` is `bullet` or `numbered` tags `/LI` inside an `/L`; anything else —
 * including an unstyled paragraph — stays `/P`. Nothing is inferred from glyph size, spacing or
 * position, so the tree follows the authored styles, not a guess at them.
 *
 * What is deliberately NOT covered — do not read the tree as PDF/UA or WCAG conformance:
 * `/Lbl` list labels (the bullet/number is painted inside the item's own marked content instead of
 * being tagged separately), nested lists, a list split by a page break (it becomes one `/L` per
 * page), reading-order correction, `/ActualText`,
 * and `/Scope` values other than `/Column` (header cells are announced as column headers, which is
 * what a table with leading header rows means). `Figure` is emitted only when an image frame
 * carries alt text; an image without alt text adds no marked content, exactly as before #494.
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

import type { Document } from "@opub/core";
import type { LayoutLine } from "@opub/layout";

/** The heading levels a structure tree can express: `/H1` … `/H6`. */
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/** The two list kinds the document model knows that produce a `/L` element. */
export type TaggedListType = "bullet" | "numbered";

/**
 * What one text block tags as.
 *
 * `P` is the default every block gets without style information; a heading style names its level
 * and a list paragraph names its list kind. The kind decides the element the block's marked content
 * is registered under and the tag of the `BDC` that wraps its glyphs.
 */
export type TextBlockTag =
  | { readonly kind: "P" }
  | { readonly kind: "H"; readonly level: HeadingLevel }
  | { readonly kind: "L"; readonly listType: TaggedListType };

/** The two style facts tagging reads for a paragraph; either may be absent. */
export interface ParagraphStyleFacts {
  /** `styles.paragraph[styleId].name`, verbatim. */
  readonly name: string | undefined;
  /** The paragraph's resolved list kind; `none` and `undefined` both mean "not a list". */
  readonly listType: TaggedListType | "none" | undefined;
}

/** How {@link textBlocks} resolves a paragraph index to the style facts tagging needs. */
export interface TextBlockContext {
  /**
   * Returns the paragraph's style facts, or `undefined` when the paragraph cannot be resolved
   * (an unknown story, an index past the end, an unstyled paragraph). Absent means "no styles were
   * supplied", so every block stays a `/P`.
   */
  readonly paragraphStyle?: (paragraphIndex: number) => ParagraphStyleFacts | undefined;
}

/** One paragraph's placed lines plus the element it tags as. */
export interface TaggedTextBlock {
  /** The paragraph index the layout engine stamped on every line of this block. */
  readonly paragraphIndex: number;
  /** The block's lines, in reading order. */
  readonly lines: readonly LayoutLine[];
  /** The structure element this block registers under. */
  readonly tag: TextBlockTag;
}

/** Matches the style names that mean "heading N": `Heading 1`, `heading2`, `HEADING 3`. */
const HEADING_STYLE_NAME = /^heading\s*([1-6])$/i;

/**
 * Maps a paragraph-style name to a heading level, or `undefined` when the name is not a heading.
 *
 * The whole name must match — `Heading 1 Extra` is not a heading — and surrounding whitespace is
 * ignored, so a style an author typed as `"Heading 1 "` still tags. Case and the space between the
 * word and the digit are optional.
 */
export function headingLevelFromStyleName(name: string | undefined): HeadingLevel | undefined {
  if (name === undefined) return undefined;
  const match = HEADING_STYLE_NAME.exec(name.trim());
  if (match === null) return undefined;
  return Number(match[1]) as HeadingLevel;
}

/**
 * The element one paragraph tags as, from its resolved style facts.
 *
 * A heading name wins over a list kind, because a heading paragraph that also carries `listType`
 * is still a heading to a reader. Everything else — no style, `listType: "none"` — is a `/P`.
 */
export function textBlockTag(facts: ParagraphStyleFacts | undefined): TextBlockTag {
  if (facts === undefined) return { kind: "P" };
  const level = headingLevelFromStyleName(facts.name);
  if (level !== undefined) return { kind: "H", level };
  if (facts.listType === "bullet" || facts.listType === "numbered") {
    return { kind: "L", listType: facts.listType };
  }
  return { kind: "P" };
}

/**
 * The PDF name of the element a text block registers as, and of the `BDC` that wraps its glyphs:
 * `P`, `H1`–`H6`, or `LI` for a list item (the enclosing `/L` has no marked content of its own).
 */
export function textBlockElementTag(tag: TextBlockTag): string {
  switch (tag.kind) {
    case "H":
      return `H${String(tag.level)}`;
    case "L":
      return "LI";
    case "P":
      return "P";
  }
}

/**
 * Splits one frame's placed lines into paragraph blocks.
 *
 * Layout lines are already in reading order and carry their paragraph index, so a block boundary
 * is exactly a change of `paragraphIndex`. An empty input yields no blocks (a frame the engine
 * placed nothing in has no `P` element). `context.paragraphStyle` decides each block's element;
 * without it every block is a `/P`, which is the pre-heading/list behaviour.
 */
export function textBlocks(
  lines: readonly LayoutLine[],
  context: TextBlockContext = {},
): TaggedTextBlock[] {
  const blocks: TaggedTextBlock[] = [];
  const tagFor = (paragraphIndex: number): TextBlockTag =>
    textBlockTag(context.paragraphStyle?.(paragraphIndex));
  for (const line of lines) {
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.paragraphIndex === line.paragraphIndex) {
      blocks[blocks.length - 1] = { ...last, lines: [...last.lines, line] };
      continue;
    }
    blocks.push({
      paragraphIndex: line.paragraphIndex,
      lines: [line],
      tag: tagFor(line.paragraphIndex),
    });
  }
  return blocks;
}

/**
 * Builds the {@link TextBlockContext} resolver for one story, reading each paragraph's style
 * straight out of the document (`paragraphs[i].styleId` → `styles.paragraph[styleId]`).
 *
 * The paragraph's own `listType` wins over its style's, which is the resolution order the layout
 * engine paints with — so a paragraph that defaults to `bullet` on its own paints a bullet and is
 * tagged a list item, instead of the tree and the page disagreeing. A paragraph that names a style
 * the document does not define resolves to `undefined` (a `/P`), never to a guessed element.
 * Results are memoised per paragraph index, so a frame that calls back for the same paragraph
 * twice reads the document once.
 */
export function paragraphStyleContext(doc: Document, storyId: string): TextBlockContext {
  const paragraphs = doc.stories[storyId]?.paragraphs ?? [];
  const seen = new Map<number, ParagraphStyleFacts | undefined>();
  const resolve = (paragraphIndex: number): ParagraphStyleFacts | undefined => {
    if (seen.has(paragraphIndex)) return seen.get(paragraphIndex);
    const paragraph = paragraphs[paragraphIndex];
    const style =
      paragraph?.styleId === undefined ? undefined : doc.styles.paragraph[paragraph.styleId];
    const facts: ParagraphStyleFacts | undefined =
      paragraph === undefined
        ? undefined
        : { name: style?.name, listType: paragraph.listType ?? style?.listType };
    seen.set(paragraphIndex, facts);
    return facts;
  };
  return { paragraphStyle: resolve };
}

/**
 * One cell of a table's structure grid, as the painter lays it out: merged positions are collapsed
 * into their anchor, so `colSpan`/`rowSpan` are `1` unless this cell is a merge anchor.
 */
export interface TaggedTableCell {
  readonly colSpan: number;
  readonly rowSpan: number;
}

/**
 * A table's structure handle. The painter registers one cell per painted cell box and opens a
 * marked-content sequence with the returned MCID, so a cell claims an MCID only when it really
 * painted text — an empty `/TD` carries no marked-content reference.
 */
export interface PdfTableStructure {
  /** Registers the cell at `row`/`column` and returns its page-local MCID. */
  beginCell(row: number, column: number): number;
}

/** What a structure-tree consumer registers while painting one page. */
export interface PdfStructureTree {
  /**
   * Registers the element for one text block — `/P` by default, `/H1`–`/H6` for a heading, or an
   * `/LI` under a new or continuing `/L` for a list item (see {@link TextBlockTag}) — and returns
   * its page-local MCID, which the caller must use as the `/MCID` of the `BDC` wrapping that
   * block's glyph runs.
   */
  beginTextBlock(pageIndex: number, tag?: TextBlockTag): number;
  /**
   * Registers a `/Figure` element carrying `altText` and returns its page-local MCID, which the
   * caller must use as the `/MCID` of the figure's `BDC`.
   */
  beginFigure(pageIndex: number, altText: string): number;
  /**
   * Registers a `/Table` element with one `/TR` per row and one cell per entry of `rows`, and
   * returns the handle the painter uses to register each cell's marked content. `headerRows`
   * leading rows become `/TH` cells inside a `/THead`; the rest are `/TD` inside a `/TBody`.
   * `headerRows: 0` (the default) keeps the historical `/Table` → `/TR` → `/TD` shape.
   */
  beginTable(
    pageIndex: number,
    rows: readonly (readonly TaggedTableCell[])[],
    headerRows?: number,
  ): PdfTableStructure;
  /** Writes `/MarkInfo`, `/StructTreeRoot`, `/ParentTree` and each page's `/StructParents`. */
  finish(pdfDoc: PDFDocument): void;
}

interface TableCellNode {
  readonly span: TaggedTableCell;
  /** Set once the painter claims the cell; cells that painted nothing stay `undefined`. */
  mcid?: number;
}

interface TableRowNode {
  readonly cells: TableCellNode[];
}

interface TableNode {
  readonly kind: "Table";
  readonly rows: TableRowNode[];
  /** Leading rows emitted as `/TH` inside `/THead`; `0` keeps direct `/TR` children. */
  readonly headerRows: number;
}

/**
 * One marked-content leaf: a text block (`/P`, `/H1`–`/H6`, `/LI`) or a figure. `tag` is the PDF
 * name of the element, which is also the tag of the `BDC` the painter wraps the same content in.
 */
interface LeafNode {
  readonly kind: "Text" | "Figure";
  readonly tag: string;
  readonly mcid: number;
  /** UTF-16-safe alt text for a figure; absent on a text block. */
  readonly altText?: string;
}

/**
 * A `/L` element and the `/LI` items it owns. Items are added while the pages paint, so a list is
 * exactly a run of consecutive list paragraphs — a paragraph that is not a list item ends it, and
 * so does a change of `listType`.
 */
interface ListNode {
  readonly kind: "List";
  readonly listType: TaggedListType;
  readonly items: LeafNode[];
}

type StructureNode = LeafNode | ListNode | TableNode;

/**
 * Creates an empty structure tree. Elements are added while the pages are painted — that is what
 * makes the tree describe exactly the content the exporter emitted — and `finish` writes it into
 * the document once every page exists.
 */
export function createStructureTree(): PdfStructureTree {
  // pageIndex -> nodes, in paint order, which is the reading order the caller paints in.
  const byPage = new Map<number, StructureNode[]>();
  // pageIndex -> number of MCIDs handed out, so they stay dense per page.
  const mcidCounts = new Map<number, number>();

  const nodesFor = (pageIndex: number): StructureNode[] => {
    const existing = byPage.get(pageIndex);
    if (existing !== undefined) return existing;
    const created: StructureNode[] = [];
    byPage.set(pageIndex, created);
    return created;
  };

  const nextMcid = (pageIndex: number): number => {
    const mcid = mcidCounts.get(pageIndex) ?? 0;
    mcidCounts.set(pageIndex, mcid + 1);
    return mcid;
  };

  return {
    beginTextBlock(pageIndex, tag = { kind: "P" }) {
      const mcid = nextMcid(pageIndex);
      if (tag.kind === "L") {
        const nodes = nodesFor(pageIndex);
        const last = nodes[nodes.length - 1];
        const item: LeafNode = { kind: "Text", tag: "LI", mcid };
        // A list continues only while the previous node is a list of the same kind, so a plain
        // paragraph — or a switch from bullets to numbers — closes it and opens a fresh `/L`.
        if (last !== undefined && last.kind === "List" && last.listType === tag.listType) {
          last.items.push(item);
        } else {
          nodes.push({ kind: "List", listType: tag.listType, items: [item] });
        }
        return mcid;
      }
      nodesFor(pageIndex).push({ kind: "Text", tag: textBlockElementTag(tag), mcid });
      return mcid;
    },
    beginFigure(pageIndex, altText) {
      const mcid = nextMcid(pageIndex);
      nodesFor(pageIndex).push({ kind: "Figure", tag: "Figure", mcid, altText });
      return mcid;
    },
    beginTable(pageIndex, rows, headerRows = 0) {
      const table: TableNode = {
        kind: "Table",
        rows: rows.map((row) => ({ cells: row.map((span) => ({ span })) })),
        headerRows: Math.min(rows.length, Math.max(0, Math.floor(headerRows))),
      };
      nodesFor(pageIndex).push(table);
      return {
        beginCell(row, column) {
          const cell = table.rows[row]?.cells[column];
          if (cell === undefined) {
            throw new Error(`table structure has no cell at ${String(row)}:${String(column)}`);
          }
          if (cell.mcid !== undefined) {
            throw new Error(
              `table cell ${String(row)}:${String(column)} was tagged more than once`,
            );
          }
          const mcid = nextMcid(pageIndex);
          cell.mcid = mcid;
          return mcid;
        },
      };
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
        const nodes = byPage.get(pageIndex) ?? [];
        if (nodes.length === 0) continue;
        const pageRef = pdfDoc.getPage(pageIndex).ref;
        // Index === MCID: a page's parent-tree array must resolve each MCID to its element.
        const elementsByMcid: PDFRef[] = [];

        /** A bare `StructElem` for `tag`, owned by `parent` and placed on this page. */
        const element = (tag: string, parent: PDFRef): PDFDict =>
          context.obj({
            Type: "StructElem",
            S: tag,
            P: parent,
            Pg: pageRef,
          }) as PDFDict;

        /** Sets the single `/MCR` that ties `dict` to `mcid` and indexes it in the parent tree. */
        const claimMcid = (dict: PDFDict, mcid: number): PDFRef => {
          dict.set(
            PDFName.of("K"),
            context.obj([context.obj({ Type: "MCR", MCID: mcid, Pg: pageRef })]),
          );
          const ref = context.register(dict);
          if (elementsByMcid.length !== mcid) {
            throw new Error(
              `MCID ${String(mcid)} was registered out of order on page ${String(pageIndex)}`,
            );
          }
          elementsByMcid.push(ref);
          return ref;
        };

        for (const node of nodes) {
          if (node.kind === "List") {
            // `/L` owns one `/LI` per list paragraph, in paint order; each `/LI` claims that
            // paragraph's MCID directly, so the item's glyphs are its marked content.
            const listDict = element("L", documentRef);
            const listRef = context.register(listDict);
            const itemRefs: PDFRef[] = [];
            for (const item of node.items) {
              itemRefs.push(claimMcid(element(item.tag, listRef), item.mcid));
            }
            listDict.set(PDFName.of("K"), context.obj(itemRefs));
            childRefs.push(listRef);
            continue;
          }
          if (node.kind === "Table") {
            const tableDict = element("Table", documentRef);
            const tableRef = context.register(tableDict);

            /** One `/TR` row under `parent`; its cells are `/TH` or `/TD` according to row index. */
            const buildRow = (row: TableRowNode, rowIndex: number, parent: PDFRef): PDFRef => {
              const rowDict = element("TR", parent);
              const rowRef = context.register(rowDict);
              const header = rowIndex < node.headerRows;
              const cellRefs: PDFRef[] = [];
              for (const cell of row.cells) {
                const cellDict = element(header ? "TH" : "TD", rowRef);
                const merged = cell.span.colSpan > 1 || cell.span.rowSpan > 1;
                if (header || merged) {
                  const attributes: Record<string, PDFObject> = { O: PDFName.of("Table") };
                  if (header) attributes.Scope = PDFName.of("Column");
                  if (merged) {
                    attributes.ColSpan = context.obj(cell.span.colSpan);
                    attributes.RowSpan = context.obj(cell.span.rowSpan);
                  }
                  cellDict.set(PDFName.of("A"), context.obj(attributes));
                }
                cellRefs.push(
                  cell.mcid === undefined
                    ? context.register(cellDict)
                    : claimMcid(cellDict, cell.mcid),
                );
              }
              rowDict.set(PDFName.of("K"), context.obj(cellRefs));
              return rowRef;
            };

            if (node.headerRows === 0) {
              // Historical shape: /Table → /TR → /TD with no grouping elements.
              const rowRefs = node.rows.map((row, rowIndex) => buildRow(row, rowIndex, tableRef));
              tableDict.set(PDFName.of("K"), context.obj(rowRefs));
            } else {
              const groups: PDFRef[] = [];
              const headerCount = Math.min(node.headerRows, node.rows.length);
              const theadDict = element("THead", tableRef);
              const theadRef = context.register(theadDict);
              const headerRows = node.rows
                .slice(0, headerCount)
                .map((row, rowIndex) => buildRow(row, rowIndex, theadRef));
              theadDict.set(PDFName.of("K"), context.obj(headerRows));
              groups.push(theadRef);
              if (headerCount < node.rows.length) {
                const tbodyDict = element("TBody", tableRef);
                const tbodyRef = context.register(tbodyDict);
                const bodyRows = node.rows
                  .slice(headerCount)
                  .map((row, index) => buildRow(row, headerCount + index, tbodyRef));
                tbodyDict.set(PDFName.of("K"), context.obj(bodyRows));
                groups.push(tbodyRef);
              }
              tableDict.set(PDFName.of("K"), context.obj(groups));
            }
            childRefs.push(tableRef);
            continue;
          }

          const dict = element(node.tag, documentRef);
          if (node.kind === "Figure" && node.altText !== undefined) {
            dict.set(PDFName.of("Alt"), PDFString.of(node.altText));
          }
          childRefs.push(claimMcid(dict, node.mcid));
        }

        // `/ParentTree` maps a page's `/StructParents` key to an array indexed by MCID. MCIDs are
        // dense and assigned in paint order, so the array is exactly the page's element refs.
        if (elementsByMcid.length !== (mcidCounts.get(pageIndex) ?? 0)) {
          throw new Error(`page ${String(pageIndex)} did not register one element per MCID`);
        }
        const parentArrayRef = context.register(context.obj(elementsByMcid));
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

/**
 * Opens the marked-content sequence for one text block. `tag` is the block's element name
 * ({@link textBlockElementTag}): `P`, `H1`–`H6` or `LI`. It defaults to `P`, which is what every
 * block without heading or list style gets.
 */
export function paragraphMarkedContent(mcid: number, tag = "P"): PDFOperator {
  return markedContentSequence(tag, mcid);
}

/**
 * Opens the `/TD` or `/TH` marked-content sequence for one table cell's painted text. `tag` defaults
 * to `TD`; header rows pass `TH` so the marked content matches the structure element's role.
 * `mcid` is omitted only when tagging is off, which keeps the historical cell content stream
 * byte-for-byte.
 */
export function cellMarkedContent(mcid: number, tag: "TD" | "TH" = "TD"): PDFOperator {
  return markedContentSequence(tag, mcid);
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

/** `/Artifact BMC` — opens a marked-content sequence for content that belongs to no structure element. */
export function artifactMarkedContent(): PDFOperator {
  return PDFOperator.of(PDFOperatorNames.BeginMarkedContent, [PDFName.of("Artifact")]);
}

/** `EMC` — closes the innermost marked-content sequence. */
export function endMarkedContent(): PDFOperator {
  return PDFOperator.of(PDFOperatorNames.EndMarkedContent);
}
