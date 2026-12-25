/**
 * Export page budget for all-records mail merge (#235).
 *
 * `mergedPageBudget` is the gate the export dialog runs before it renders anything, so the cap
 * belongs here: it multiplies records by pages, refuses a total over the budget with a sentence
 * that names the From/To range selector, and `runMergeExport` refuses on the same gate before it
 * expands a single record.
 */
import { describe, expect, it } from "vitest";

import type { CsvTable, Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import {
  MAX_MERGE_PAGES,
  mergedPageBudget,
  runMergeExport,
} from "../../apps/web/src/mailmerge/mergeExport.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const TABLE: CsvTable = {
  headers: ["Name"],
  rows: Array.from({ length: 1_001 }, (_, index) => ({ Name: `Record ${index + 1}` })),
};

function twoPageDocument(): Document {
  return createStarterDocument({ pageCount: 2, title: "Budget" });
}

describe("mergedPageBudget caps", () => {
  it("documents the total-page budget", () => {
    expect(MAX_MERGE_PAGES).toBe(2_000);
  });

  it("allows a total exactly at the budget", () => {
    expect(mergedPageBudget(1_000, 2)).toEqual({
      recordCount: 1_000,
      pagesPerRecord: 2,
      totalPages: 2_000,
    });
  });

  it("refuses a total over the budget and points at the record range", () => {
    expect(() => mergedPageBudget(1_001, 2)).toThrow(/2,000/);
    expect(() => mergedPageBudget(1_001, 2)).toThrow(/From/);
    expect(() => mergedPageBudget(1_001, 2)).toThrow(/To/);
    // A single record whose document is itself over budget is refused too.
    expect(() => mergedPageBudget(1, MAX_MERGE_PAGES + 1)).toThrow(/2,000/);
  });

  it("still rejects an empty table or a page-less document first", () => {
    expect(() => mergedPageBudget(0, 2)).toThrow(/no records/);
    expect(() => mergedPageBudget(2, 0)).toThrow(/no pages/);
  });

  it("runMergeExport refuses an over-budget range before rendering a record", async () => {
    const document = twoPageDocument();
    await expect(
      runMergeExport({
        document,
        table: TABLE,
        registry: null as unknown as FontRegistry,
        kind: "pdf",
        loadFont: () => Promise.reject(new Error("the budget must refuse before any font load")),
      }),
    ).rejects.toThrow(/2,000/);
  });
});
