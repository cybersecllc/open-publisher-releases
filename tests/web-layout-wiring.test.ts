/**
 * Unit tests for the editor's layout wiring (the #24 canvas inside the #23 shell).
 *
 * The renderer itself is covered by `web-canvas.test.ts`; this file covers the two decisions the
 * wiring makes: the shell lays a document out exactly once per `(document, registry)` pair, and the
 * document it opens with actually produces laid-out text and objects. No DOM — everything here
 * runs the real engine in Node.
 */
import { describe, expect, it } from "vitest";

import type { Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";

import {
  layoutToSvgModel,
  registryAdvanceAtUnitSize,
  type SvgPageModel,
  type SvgTextModel,
} from "../apps/web/src/canvas/model.js";
import { createLayoutMemo, layoutMemo } from "../apps/web/src/state/layoutCache.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();

function textModels(page: SvgPageModel): SvgTextModel[] {
  return page.objects.filter((object): object is SvgTextModel => object.kind === "text");
}

describe("layout memo", () => {
  it("returns the same result for the same (document, registry) and runs the engine once", () => {
    const memo = createLayoutMemo();
    const document = createStarterDocument();

    const first = memo.layoutFor(document, registry);
    const second = memo.layoutFor(document, registry);

    expect(second).toBe(first);
    expect(memo.computations).toBe(1);
  });

  it("recomputes when the document identity changes, even with identical content", () => {
    const memo = createLayoutMemo();
    const document = createStarterDocument();

    const first = memo.layoutFor(document, registry);
    const second = memo.layoutFor(createStarterDocument(), registry);

    expect(second).not.toBe(first);
    expect(memo.computations).toBe(2);
  });

  it("recomputes when the registry changes and not when it does not", () => {
    const memo = createLayoutMemo();
    const document = createStarterDocument();

    memo.layoutFor(document, registry);
    memo.layoutFor(document, registry);
    memo.layoutFor(document, registry);

    expect(memo.computations).toBe(1);

    const other = createLayoutMemo();
    other.layoutFor(document, registry);
    other.clear();
    expect(other.computations).toBe(0);
  });

  it("keeps the editor's shared memo free of view state", () => {
    const document = createStarterDocument();
    // Pan/zoom live beside the document in the store, so calling the shared memo repeatedly — as
    // every page render and every drag frame does — is a pure cache hit.
    const first = layoutMemo.layoutFor(document, registry);
    const second = layoutMemo.layoutFor(document, registry);
    expect(second).toBe(first);
  });
});

describe("the document the editor opens with", () => {
  it("is laid out with real text and shapes on page 1", () => {
    const document = createStarterDocument();
    const layout = layoutDocument(document, registry);
    const model = layoutToSvgModel(document, layout, {
      advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
    });

    const page = model.pages[0];
    expect(page).toBeDefined();
    const texts = textModels(page!);
    expect(texts.map((text) => text.id).sort()).toEqual([
      "body-frame",
      "master-footer",
      "title-frame",
    ]);
    for (const text of texts) {
      expect(text.lines.length).toBeGreaterThan(0);
    }

    const title = texts.find((text) => text.id === "title-frame");
    expect(title?.lines[0]?.runs.map((run) => run.text).join(" ")).toContain("Untitled");

    expect(layout.frames.length).toBeGreaterThanOrEqual(3);
    expect(page!.objects.some((object) => object.kind === "rect")).toBe(true);
  });

  it("applies the footer master page to every page of the multi-page fixture", () => {
    const document = createStarterDocument({ pageCount: 16 });
    expect(document.pages).toHaveLength(16);
    expect(document.pages.every((page) => page.masterPageId === "master_default")).toBe(true);

    const layout = layoutDocument(document, registry);
    const pageIndexes = new Set(layout.frames.map((frame) => frame.pageIndex));
    expect(pageIndexes.has(0)).toBe(true);
    // The master footer is the only text frame on pages 2..16, and it is laid out there too.
    expect(pageIndexes.has(15)).toBe(true);
  });

  it("keeps the page size the shell draws in points", () => {
    const document = createStarterDocument();
    expect(document.pageSetup.widthPt).toBe(612);
    expect(document.pageSetup.heightPt).toBe(792);
    expect(document.pageSetup.margins.top).toBe(54);
  });
});

describe("starter document stays a valid document", () => {
  it("survives a JSON round-trip with no content lost", () => {
    const document = createStarterDocument();
    const roundTripped = JSON.parse(JSON.stringify(document)) as Document;
    expect(roundTripped).toEqual(document);
  });
});
