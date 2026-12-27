/**
 * The gallery's pill contract (#587).
 *
 * The pills are a *view* of the one row list, not a second template list, so the assertions here
 * are about what a visitor sees: `All` leads with the featured designs and then still shows every
 * template exactly once, a family pill shows exactly the manifest families it names, `My Templates`
 * shows only saved cards, and a pill with nothing behind it produces no sections instead of an
 * empty grid (or an exception).
 */
import { TEMPLATE_IDS, TEMPLATE_MANIFEST } from "@opub/templates";
import { describe, expect, it } from "vitest";

import {
  FEATURED_TEMPLATE_IDS,
  TEMPLATE_CATEGORIES,
  featuredTemplateRows,
  isFeaturedTemplate,
  templateCategorySections,
  type TemplateCategoryId,
} from "../../apps/web/src/components/TemplatePicker.js";
import {
  CUSTOM_TEMPLATE_GROUP_ID,
  customTemplateRow,
  groupTemplatePickerRows,
  templatePickerRows,
  type TemplatePickerGroup,
  type TemplatePickerRow,
} from "../../apps/web/src/templates/picker.js";

const SAVED_TEMPLATE = {
  id: "tpl_saved",
  name: "My letterhead",
  description: "Saved from a document",
  pageCount: 1,
  savedAtIso: "2026-12-21T12:00:00.000Z",
};

/** The list the dialog actually groups: every built-in, plus one saved template under Custom. */
function galleryGroups(): TemplatePickerGroup[] {
  return groupTemplatePickerRows(templatePickerRows(), [customTemplateRow(SAVED_TEMPLATE)]);
}

function sectionsFor(category: TemplateCategoryId, groups = galleryGroups()) {
  return templateCategorySections(groups, category);
}

function rowsOf(sections: readonly TemplatePickerGroup[]): TemplatePickerRow[] {
  return sections.flatMap((section) => [...section.rows]);
}

function idsOf(sections: readonly TemplatePickerGroup[]): string[] {
  return rowsOf(sections).map((row) => row.id);
}

function familyIds(families: readonly string[]): string[] {
  return TEMPLATE_MANIFEST.filter((entry) => families.includes(entry.family)).map(
    (entry) => entry.id,
  );
}

describe("featured templates", () => {
  it("recognises only built-in rows whose id is in the curated selection", () => {
    const rows = [...templatePickerRows(), customTemplateRow(SAVED_TEMPLATE)];
    for (const row of rows) {
      const expected = row.source === "builtin" && FEATURED_TEMPLATE_IDS.includes(row.id);
      expect(isFeaturedTemplate(row)).toBe(expected);
    }
    // The selection is real: at least one shipped template carries it, and not all of them do.
    const featured = rows.filter(isFeaturedTemplate);
    expect(featured.length).toBeGreaterThan(0);
    expect(featured.length).toBeLessThan(TEMPLATE_IDS.length);
  });

  it("returns the featured rows in the curated order, skipping ids the manifest no longer ships", () => {
    const shipped = templatePickerRows();
    const featured = featuredTemplateRows(shipped);
    expect(featured.map((row) => row.id)).toEqual(
      FEATURED_TEMPLATE_IDS.filter((id) =>
        TEMPLATE_IDS.includes(id as (typeof TEMPLATE_IDS)[number]),
      ),
    );

    // An id the manifest dropped simply contributes no card rather than a hole.
    const withoutFirst = shipped.filter((row) => row.id !== FEATURED_TEMPLATE_IDS[0]);
    expect(featuredTemplateRows(withoutFirst).map((row) => row.id)).not.toContain(
      FEATURED_TEMPLATE_IDS[0],
    );
    expect(featuredTemplateRows([])).toEqual([]);
  });
});

describe("the All pill", () => {
  it("leads with the featured designs before any family group", () => {
    const sections = sectionsFor("all");
    const first = sections[0];
    expect(first).toBeDefined();
    if (first === undefined) return;

    expect(first.rows.length).toBeGreaterThan(0);
    expect(first.rows.every(isFeaturedTemplate)).toBe(true);
    expect(first.rows.map((row) => row.id)).toEqual(
      featuredTemplateRows([...templatePickerRows(), customTemplateRow(SAVED_TEMPLATE)]).map(
        (row) => row.id,
      ),
    );

    // Nothing below the lead repeats a featured card: the lead is a promotion, not a copy.
    const rest = rowsOf(sections.slice(1));
    expect(rest.some(isFeaturedTemplate)).toBe(false);
  });

  it("shows every template exactly once, built-ins and saved cards alike", () => {
    const sections = sectionsFor("all");
    const rows = rowsOf(sections);
    const keys = rows.map((row) => row.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect(rows).toHaveLength(TEMPLATE_IDS.length + 1);
    expect([...new Set(rows.map((row) => row.id))].sort()).toEqual(
      [...TEMPLATE_IDS, SAVED_TEMPLATE.id].sort(),
    );
    // The saved template keeps its own group at the end of the list.
    expect(sections.at(-1)?.id).toBe(CUSTOM_TEMPLATE_GROUP_ID);
    expect(sections.at(-1)?.rows.map((row) => row.id)).toEqual([SAVED_TEMPLATE.id]);
  });
});

describe("the family pills", () => {
  it("show exactly the manifest families each pill names, with no duplicates", () => {
    const familyPills = TEMPLATE_CATEGORIES.filter(
      (pill) => pill.families !== null && pill.customOnly !== true,
    );
    // Guard the loop: if the pills ever stop being family filters this test must fail loudly.
    expect(familyPills.length).toBeGreaterThan(0);

    for (const pill of familyPills) {
      const families = pill.families;
      if (families === null) continue;
      const sections = sectionsFor(pill.id);
      const rows = rowsOf(sections);

      expect(rows.map((row) => row.id).sort()).toEqual(familyIds(families).sort());
      expect(rows.every((row) => row.source === "builtin")).toBe(true);
      expect(rows.every((row) => row.family !== null && families.includes(row.family))).toBe(true);
      expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    }
  });

  it("leave the saved templates to the My Templates pill", () => {
    for (const pill of TEMPLATE_CATEGORIES) {
      if (pill.families === null || pill.customOnly === true) continue;
      expect(idsOf(sectionsFor(pill.id))).not.toContain(SAVED_TEMPLATE.id);
    }
  });
});

describe("the My Templates pill", () => {
  it("returns only the Custom group and only saved rows", () => {
    const sections = sectionsFor("mine");
    expect(sections).toHaveLength(1);
    expect(sections[0]?.id).toBe(CUSTOM_TEMPLATE_GROUP_ID);
    expect(sections[0]?.rows.map((row) => row.id)).toEqual([SAVED_TEMPLATE.id]);
    expect(rowsOf(sections).every((row) => row.source === "custom")).toBe(true);
  });

  it("returns nothing at all when no template has been saved", () => {
    const groups = groupTemplatePickerRows(templatePickerRows(), []);
    expect(templateCategorySections(groups, "mine")).toEqual([]);
  });
});

describe("categories with nothing behind them", () => {
  it("returns no sections when the selected family has no rows", () => {
    const onlyBlank = groupTemplatePickerRows(
      templatePickerRows().filter((row) => row.family === "blank"),
    );
    expect(templateCategorySections(onlyBlank, "social")).toEqual([]);
    expect(templateCategorySections([], "all")).toEqual([]);
    expect(templateCategorySections([], "mine")).toEqual([]);
  });

  it("returns no sections for an id the gallery does not know, instead of throwing", () => {
    const unknown = "not-a-pill" as TemplateCategoryId;
    expect(() => templateCategorySections(galleryGroups(), unknown)).not.toThrow();
    expect(templateCategorySections(galleryGroups(), unknown)).toEqual([]);
  });
});
