/**
 * Pure helpers that turn the `@opub/templates` manifest (plus saved custom templates) into the
 * rows the picker renders.
 *
 * The manifest is the single source of truth for the built-ins; this module only reshapes it
 * for display. Custom templates are appended last, under their own group, so the built-in order the
 * manifest promises — and the E2E test that pins it — never changes because a user saved a document.
 */
import {
  TEMPLATE_MANIFEST,
  type TemplateFamily,
  type TemplateId,
  type TemplateManifestEntry,
} from "@opub/templates";

/** Human labels for the manifest's `family` groups, in picker order. */
export const TEMPLATE_FAMILY_LABELS: Readonly<Record<TemplateFamily, string>> = {
  blank: "Blank pages",
  brochure: "Brochures",
  newsletter: "Newsletters",
  flyer: "Flyers",
  "business-card": "Cards",
  "greeting-card": "Cards",
  certificate: "Certificates",
  postcard: "Postcards",
  "name-badge": "Name badges",
  label: "Labels",
  social: "Social media",
};

/** Group id and label used for templates the user saved from the editor. */
export const CUSTOM_TEMPLATE_GROUP_ID = "custom";
export const CUSTOM_TEMPLATE_GROUP_LABEL = "Custom";

/** Where a picker row came from; custom rows load a stored document instead of a manifest builder. */
export type TemplateSource = "builtin" | "custom";

/** One selectable card in the picker. */
export interface TemplatePickerRow {
  /** Unique across built-ins and custom templates (`builtin:<id>` / `custom:<id>`). */
  readonly key: string;
  readonly id: string;
  readonly source: TemplateSource;
  readonly groupId: string;
  readonly groupLabel: string;
  readonly title: string;
  readonly description: string;
  readonly pageCount: number;
  /** The manifest family for a built-in; `null` for a saved custom template. */
  readonly family: TemplateFamily | null;
}

/** The minimal shape a saved custom template needs to become a picker row. */
export interface CustomTemplateSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly pageCount: number;
  readonly savedAtIso: string;
}

/** The key a built-in row is stored under. */
export function builtinTemplateKey(id: string): string {
  return `builtin:${id}`;
}

/** The key a custom row is stored under. */
export function customTemplateKey(id: string): string {
  return `custom:${id}`;
}

/** Reshapes one manifest entry into a picker row under its family group. */
export function templateRowFromManifestEntry(entry: TemplateManifestEntry): TemplatePickerRow {
  return {
    key: builtinTemplateKey(entry.id),
    id: entry.id,
    source: "builtin",
    groupId: entry.family,
    groupLabel: TEMPLATE_FAMILY_LABELS[entry.family],
    title: entry.title,
    description: entry.description,
    pageCount: entry.pageCount,
    family: entry.family,
  };
}

/**
 * Every built-in template as a picker row, in the manifest's order.
 *
 * The row count and order are an assertion in the unit tests: the picker must never silently drop
 * a template the manifest advertises.
 */
export function templatePickerRows(
  manifest: readonly TemplateManifestEntry[] = TEMPLATE_MANIFEST,
): TemplatePickerRow[] {
  return manifest.map(templateRowFromManifestEntry);
}

/**
 * One saved custom template as a picker row, under the Custom group.
 *
 * A description is optional when saving; the fallback names the page count and the moment the
 * template was saved, so a row is never blank.
 */
export function customTemplateRow(summary: CustomTemplateSummary): TemplatePickerRow {
  const pageLabel = `${summary.pageCount} page${summary.pageCount === 1 ? "" : "s"}`;
  const description =
    summary.description.trim().length > 0
      ? summary.description
      : `Saved from your document — ${pageLabel}.`;

  return {
    key: customTemplateKey(summary.id),
    id: summary.id,
    source: "custom",
    groupId: CUSTOM_TEMPLATE_GROUP_ID,
    groupLabel: CUSTOM_TEMPLATE_GROUP_LABEL,
    title: summary.name,
    description,
    pageCount: summary.pageCount,
    family: null,
  };
}

/** A labelled group of rows, ready to render as one section. */
export interface TemplatePickerGroup {
  readonly id: string;
  readonly label: string;
  readonly rows: readonly TemplatePickerRow[];
}

/**
 * Merges built-in and custom rows and groups them in first-seen order with Custom last.
 *
 * A `Map` keeps the manifest's family order (Blank pages, Brochures, …) and, because custom rows are
 * appended after the built-ins, the Custom group is always the final section.
 */
export function groupTemplatePickerRows(
  builtinRows: readonly TemplatePickerRow[],
  customRows: readonly TemplatePickerRow[] = [],
): TemplatePickerGroup[] {
  const groups = new Map<string, TemplatePickerGroup>();
  for (const row of [...builtinRows, ...customRows]) {
    const existing = groups.get(row.groupId);
    if (existing === undefined) {
      groups.set(row.groupId, { id: row.groupId, label: row.groupLabel, rows: [row] });
    } else {
      groups.set(row.groupId, { ...existing, rows: [...existing.rows, row] });
    }
  }
  return [...groups.values()];
}

/** All picker rows, built-ins first and custom templates last. */
export function mergedTemplatePickerRows(
  builtinRows: readonly TemplatePickerRow[],
  customRows: readonly TemplatePickerRow[] = [],
): TemplatePickerRow[] {
  return [...builtinRows, ...customRows];
}

/** True when `value` is a known built-in id in `manifest`. */
export function isManifestTemplateId(
  value: string,
  manifest: readonly TemplateManifestEntry[] = TEMPLATE_MANIFEST,
): value is TemplateId {
  return manifest.some((entry) => entry.id === value);
}
