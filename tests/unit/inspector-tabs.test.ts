/**
 * Inspector context tabs and header (issue #584).
 *
 * The tab set and the header text are derived from primitives only, so these are the assertions
 * that run without a browser: which context a selection maps to, which tabs exist there (Arrange
 * disappears when it would act on nothing), which tab survives a context switch, and that the
 * header shows a friendly label rather than a raw id — including while an inline text edit is open,
 * where it must never fall back to the "Select an object…" placeholder.
 */
import { describe, expect, it } from "vitest";

import {
  inspectorContextFor,
  inspectorHeaderLabel,
  inspectorTabsFor,
  resolveInspectorTab,
} from "../../apps/web/src/components/inspectorTabs.js";
import type { InspectorContext } from "../../apps/web/src/components/inspectorTabs.js";

function tabIds(context: InspectorContext, hasSelection = true): string[] {
  return inspectorTabsFor(context, { hasSelection }).map((tab) => tab.id);
}

describe("inspectorContextFor", () => {
  it("prefers master-edit mode over any selection", () => {
    expect(
      inspectorContextFor({
        editingMaster: true,
        selectedCount: 3,
        hasTextEdit: true,
        primaryType: "text",
      }),
    ).toBe("master");
  });

  it("maps the single-selection types to their own context", () => {
    const base = { editingMaster: false, selectedCount: 1, hasTextEdit: false } as const;
    expect(inspectorContextFor({ ...base, primaryType: "text" })).toBe("text");
    expect(inspectorContextFor({ ...base, primaryType: "table" })).toBe("table");
    expect(inspectorContextFor({ ...base, primaryType: "shape" })).toBe("style");
    expect(inspectorContextFor({ ...base, primaryType: "image" })).toBe("style");
    expect(inspectorContextFor({ ...base, primaryType: "group" })).toBe("style");
  });

  it("treats a multi-selection as its own context", () => {
    expect(
      inspectorContextFor({
        editingMaster: false,
        selectedCount: 2,
        hasTextEdit: false,
        primaryType: null,
      }),
    ).toBe("multi");
  });

  it("opens the text context for a background inline edit, and empty otherwise", () => {
    const base = { editingMaster: false, selectedCount: 0, primaryType: null } as const;
    expect(inspectorContextFor({ ...base, hasTextEdit: true })).toBe("text");
    expect(inspectorContextFor({ ...base, hasTextEdit: false })).toBe("empty");
  });
});

describe("inspectorTabsFor", () => {
  it("groups each context into a short tab set", () => {
    expect(tabIds("empty")).toEqual(["page", "design"]);
    expect(tabIds("master")).toEqual(["master", "page", "design"]);
    expect(tabIds("text")).toEqual(["text", "frame", "arrange", "page", "design"]);
    expect(tabIds("table")).toEqual(["table", "arrange", "page", "design"]);
    expect(tabIds("style")).toEqual(["style", "arrange", "page", "design"]);
    expect(tabIds("multi")).toEqual(["arrange", "page", "design"]);
  });

  it("keeps Page and Design reachable in every context, object tabs first", () => {
    // Page size/setup and the named-style picker live on these two tabs. Offering them only with an
    // empty selection made both unreachable while an object was selected — the pre-tab Inspector did
    // not have that limitation, and the Playwright style picker spec caught it.
    for (const context of ["empty", "master", "text", "table", "style", "multi"] as const) {
      const ids = tabIds(context);
      expect(ids).toContain("page");
      expect(ids).toContain("design");
      expect(ids.slice(-2)).toEqual(["page", "design"]);
    }
  });

  it("opens on the object tab, never on the document tabs", () => {
    const tabs = inspectorTabsFor("text", { hasSelection: true });
    expect(resolveInspectorTab(tabs, null)).toBe("text");
  });

  it("drops Arrange while a text edit has no selection to act on", () => {
    expect(tabIds("text", true)).toEqual(["text", "frame", "arrange", "page", "design"]);
    expect(tabIds("text", false)).toEqual(["text", "frame", "page", "design"]);
  });
});

describe("resolveInspectorTab", () => {
  const textTabs = inspectorTabsFor("text", { hasSelection: true });

  it("keeps the active tab when the new context still has it", () => {
    expect(resolveInspectorTab(textTabs, "frame")).toBe("frame");
  });

  it("falls back to the context's first tab after a context switch", () => {
    expect(resolveInspectorTab(textTabs, "document")).toBe("text");
    expect(resolveInspectorTab(textTabs, null)).toBe("text");
  });
});

describe("inspectorHeaderLabel", () => {
  it("names the object with its friendly label, never an id", () => {
    const label = inspectorHeaderLabel({
      context: "table",
      objectLabel: "Table 3×3",
      selectedCount: 1,
    });
    expect(label).toBe("Table 3×3");
    expect(label).not.toMatch(/table_[0-9a-f]{8}/);
  });

  it("uses the edited frame's label while an inline edit is open", () => {
    expect(
      inspectorHeaderLabel({
        context: "text",
        objectLabel: "Text: “OCTOBER 12–14”",
        selectedCount: 0,
      }),
    ).toBe("Text: “OCTOBER 12–14”");
    expect(
      inspectorHeaderLabel({ context: "text", textEditLabel: "Text: “Hi”", selectedCount: 0 }),
    ).toBe("Text: “Hi”");
  });

  it("shows the placeholder only when nothing is selected or being edited", () => {
    expect(inspectorHeaderLabel({ context: "empty", selectedCount: 0 })).toBe(
      "Select an object to edit its properties.",
    );
  });

  it("names the master, and counts a multi-selection", () => {
    expect(
      inspectorHeaderLabel({ context: "master", masterName: "Letterhead", selectedCount: 0 }),
    ).toBe("Master: Letterhead");
    expect(inspectorHeaderLabel({ context: "multi", selectedCount: 4 })).toBe("Multiple selection");
  });
});
