/**
 * Pure master-page view helpers (#34 UI slice).
 *
 * These are the functions the Master Pages panel and the page-number inspector render from, so the
 * tests build documents the way the schema does and assert the derived values — including the
 * token resolution, which must match the paginator (`expandTokens`) rather than re-implement it.
 */
import { DocumentSchema, type Document } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  masterForPage,
  masterPageEntries,
  masterTokenUsage,
  nextMasterName,
  NO_TOKENS,
  pageNumberReport,
  pageTokensIn,
  pagesUsingMaster,
  resolveStoryTokens,
  storyText,
  textFramesIn,
  tokenLabels,
  tokenSummary,
  unassignedTokenMasters,
  unassignedTokenWarning,
} from "../../apps/web/src/masters/masterPages.js";

const PAGE_SETUP = {
  widthPt: 400,
  heightPt: 400,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
};

/**
 * Four pages and three masters:
 *
 *   - `mp-foot` (Footer) is assigned to pages 1 and 2 and its frame carries both page tokens;
 *   - `mp-water` (Watermark, `watermark: true`) is assigned to page 4 and has no tokens;
 *   - `mp-orphan` (Orphan footer) is assigned nowhere and carries its tokens in a nested group.
 */
function buildDocument(): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "master-ui-doc",
    title: "Master pages UI",
    pageSetup: PAGE_SETUP,
    stories: {
      footer: {
        id: "footer",
        paragraphs: [{ id: "f1", runs: [{ text: "Page {{pageNumber}} of {{pageCount}}" }] }],
      },
      plain: {
        id: "plain",
        paragraphs: [{ id: "p1", runs: [{ text: "No tokens here" }] }],
      },
      split: {
        id: "split",
        paragraphs: [
          { id: "s1", runs: [{ text: "{{ pageNumber }}" }] },
          { id: "s2", runs: [{ text: "{{pageCount}} / {{mergeField}}" }] },
        ],
      },
    },
    masterPages: {
      "mp-foot": {
        id: "mp-foot",
        name: "Footer",
        objects: [
          {
            id: "frame-foot",
            type: "text",
            x: 0,
            y: 0,
            width: 100,
            height: 20,
            storyId: "footer",
          },
          {
            id: "shape-foot",
            type: "shape",
            shapeKind: "rect",
            x: 0,
            y: 30,
            width: 10,
            height: 10,
            fillColor: "#000000",
            strokeColor: null,
            strokeWidthPt: 0,
          },
        ],
      },
      "mp-water": {
        id: "mp-water",
        name: "Watermark",
        watermark: true,
        objects: [
          {
            id: "frame-water",
            type: "text",
            x: 0,
            y: 0,
            width: 100,
            height: 20,
            storyId: "plain",
          },
        ],
      },
      "mp-orphan": {
        id: "mp-orphan",
        name: "Orphan footer",
        objects: [
          {
            id: "group-orphan",
            type: "group",
            x: 0,
            y: 0,
            width: 100,
            height: 40,
            children: [
              {
                id: "frame-orphan",
                type: "text",
                x: 0,
                y: 0,
                width: 100,
                height: 20,
                storyId: "split",
              },
            ],
          },
        ],
      },
    },
    pages: [
      { id: "pg-0", masterPageId: "mp-foot", objects: [] },
      { id: "pg-1", masterPageId: "mp-foot", objects: [] },
      { id: "pg-2", objects: [] },
      { id: "pg-3", masterPageId: "mp-water", objects: [] },
    ],
  });
}

describe("pageTokensIn", () => {
  it("finds the reserved page tokens, with or without inner whitespace", () => {
    expect(pageTokensIn("Page {{pageNumber}} of {{pageCount}}")).toEqual({
      pageNumber: true,
      pageCount: true,
    });
    expect(pageTokensIn("{{ pageNumber }}")).toEqual({ pageNumber: true, pageCount: false });
  });

  it("ignores merge fields and text without tokens", () => {
    expect(pageTokensIn("Hello {{firstName}}")).toEqual({ pageNumber: false, pageCount: false });
    expect(pageTokensIn("plain footer")).toEqual({ pageNumber: false, pageCount: false });
  });

  it("matches the layout engine on nested braces and ignores unbalanced ones", () => {
    // The engine's pattern is not brace-aware of nesting: it finds the inner `{{pageNumber}}`.
    expect(pageTokensIn("{{{{pageNumber}}}}").pageNumber).toBe(true);
    expect(pageTokensIn("{{pageNumber").pageNumber).toBe(false);
  });
});

describe("frame and story inspection", () => {
  it("collects text frames through nested groups in document order", () => {
    const document = buildDocument();
    const ids = textFramesIn(document.masterPages["mp-orphan"]!.objects).map((frame) => frame.id);
    expect(ids).toEqual(["frame-orphan"]);
  });

  it("joins a story's paragraphs and runs into the authored text", () => {
    const document = buildDocument();
    expect(storyText(document.stories["split"])).toBe(
      "{{ pageNumber }}\n{{pageCount}} / {{mergeField}}",
    );
    expect(storyText(undefined)).toBe("");
  });
});

describe("masterForPage and pagesUsingMaster", () => {
  it("returns the page's master, or null for none and for a dangling id", () => {
    const document = buildDocument();
    expect(masterForPage(document, 0)?.name).toBe("Footer");
    expect(masterForPage(document, 2)).toBeNull();
    expect(masterForPage(document, 99)).toBeNull();

    const dangling = { ...document, pages: [{ ...document.pages[2]!, masterPageId: "ghost" }] };
    expect(masterForPage(dangling, 0)).toBeNull();
  });

  it("lists every page that names a master, in document order", () => {
    const document = buildDocument();
    expect(pagesUsingMaster(document, "mp-foot")).toEqual([0, 1]);
    expect(pagesUsingMaster(document, "mp-water")).toEqual([3]);
    expect(pagesUsingMaster(document, "mp-orphan")).toEqual([]);
  });
});

describe("masterTokenUsage", () => {
  it("reports both tokens and the carrying frame", () => {
    const document = buildDocument();
    expect(masterTokenUsage(document, document.masterPages["mp-foot"]!)).toEqual({
      usesPageNumber: true,
      usesPageCount: true,
      frameIds: ["frame-foot"],
    });
  });

  it("is empty for a master whose text has no page tokens", () => {
    const document = buildDocument();
    expect(masterTokenUsage(document, document.masterPages["mp-water"]!)).toEqual(NO_TOKENS);
  });

  it("finds frame ids inside groups", () => {
    const document = buildDocument();
    expect(masterTokenUsage(document, document.masterPages["mp-orphan"]!).frameIds).toEqual([
      "frame-orphan",
    ]);
  });
});

describe("masterPageEntries", () => {
  it("describes every master with its usage, watermark flag and object count", () => {
    const entries = masterPageEntries(buildDocument());
    expect(entries.map((entry) => entry.name)).toEqual(["Footer", "Watermark", "Orphan footer"]);
    expect(entries.map((entry) => entry.watermark)).toEqual([false, true, false]);
    expect(entries.map((entry) => entry.objectCount)).toEqual([2, 1, 1]);

    const footer = entries[0]!;
    expect(footer.pageIndices).toEqual([0, 1]);
    expect(footer.pageIds).toEqual(["pg-0", "pg-1"]);
    expect(footer.tokens.usesPageNumber).toBe(true);
    expect(tokenLabels(footer.tokens)).toEqual(["{{pageNumber}}", "{{pageCount}}"]);
    expect(tokenSummary(footer.tokens)).toBe("{{pageNumber}} of {{pageCount}}");
  });

  it("treats a missing watermark flag as false and a lone token as itself", () => {
    const entries = masterPageEntries(buildDocument());
    const orphan = entries[2]!;
    expect(orphan.watermark).toBe(false);
    expect(tokenSummary(orphan.tokens)).toBe("{{pageNumber}} of {{pageCount}}");
    expect(tokenSummary(NO_TOKENS)).toBe("none");
  });
});

describe("unassigned token masters", () => {
  it("warns only about masters that use page tokens and are assigned nowhere", () => {
    const document = buildDocument();
    const orphans = unassignedTokenMasters(document);
    expect(orphans.map((entry) => entry.id)).toEqual(["mp-orphan"]);
    expect(unassignedTokenWarning(orphans[0]!)).toBe(
      "Master “Orphan footer” uses {{pageNumber}} / {{pageCount}} but is not assigned to any page.",
    );
  });

  it("stops warning once the master is assigned", () => {
    const document = buildDocument();
    const assigned: Document = {
      ...document,
      pages: document.pages.map((page, index) =>
        index === 2 ? { ...page, masterPageId: "mp-orphan" } : page,
      ),
    };
    expect(unassignedTokenMasters(assigned)).toEqual([]);
  });
});

describe("resolveStoryTokens", () => {
  it("expands page tokens per paragraph and leaves unknown merge fields literal", () => {
    const document = buildDocument();
    expect(resolveStoryTokens(document.stories["split"], { pageNumber: 2, pageCount: 9 })).toBe(
      "2\n9 / {{mergeField}}",
    );
  });

  it("returns an empty string for a missing story", () => {
    expect(resolveStoryTokens(undefined, { pageNumber: 1, pageCount: 1 })).toBe("");
  });
});

describe("pageNumberReport", () => {
  it("resolves the active page and previews each token frame", () => {
    const report = pageNumberReport(buildDocument(), 1);
    expect(report).toMatchObject({
      pageNumber: 2,
      pageCount: 4,
      masterId: "mp-foot",
      masterName: "Footer",
    });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({
      frameId: "frame-foot",
      storyId: "footer",
      template: "Page {{pageNumber}} of {{pageCount}}",
      resolved: "Page 2 of 4",
    });
    expect(report.warnings).toEqual([
      "Master “Orphan footer” uses {{pageNumber}} / {{pageCount}} but is not assigned to any page.",
    ]);
  });

  it("has no rows when the page has no master but still reports document warnings", () => {
    const report = pageNumberReport(buildDocument(), 2);
    expect(report.masterId).toBeNull();
    expect(report.masterName).toBeNull();
    expect(report.rows).toEqual([]);
    expect(report.warnings).toHaveLength(1);
  });

  it("has no rows when the master's text carries no page tokens", () => {
    const report = pageNumberReport(buildDocument(), 3);
    expect(report.masterName).toBe("Watermark");
    expect(report.rows).toEqual([]);
  });
});

describe("nextMasterName", () => {
  it("starts at Master 1 when no master carries that name", () => {
    expect(nextMasterName(buildDocument())).toBe("Master 1");
  });

  it("skips every name already taken", () => {
    const document = buildDocument();
    document.masterPages["mp-one"] = { id: "mp-one", name: "Master 1", objects: [] };
    document.masterPages["mp-two"] = { id: "mp-two", name: "Master 2", objects: [] };
    expect(nextMasterName(document)).toBe("Master 3");
  });
});
