/**
 * Unit tests for the pure picker helpers: the manifest must produce exactly nine rows, in order,
 * each with a name and a description, and custom templates must join the same list under the
 * Custom group without disturbing the built-ins.
 */
import { TEMPLATE_IDS, TEMPLATE_MANIFEST, createTemplate } from "@opub/templates";
import { describe, expect, it } from "vitest";

import {
  CUSTOM_TEMPLATE_GROUP_ID,
  customTemplateRow,
  groupTemplatePickerRows,
  mergedTemplatePickerRows,
  templatePickerRows,
} from "../../apps/web/src/templates/picker.js";
import {
  cloneDocument,
  instantiateTemplateDocument,
} from "../../apps/web/src/templates/preview.js";
import { documentFromBuiltinTemplate } from "../../apps/web/src/templates/commands.js";

describe("template picker rows", () => {
  it("mirrors the manifest in order, one row per built-in template", () => {
    const rows = templatePickerRows();
    expect(rows).toHaveLength(TEMPLATE_IDS.length);
    expect(rows.map((row) => row.id)).toEqual([...TEMPLATE_IDS]);
    expect(rows.map((row) => row.key)).toEqual(TEMPLATE_IDS.map((id) => `builtin:${id}`));
  });

  it("gives every row a name, a description and the manifest's page count", () => {
    for (const row of templatePickerRows()) {
      const entry = TEMPLATE_MANIFEST.find((candidate) => candidate.id === row.id);
      expect(entry).toBeDefined();
      expect(row.title.trim().length).toBeGreaterThan(0);
      expect(row.description.trim().length).toBeGreaterThan(0);
      expect(row.pageCount).toBe(entry?.pageCount);
      expect(row.source).toBe("builtin");
    }
  });

  it("puts saved templates in a Custom group after every built-in group", () => {
    const builtins = templatePickerRows();
    const custom = customTemplateRow({
      id: "tpl_saved",
      name: "My letterhead",
      description: "",
      pageCount: 2,
      savedAtIso: "2026-12-21T12:00:00.000Z",
    });
    expect(custom.groupId).toBe(CUSTOM_TEMPLATE_GROUP_ID);
    expect(custom.groupLabel).toBe("Custom");
    expect(custom.source).toBe("custom");
    // An empty description still produces readable copy for the card.
    expect(custom.description).toContain("2 pages");

    const groups = groupTemplatePickerRows(builtins, [custom]);
    expect(groups.at(-1)?.id).toBe(CUSTOM_TEMPLATE_GROUP_ID);
    expect(groups.slice(0, -1).every((group) => group.id !== CUSTOM_TEMPLATE_GROUP_ID)).toBe(true);

    const merged = mergedTemplatePickerRows(builtins, [custom]);
    expect(merged).toHaveLength(TEMPLATE_IDS.length + 1);
    expect(merged.at(-1)?.id).toBe("tpl_saved");
  });

  it("lays out one row per manifest family without merging blank Letter and A4", () => {
    const groups = groupTemplatePickerRows(templatePickerRows());
    const blank = groups.find((group) => group.id === "blank");
    expect(blank?.rows.map((row) => row.id)).toEqual([TEMPLATE_IDS[0], TEMPLATE_IDS[1]]);
    expect(groups.flatMap((group) => group.rows)).toHaveLength(TEMPLATE_IDS.length);
  });
});

describe("template document copies", () => {
  it("clones a template document without sharing state with the source", () => {
    const source = createTemplate(TEMPLATE_IDS[0] as (typeof TEMPLATE_IDS)[number]);
    const copy = cloneDocument(source);
    expect(copy).not.toBe(source);
    expect(copy.pages[0]).not.toBe(source.pages[0]);
    expect(copy).toEqual(source);

    // A preview-side edit to the copy must not reach the template document.
    const page = copy.pages[0];
    expect(page).toBeDefined();
    if (page !== undefined) (copy.pages[0] as { id: string }).id = "mutated";
    expect(source.pages[0]?.id).not.toBe("mutated");
  });

  it("instantiates a new document from a template with a fresh document id", () => {
    const template = createTemplate(TEMPLATE_IDS[0] as (typeof TEMPLATE_IDS)[number]);
    const created = instantiateTemplateDocument(template, "  My document  ");
    expect(created.id).not.toBe(template.id);
    expect(created.title).toBe("My document");
    expect(created.pages).toHaveLength(template.pages.length);

    const builtin = documentFromBuiltinTemplate(TEMPLATE_IDS[3] as (typeof TEMPLATE_IDS)[number]);
    expect(builtin.pages).toHaveLength(TEMPLATE_MANIFEST[3]?.pageCount ?? -1);
    expect(builtin.id).not.toBe(template.id);
  });
});
