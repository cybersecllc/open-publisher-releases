/**
 * The page's readable text (#40, audit item A13, issue #438).
 *
 * The pane is a `listbox` of the page's objects (#40, A8), so a screen reader can *select* a text
 * frame but never *read* it: the SVG paints glyph runs, and `<text>` is presentation. This module
 * turns the layout the canvas already painted back into the words it painted, so `PageView` can
 * carry them in one `sr-only` region.
 *
 * The text is derived from `LayoutResult` alone — one layout engine, one answer:
 *   - a line's text is its runs joined by a space, because `LayoutRun.text` is a *word* and the
 *     inter-word gap is implied by `x`, never carried as a space character;
 *   - a frame's lines are grouped by `LayoutLine.paragraphIndex` (#438), and each group is one
 *     block: `paragraphIndex` is the layout's own paragraph identity, so the boundary is consumed,
 *     never inferred from spacing, indents or `endCursor`. Empty lines (an empty paragraph, or a
 *     band with no runs) contribute nothing and never split a paragraph;
 *   - frames are emitted in the chain's own order, not the layout's paint order: `LayoutResult.frames`
 *     is ordered by the page's object order (bottom to top), while a linked chain runs head → tail
 *     through `prevFrameId`/`nextFrameId`. The walk below starts at each chain head found on the
 *     page and follows `nextFrameId`;
 *   - a frame whose `endCursor` is not `null` left text unplaced, and the frame that resumes it
 *     continues the *same* paragraph, so a paragraph split across linked frames is one block in
 *     both senses: the same `paragraphIndex` joins the open block, and the predecessor's non-null
 *     `endCursor` is what authorises the join. A continuation frame that moves on to a later
 *     paragraph opens a block of its own — that is a real paragraph boundary, not a frame
 *     boundary;
 *   - a hidden (`visible: false`) frame is not painted, so its text is not announced;
 *   - table cell text is announced too, and only from `LayoutResult.tables`: the engine already
 *     emits a table's cells in row-major order, column order within a row, with empty cells absent,
 *     so the block is those cells joined by a space. Every non-empty cell is announced — a cell a
 *     text frame also spells reads twice rather than being dropped, because an omission is the
 *     failure this region exists to prevent;
 *   - a page with no text frame and no table yields no blocks — the region is still rendered
 *     (present, empty).
 *
 * What this deliberately does **not** do: no `measureText`, no re-derivation from `widthPt`, no
 * reading of the story's own paragraphs, no cell wrapping of its own. Paragraph boundaries are a
 * `LayoutResult` fact (`LayoutLine.paragraphIndex`) and are read from there — see
 * `docs/LAYOUT_CONTRACT.md` §4.
 */
import type { Page, PageObject, TextFrameObject } from "@opub/core";
import type { FrameLayout, LayoutResult, TableCellLayout, TableLayout } from "@opub/layout";

/** The words of one paragraph, as placed across one chain run of frames. */
export interface FrameTextBlock {
  readonly kind: "frame";
  /** The frame the block starts in; the block's `data-frame-id`. */
  readonly frameId: string;
  /** `LayoutLine.paragraphIndex` of the paragraph this block reads (#438). */
  readonly paragraphIndex: number;
  /**
   * A stable React key: `paragraphIndex` alone is not unique on a page — a linked chain's tail can
   * carry a paragraph the head did not, and two unlinked frames share story paragraph 0.
   */
  readonly key: string;
  /** The block's words, lines joined by a space. Never empty. */
  readonly text: string;
}

/** One table's cell text, in row-major order. */
export interface TableTextBlock {
  readonly kind: "table";
  /** The table the block belongs to; a stable React key and the block's `data-table-id`. */
  readonly tableId: string;
  /** The table's cells, row-major, joined by a space. Never empty. */
  readonly text: string;
}

/** One readable block of a page: the words of one paragraph of a frame chain run, or of a table. */
export type PageTextBlock = FrameTextBlock | TableTextBlock;

/** The text of one laid-out line: its word runs joined by a space. Empty for an empty line. */
export function lineText(line: FrameLayout["lines"][number]): string {
  return line.runs
    .map((run) => run.text)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * One paragraph of a frame's placed lines.
 *
 * `lines` are a contiguous run of a frame's lines that all carry the same `paragraphIndex`; the
 * engine emits a frame's lines in reading order, so that run is exactly the paragraph's place in
 * this frame.
 */
export interface FrameParagraph {
  readonly paragraphIndex: number;
  readonly text: string;
}

/**
 * Splits one frame's lines into its paragraphs, in reading order.
 *
 * Grouping is by `LayoutLine.paragraphIndex` and nothing else: the layout already decided where
 * paragraphs begin, and re-deriving that from geometry here would be a second measurement of the
 * one thing `@opub/layout` owns. Empty lines are dropped inside a paragraph, so an empty paragraph
 * yields no block at all.
 */
export function frameParagraphs(layout: FrameLayout): readonly FrameParagraph[] {
  const paragraphs: { paragraphIndex: number; texts: string[] }[] = [];
  for (const line of layout.lines) {
    const text = lineText(line);
    if (text === "") continue;
    const last = paragraphs.at(-1);
    if (last !== undefined && last.paragraphIndex === line.paragraphIndex) {
      last.texts.push(text);
    } else {
      paragraphs.push({ paragraphIndex: line.paragraphIndex, texts: [text] });
    }
  }
  return paragraphs.map((paragraph) => ({
    paragraphIndex: paragraph.paragraphIndex,
    text: paragraph.texts.join(" "),
  }));
}

/**
 * The text of one frame: its paragraphs joined by a space.
 *
 * Kept for callers that want a frame's words without the block structure; the region itself uses
 * {@link frameParagraphs} so each paragraph is announced separately.
 */
export function frameText(layout: FrameLayout): string {
  return frameParagraphs(layout)
    .map((paragraph) => paragraph.text)
    .join(" ");
}

/**
 * The text of one laid-out cell: its runs joined by a space. A cell is one run of the authored
 * string and keeps its inter-word spaces, so the join only matters if the engine ever splits one.
 */
export function cellLayoutText(cell: TableCellLayout): string {
  return cell.runs
    .map((run) => run.text)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * A table's announced text: its cells joined by a space, in the engine's own order.
 *
 * `LayoutResult.tables[*].cells` is already row-major, column order within a row, and already lacks
 * the empty and span-covered cells — so this walks it in place instead of re-sorting a grid, and
 * never re-measures or re-wraps a cell.
 */
export function tableLayoutText(table: TableLayout): string {
  return table.cells
    .map(cellLayoutText)
    .filter((text) => text !== "")
    .join(" ");
}

/** Every text frame on `page`, descending into groups — the same walk the layout engine makes. */
export function textFramesOnPage(page: Page): ReadonlyMap<string, TextFrameObject> {
  const frames = new Map<string, TextFrameObject>();
  const walk = (objects: readonly PageObject[]): void => {
    for (const object of objects) {
      if (object.type === "text") frames.set(object.id, object);
      else if (object.type === "group") walk(object.children);
    }
  };
  walk(page.objects);
  return frames;
}

/**
 * The page's readable blocks, in reading order.
 *
 * `layout.frames` is filtered to this page and re-ordered by the document's own chain links, which
 * are the order the engine placed the text in; frames the page's object tree does not name (a
 * master-page frame) cannot be chained and keep their layout position.
 */
export function pageTextBlocks(
  layout: LayoutResult,
  page: Page,
  pageIndex: number,
): readonly PageTextBlock[] {
  const frames = textFramesOnPage(page);
  const onPage = layout.frames.filter((frame) => frame.pageIndex === pageIndex);
  const byId = new Map(onPage.map((frame) => [frame.frameId, frame]));

  /** The frame on this page whose `nextFrameId` names `frameId`, if any. */
  const predecessorOf = (frameId: string): FrameLayout | undefined => {
    for (const [id, frame] of frames) {
      if (frame.nextFrameId === frameId) {
        const predecessor = byId.get(id);
        if (predecessor !== undefined) return predecessor;
      }
    }
    return undefined;
  };

  /** The next frame of the chain that is also on this page. */
  const successorOf = (frame: FrameLayout): FrameLayout | undefined => {
    const nextId = frames.get(frame.frameId)?.nextFrameId ?? null;
    return nextId === null ? undefined : byId.get(nextId);
  };

  const hidden = (frame: FrameLayout): boolean => frames.get(frame.frameId)?.visible === false;

  const frameBlocks: FrameTextBlock[] = [];
  const visited = new Set<string>();
  /** Index of the block still open for continuation, or -1; and the frame that last fed it. */
  let openIndex = -1;
  let openLastFrameId: string | null = null;

  /** Walks `start`'s chain forward on this page, appending each frame's paragraphs as blocks. */
  const emitChainFrom = (start: FrameLayout): void => {
    let current: FrameLayout | undefined = start;
    while (current !== undefined && !visited.has(current.frameId)) {
      visited.add(current.frameId);
      if (!hidden(current)) {
        // `endCursor` set on the predecessor means this frame's first paragraph is a continuation
        // of the block still open from it, so the group joins that block instead of opening one.
        const continues = openIndex >= 0 && openLastFrameId === predecessorFrameId(current);
        for (const paragraph of frameParagraphs(current)) {
          const previous = frameBlocks[openIndex];
          // Same paragraph *and* a linked continuation: one block, however many frames it spans.
          if (
            continues &&
            previous !== undefined &&
            previous.paragraphIndex === paragraph.paragraphIndex
          ) {
            frameBlocks[openIndex] = {
              kind: "frame",
              frameId: previous.frameId,
              paragraphIndex: previous.paragraphIndex,
              key: previous.key,
              text: `${previous.text} ${paragraph.text}`,
            };
          } else {
            frameBlocks.push({
              kind: "frame",
              frameId: current.frameId,
              paragraphIndex: paragraph.paragraphIndex,
              key: `frame-${current.frameId}-p${String(paragraph.paragraphIndex)}`,
              text: paragraph.text,
            });
            openIndex = frameBlocks.length - 1;
          }
          openLastFrameId = current.frameId;
        }
        // A frame that ended its story closes the block: whatever follows starts a new paragraph.
        if (current.endCursor === null) {
          openIndex = -1;
          openLastFrameId = null;
        }
      }
      current = successorOf(current);
    }
  };

  /** The id of the frame on this page whose `nextFrameId` names `frame.frameId`, if any. */
  const predecessorFrameId = (frame: FrameLayout): string | null =>
    predecessorOf(frame.frameId)?.frameId ?? null;

  // Start from chain heads (no predecessor on this page) in layout order, then sweep whatever is
  // left — a frame whose head is on another page, or a cycle the engine already rejects.
  for (const frame of onPage) {
    if (predecessorOf(frame.frameId) === undefined) emitChainFrom(frame);
  }
  for (const frame of onPage) {
    if (!visited.has(frame.frameId)) emitChainFrom(frame);
  }

  // Tables follow the frames, in layout order. Every non-empty cell is announced: a cell that a
  // frame happens to spell too reads twice, which is noise, while dropping it silently withholds
  // table data from the one reader who cannot see the grid. The region itself renders each block
  // once, which is the no-duplicate property that matters.
  const tableBlocks: TableTextBlock[] = [];
  for (const table of layout.tables) {
    if (table.pageIndex !== pageIndex) continue;
    const text = tableLayoutText(table);
    if (text !== "") tableBlocks.push({ kind: "table", tableId: table.tableId, text });
  }

  return [...frameBlocks, ...tableBlocks];
}
