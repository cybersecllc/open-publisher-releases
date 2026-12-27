import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { expandTokens, layoutDocument, type FrameLayout } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

/** Re-joins every run on every line with the inter-word spacing the contract implies. */
function frameText(frame: FrameLayout): string {
  return frame.lines.map((line) => line.runs.map((run) => run.text).join(" ")).join(" ");
}

const PAGE_SETUP = {
  widthPt: 400,
  heightPt: 400,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

/** A 3-page document whose master page carries a footer with both page tokens. */
function threePageDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "token-doc",
    title: "Tokens",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    styles: { paragraph: {}, character: {} },
    stories: {
      footer: {
        id: "footer",
        paragraphs: [{ id: "f1", runs: [{ text: "Page {{pageNumber}} of {{pageCount}}" }] }],
      },
      body: {
        id: "body",
        paragraphs: [{ id: "b1", runs: [{ text: "body" }] }],
      },
    },
    masterPages: {
      mp: {
        id: "mp",
        name: "Footer",
        objects: [
          { id: "m-foot", type: "text", x: 0, y: 360, width: 400, height: 30, storyId: "footer" },
        ],
      },
    },
    pages: [0, 1, 2].map((index) => ({
      id: `pg-${index}`,
      masterPageId: "mp",
      objects: [
        {
          id: `tf-${index}`,
          type: "text",
          x: 0,
          y: 0,
          width: 400,
          height: 100,
          storyId: "body",
        },
      ],
    })),
    assets: {},
  });
}

/** One page, one text frame with a configurable story and frame width. */
function oneFrameDoc(options: {
  stories: Record<string, { id: string; paragraphs: { id: string; runs: { text: string }[] }[] }>;
  frames: { id: string; storyId: string; width: number; height?: number }[];
  pages?: number;
}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "merge-doc",
    title: "Merge",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    styles: { paragraph: {}, character: {} },
    stories: options.stories,
    masterPages: {},
    pages: Array.from({ length: options.pages ?? 1 }, (_, pageIndex) => ({
      id: `pg-${pageIndex}`,
      objects: options.frames.map((frame) => ({
        id: options.pages === undefined ? frame.id : `${frame.id}-${pageIndex}`,
        type: "text" as const,
        x: 0,
        y: 0,
        width: frame.width,
        height: frame.height ?? 300,
        storyId: frame.storyId,
      })),
    })),
    assets: {},
  });
}

describe("expandTokens", () => {
  it("accepts whitespace inside the braces", () => {
    const result = expandTokens("Page {{ pageNumber }} of {{  pageCount  }}", {
      pageNumber: 2,
      pageCount: 7,
    });
    expect(result.text).toBe("Page 2 of 7");
    expect(result.warnings).toEqual([]);
  });

  it("substitutes record fields and leaves unknown fields literal", () => {
    const result = expandTokens("{{FirstName}} {{Unknown}} {{Unknown}}", {
      pageNumber: 1,
      pageCount: 3,
      record: { FirstName: "Ada" },
    });
    expect(result.text).toBe("Ada {{Unknown}} {{Unknown}}");
    expect(result.warnings).toEqual([
      { code: "unknown-merge-field", field: "Unknown", message: 'unknown merge field "Unknown"' },
    ]);
  });

  it("never lets a record field shadow a page token", () => {
    const result = expandTokens("{{pageNumber}}", {
      pageNumber: 4,
      pageCount: 4,
      record: { pageNumber: "shadow" },
    });
    expect(result.text).toBe("4");
  });

  it("ignores an empty token", () => {
    expect(expandTokens("a {{ }} b", { pageNumber: 1, pageCount: 1 })).toEqual({
      text: "a {{ }} b",
      warnings: [],
    });
  });

  /**
   * #149: the old pattern was `/\{\{\s*([^{}]*?)\s*\}\}/g`. Both `\s*` runs and the lazy body
   * backtrack over the same whitespace, so an unterminated `{{` followed by N spaces is O(N³):
   * measured 344 ms at N=1 000, 8.8 s at N=3 000 and 68 s at N=6 000. A merge value or a pasted
   * story is untrusted input, so the matcher must be linear in the text length.
   *
   * The budget is measured as the FASTEST of seven runs after one warm-up, not as a single wall-clock
   * sample: this file runs inside the parallel unit lane on a rig that also hosts the Windows and
   * desktop jobs, where a concurrent `workflow_dispatch` release rehearsal pushed one 4 000-token
   * sample from ~0.09 ms to 65.3 ms and reddened a docs-only PR (2026-12-27, run 52080348859) — no
   * application code could have regressed. Contention can only ADD time, so the minimum of several
   * samples is the least-contended observation, and the ceilings below sit far enough above the
   * quiet reading (~0.02 ms and ~0.09 ms on an idle host) to survive a slow runner while staying
   * orders of magnitude below the pre-#149 cubic behaviour at the same sizes.
   */
  function fastestExpandMs(text: string): number {
    const context = { pageNumber: 1, pageCount: 1 };
    expandTokens(text, context); // warm-up: the first call pays regexp compile and JIT cost
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 7; run += 1) {
      const started = performance.now();
      expandTokens(text, context);
      fastest = Math.min(fastest, performance.now() - started);
    }
    return fastest;
  }

  it("stays linear on an unterminated token body", () => {
    const text = `{{${" ".repeat(10_000)}`;
    const result = expandTokens(text, { pageNumber: 1, pageCount: 1 });

    expect(result.text).toBe(text);
    expect(result.warnings).toEqual([]);
    expect(fastestExpandMs(text)).toBeLessThan(250);
  });

  it("stays linear when many tokens are unterminated", () => {
    const text = "{{a ".repeat(4_000);
    const result = expandTokens(text, { pageNumber: 1, pageCount: 1 });

    expect(result.text).toBe(text);
    expect(result.warnings).toEqual([]);
    expect(fastestExpandMs(text)).toBeLessThan(250);

    // Shape, not just an absolute: 16x the input must stay within a linear multiple of the smaller
    // run. The pre-#149 matcher grew ~cubically, so this is the assertion that actually describes
    // "linear"; the ceiling above only catches a pathological runner-independent stall.
    const large = "{{a ".repeat(64_000);
    expect(expandTokens(large, { pageNumber: 1, pageCount: 1 }).text).toBe(large);
    const smallMs = fastestExpandMs(text);
    const largeMs = fastestExpandMs(large);
    expect(largeMs).toBeLessThan(64 * smallMs + 5);
    expect(largeMs).toBeLessThan(1_000);
  });

  it("trims surrounding whitespace from a matched name without changing the token text", () => {
    expect(expandTokens("{{  pageNumber\t}}", { pageNumber: 7, pageCount: 9 })).toEqual({
      text: "7",
      warnings: [],
    });
    expect(
      expandTokens("{{ N a m e }}", { pageNumber: 1, pageCount: 1, record: { "N a m e": "x" } }),
    ).toEqual({
      text: "x",
      warnings: [],
    });
    expect(expandTokens("{{}}", { pageNumber: 1, pageCount: 1 })).toEqual({
      text: "{{}}",
      warnings: [],
    });
  });
});

describe("dynamic tokens in layoutDocument", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("expands pageNumber 1..N and pageCount N everywhere, including master-page footers", () => {
    const result = layoutDocument(threePageDoc(), registry);
    const footers = result.frames.filter((frame) => frame.frameId === "m-foot");

    expect(footers.map((frame) => frame.pageIndex)).toEqual([0, 1, 2]);
    expect(footers.map(frameText)).toEqual(["Page 1 of 3", "Page 2 of 3", "Page 3 of 3"]);
    expect(result.warnings).toEqual([]);
  });

  it("expands a spaced pageNumber token", () => {
    const doc = oneFrameDoc({
      stories: {
        s: {
          id: "s",
          paragraphs: [{ id: "p", runs: [{ text: "Page {{ pageNumber }} of {{ pageCount }}" }] }],
        },
      },
      frames: [{ id: "tf", storyId: "s", width: 300 }],
      pages: 2,
    });
    const result = layoutDocument(doc, registry);
    const secondPage = result.frames.filter((frame) => frame.pageIndex === 1);

    expect(secondPage.map(frameText)).toEqual(["Page 2 of 2"]);
  });

  it("reflows a 40-character merge value before measurement", () => {
    const doc = oneFrameDoc({
      stories: {
        s: { id: "s", paragraphs: [{ id: "p", runs: [{ text: "{{Name}}" }] }] },
      },
      frames: [{ id: "tf", storyId: "s", width: 60, height: 300 }],
    });

    const plain = layoutDocument(doc, registry);
    const merged = layoutDocument(doc, registry, { record: { Name: "W".repeat(40) } });

    expect(plain.frames).toHaveLength(1);
    expect(merged.frames).toHaveLength(1);
    expect((merged.frames[0] as FrameLayout).lines.length).toBeGreaterThan(
      (plain.frames[0] as FrameLayout).lines.length,
    );
  });

  it("keeps an unknown token visible and warns once across two frames", () => {
    const doc = oneFrameDoc({
      stories: {
        a: { id: "a", paragraphs: [{ id: "pa", runs: [{ text: "Dear {{Missing}}" }] }] },
        b: { id: "b", paragraphs: [{ id: "pb", runs: [{ text: "Sincerely {{Missing}}" }] }] },
      },
      frames: [
        { id: "tf-a", storyId: "a", width: 200 },
        { id: "tf-b", storyId: "b", width: 200 },
      ],
    });

    const result = layoutDocument(doc, registry);
    expect(result.frames.map(frameText)).toEqual(["Dear {{Missing}}", "Sincerely {{Missing}}"]);
    expect(result.warnings).toHaveLength(1);
    const [warning] = result.warnings;
    expect(warning?.code).toBe("unknown-merge-field");
    if (warning?.code !== "unknown-merge-field") throw new Error("expected a merge-field warning");
    expect(warning.field).toBe("Missing");
    expect(warning.frameId).toBe("tf-a");
  });

  it("uses the active mail-merge preview row when no record is passed", () => {
    const doc = parseDocument({
      ...threePageDoc(),
      mailMerge: {
        headers: ["FirstName"],
        rows: [{ FirstName: "Ada" }],
        activePreviewRowIndex: 0,
      },
    });
    // The 3-page fixture has no merge field, so add one to the body story.
    const withToken = parseDocument({
      ...doc,
      stories: {
        ...doc.stories,
        body: {
          id: "body",
          paragraphs: [{ id: "b1", runs: [{ text: "{{FirstName}}" }] }],
        },
      },
    });

    const result = layoutDocument(withToken, registry);
    const bodies = result.frames.filter((frame) => frame.frameId !== "m-foot");
    expect(bodies.map(frameText)).toEqual(["Ada", "Ada", "Ada"]);
    expect(result.warnings).toEqual([]);
  });

  it("is deterministic across repeated layouts", () => {
    const doc = threePageDoc();
    expect(JSON.stringify(layoutDocument(doc, registry))).toBe(
      JSON.stringify(layoutDocument(doc, registry)),
    );
  });
});
