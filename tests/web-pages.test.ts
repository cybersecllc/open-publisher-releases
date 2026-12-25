/**
 * Unit tests for the page model behind the Pages rail and the spread view (#49).
 *
 * Two kinds of truth are covered without a DOM:
 *
 * - the pairing geometry (`state/pageLayout.ts`): with facing pages, page 1 stands alone on the
 *   right and 2–3, 4–5 … share a row, which also decides where the inside margin sits;
 * - the editor's page commands (`documentStore`): duplicate really copies a page and its guides with
 *   fresh ids, delete keeps at least one page, and reorder moves the page without losing the active
 *   page's identity.
 */
import { beforeEach, describe, expect, it } from "vitest";

import type { Document } from "@opub/core";

import { createBlankDocument } from "../apps/web/src/state/newDocument.js";
import {
  PAGE_GAP_PT,
  pagePosition,
  pageRowCount,
  pageSides,
  stackSizePt,
} from "../apps/web/src/state/pageLayout.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { useDocumentStore } from "../apps/web/src/state/documentStore.js";

const LETTER_WIDTH = 612;
const LETTER_HEIGHT = 792;

function spreadDocument(pageCount: number): Document {
  const document = createBlankDocument({ pageCount });
  return {
    ...document,
    pageSetup: { ...document.pageSetup, facingPages: true },
  };
}

describe("page pairing on the pasteboard", () => {
  it("puts page 1 alone on the right and pairs 2–3, 4–5 on shared rows", () => {
    const document = spreadDocument(5);

    const positions = document.pages.map((_, index) => pagePosition(document, index));

    // [1] on its own row, right-hand column.
    expect(positions[0]).toMatchObject({
      index: 0,
      row: 0,
      column: "right",
      leftPt: LETTER_WIDTH + PAGE_GAP_PT,
      topPt: 0,
    });
    // [2,3] share row 1, verso on the left and recto on the right.
    expect(positions[1]).toMatchObject({ row: 1, column: "left", leftPt: 0 });
    expect(positions[2]).toMatchObject({
      row: 1,
      column: "right",
      leftPt: LETTER_WIDTH + PAGE_GAP_PT,
    });
    expect(positions[1]!.topPt).toBe(positions[2]!.topPt);
    expect(positions[1]!.topPt).toBe(LETTER_HEIGHT + PAGE_GAP_PT);
    // [4,5] share row 2.
    expect(positions[3]).toMatchObject({ row: 2, column: "left", leftPt: 0 });
    expect(positions[4]).toMatchObject({
      row: 2,
      column: "right",
      leftPt: LETTER_WIDTH + PAGE_GAP_PT,
    });
    expect(positions[3]!.topPt).toBe(positions[4]!.topPt);
    expect(positions[3]!.topPt).toBe(2 * (LETTER_HEIGHT + PAGE_GAP_PT));
  });

  it("counts one row for a lone page and two columns only when facing", () => {
    expect(pageRowCount(spreadDocument(1))).toBe(1);
    expect(pageRowCount(spreadDocument(2))).toBe(2);
    expect(pageRowCount(spreadDocument(5))).toBe(3);
    expect(pageRowCount(createBlankDocument({ pageCount: 5 }))).toBe(5);

    const spread = stackSizePt(spreadDocument(5));
    expect(spread.widthPt).toBe(2 * LETTER_WIDTH + PAGE_GAP_PT);
    expect(spread.heightPt).toBe(3 * LETTER_HEIGHT + 2 * PAGE_GAP_PT);

    const single = stackSizePt(createBlankDocument({ pageCount: 3 }));
    expect(single.widthPt).toBe(LETTER_WIDTH);
    expect(single.heightPt).toBe(3 * LETTER_HEIGHT + 2 * PAGE_GAP_PT);
  });

  it("mirrors the inside margin onto the spine", () => {
    const base = createBlankDocument({ pageCount: 5 });
    const document: Document = {
      ...base,
      pageSetup: {
        ...base.pageSetup,
        facingPages: true,
        margins: { top: 54, bottom: 54, inside: 36, outside: 90 },
      },
    };

    // Page 1 (recto) has the spine on its left; page 2 (verso) on its right; page 3 is a recto again.
    expect(pageSides(document, 0)).toEqual({ left: 36, right: 90 });
    expect(pageSides(document, 1)).toEqual({ left: 90, right: 36 });
    expect(pageSides(document, 2)).toEqual({ left: 36, right: 90 });
    expect(pageSides(document, 3)).toEqual({ left: 90, right: 36 });

    // Without facing pages every page is a recto: the same margins, no mirroring.
    const single = createBlankDocument({ pageCount: 2 });
    expect(pageSides(single, 0)).toEqual({ left: 54, right: 54 });
    expect(pageSides(single, 1)).toEqual({ left: 54, right: 54 });
  });
});

describe("editor page commands", () => {
  beforeEach(() => {
    useDocumentStore.getState().setDocument(createStarterDocument({ pageCount: 3 }));
  });

  it("duplicates the active page with fresh page, object and guide ids", () => {
    const store = useDocumentStore.getState();
    store.addGuide("x", 90);
    const before = useDocumentStore.getState().document;
    const source = before.pages[0]!;

    useDocumentStore.getState().duplicatePage(0);
    const after = useDocumentStore.getState().document;

    expect(after.pages).toHaveLength(4);
    const copy = after.pages[1]!;
    expect(copy.id).not.toBe(source.id);
    expect(new Set(after.pages.map((page) => page.id)).size).toBe(after.pages.length);
    expect(copy.objects.map((object) => object.id)).not.toEqual(
      source.objects.map((object) => object.id),
    );
    expect(copy.guides).toHaveLength(source.guides.length);
    expect(copy.guides.map((guide) => guide.id)).not.toEqual(
      source.guides.map((guide) => guide.id),
    );
    expect(copy.guides.at(-1)!.positionPt).toBe(90);
    // The copy is selected, directly after its source.
    expect(useDocumentStore.getState().activePageIndex).toBe(1);
  });

  it("deletes a page but never the last one", () => {
    useDocumentStore.getState().deletePage(1);
    expect(useDocumentStore.getState().document.pages).toHaveLength(2);
    useDocumentStore.getState().deletePage(0);
    expect(useDocumentStore.getState().document.pages).toHaveLength(1);
    useDocumentStore.getState().deletePage(0);
    expect(useDocumentStore.getState().document.pages).toHaveLength(1);
  });

  it("reorders pages and keeps the same page active", () => {
    const ids = useDocumentStore.getState().document.pages.map((page) => page.id);
    useDocumentStore.getState().setActivePage(0);

    useDocumentStore.getState().reorderPage(0, 2);

    const { document, activePageIndex } = useDocumentStore.getState();
    expect(document.pages.map((page) => page.id)).toEqual([ids[1], ids[2], ids[0]]);
    expect(document.pages[activePageIndex]!.id).toBe(ids[0]);
  });

  it("clamps guide positions to the page and removes guides", () => {
    const store = useDocumentStore.getState();
    store.addGuide("x", 10_000);
    store.addGuide("y", -40);

    let guides = useDocumentStore.getState().document.pages[0]!.guides;
    expect(guides).toHaveLength(3);
    expect(guides[1]!.positionPt).toBe(LETTER_WIDTH);
    expect(guides[2]!.positionPt).toBe(0);

    const guideId = guides[0]!.id;
    useDocumentStore.getState().setGuidePosition(guideId, 200);
    guides = useDocumentStore.getState().document.pages[0]!.guides;
    expect(guides.find((guide) => guide.id === guideId)!.positionPt).toBe(200);
    useDocumentStore.getState().removeGuide(guideId);
    guides = useDocumentStore.getState().document.pages[0]!.guides;
    expect(guides.map((guide) => guide.id)).not.toContain(guideId);
    expect(guides).toHaveLength(2);
  });

  it("toggles facing pages as an undoable document change", () => {
    expect(useDocumentStore.getState().document.pageSetup.facingPages).toBe(false);

    useDocumentStore.getState().setFacingPages(true);
    expect(useDocumentStore.getState().document.pageSetup.facingPages).toBe(true);

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.pageSetup.facingPages).toBe(false);
  });
});
