/**
 * Master-panel enable rules (#219).
 *
 * The panel disables Delete while any page assigns the master, and explains why in plain English.
 * That rule has two halves: which pages use a master (derived from the document) and how that turns
 * into button state plus a reason string. Both are pure functions, so this test pins them without a
 * browser — a wrong rule here would show up as a disabled button a user cannot understand, or worse,
 * as a delete that the command engine silently refuses. The Playwright proof of the same behaviour
 * is `tests/e2e/master-panel-controls.spec.ts`.
 */
import { DocumentSchema, type Document } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  deleteBlockedReason,
  masterPageEntries,
  pagesUsingMaster,
  usageSummary,
} from "../../apps/web/src/masters/masterPages.js";

/**
 * Five pages and two masters: `mp-used` is named by pages 1 and 4, `mp-free` by none. Four pages
 * would also exercise the `(+n)` overflow, so `usageSummary` gets a separate case below.
 */
function buildDocument(): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "master-enable-rules",
    title: "Master panel enable rules",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    },
    stories: {},
    masterPages: {
      "mp-used": { id: "mp-used", name: "Footer", objects: [] },
      "mp-free": { id: "mp-free", name: "Spare", objects: [] },
    },
    pages: [
      { id: "pg-0", masterPageId: "mp-used", objects: [] },
      { id: "pg-1", objects: [] },
      { id: "pg-2", objects: [] },
      { id: "pg-3", masterPageId: "mp-used", objects: [] },
      { id: "pg-4", objects: [] },
    ],
  });
}

/** The indices the panel feeds `deleteBlockedReason`, straight from the entry it renders. */
function pageIndicesOf(masterId: string): readonly number[] {
  const entry = masterPageEntries(buildDocument()).find((item) => item.id === masterId);
  if (entry === undefined) throw new Error(`no entry for ${masterId}`);
  return entry.pageIndices;
}

describe("delete enable rule", () => {
  it("is enabled (no reason) for a master no page assigns", () => {
    expect(pagesUsingMaster(buildDocument(), "mp-free")).toEqual([]);
    expect(deleteBlockedReason(pageIndicesOf("mp-free"))).toBeNull();
  });

  it("is disabled for a master a page assigns, and names that page", () => {
    // 0-based indices 0 and 3 are pages 1 and 4 to a reader.
    expect(pagesUsingMaster(buildDocument(), "mp-used")).toEqual([0, 3]);
    expect(deleteBlockedReason(pageIndicesOf("mp-used"))).toBe(
      "In use on pages 1, 4: clear it there first.",
    );
  });

  it("uses the singular when exactly one page assigns the master", () => {
    expect(deleteBlockedReason([0])).toBe("In use on page 1: clear it there first.");
  });

  it("collapses a long page list so the rail stays one line", () => {
    expect(deleteBlockedReason([0, 1, 2, 3])).toBe(
      "In use on pages 1, 2, 3 (+1): clear it there first.",
    );
  });
});

describe("usage summary", () => {
  it("says Not assigned for a master no page uses", () => {
    expect(usageSummary(pageIndicesOf("mp-free"))).toBe("Not assigned");
  });

  it("lists up to three one-based page numbers, then counts the rest", () => {
    expect(usageSummary([0])).toBe("Pages 1");
    expect(usageSummary([0, 3])).toBe("Pages 1, 4");
    expect(usageSummary([0, 1, 2])).toBe("Pages 1, 2, 3");
    expect(usageSummary([0, 1, 2, 3])).toBe("Pages 1, 2, 3 (+1)");
  });
});
