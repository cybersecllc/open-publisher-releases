/**
 * Context tabs for the right-hand Inspector (issue #584).
 *
 * The Inspector used to stack every group — geometry, fill, appearance, shadow, link, paragraph,
 * character, linked frames, arrange, page numbers, styles, document — in one endless scroll. Which
 * groups a user can reach depends entirely on what is selected, so this module derives the tab set
 * from the selection context and nothing else. It is pure and takes primitives (never the store) so
 * the mapping is unit-testable without a browser.
 *
 * The contexts and their tabs:
 *
 *   - `empty`  — nothing selected and no text edit open: `Page | Design`.
 *   - `master` — master-edit mode (#34): `Master | Page | Design`.
 *   - `text`   — a text frame selected or an inline edit active: `Text | Frame | Arrange | Page | Design`.
 *   - `table`  — a table selected: `Table | Arrange | Page | Design`.
 *   - `style`  — an image, shape or group selected: `Style | Arrange | Page | Design`.
 *   - `multi`  — more than one object selected: `Arrange | Page | Design`.
 *
 * Arrange is only offered while something is selected: its buttons act on the selection, so in the
 * text-edit-only context (no selection) the tab is dropped rather than shown with dead controls.
 *
 * `Page` and `Design` are document-level, not object-level, so they are appended to EVERY context.
 * They were reachable only with nothing selected during the first cut of this rework, which made
 * page size, page setup and the named-style picker unreachable while an object was selected — a
 * capability the pre-tab Inspector had, and losing it is a regression, not a tidy-up.
 */

import type { PageObject } from "@opub/core";

export type InspectorContext = "empty" | "master" | "text" | "table" | "style" | "multi";

export interface InspectorTabDefinition {
  readonly id: string;
  readonly label: string;
}

const ARRANGE_TAB: InspectorTabDefinition = { id: "arrange", label: "Arrange" };
const PAGE_TAB: InspectorTabDefinition = { id: "page", label: "Page" };
const DESIGN_TAB: InspectorTabDefinition = { id: "design", label: "Design" };
/** Document-level tabs, always offered: page size/setup and the document's named styles. */
const DOCUMENT_TABS: readonly InspectorTabDefinition[] = [PAGE_TAB, DESIGN_TAB];

const TAB_SETS: Readonly<Record<InspectorContext, readonly InspectorTabDefinition[]>> = {
  empty: [...DOCUMENT_TABS],
  master: [{ id: "master", label: "Master" }, ...DOCUMENT_TABS],
  text: [
    { id: "text", label: "Text" },
    { id: "frame", label: "Frame" },
    ARRANGE_TAB,
    ...DOCUMENT_TABS,
  ],
  table: [{ id: "table", label: "Table" }, ARRANGE_TAB, ...DOCUMENT_TABS],
  style: [{ id: "style", label: "Style" }, ARRANGE_TAB, ...DOCUMENT_TABS],
  multi: [ARRANGE_TAB, ...DOCUMENT_TABS],
};

/** Everything `inspectorContextFor` needs; primitives only, so tests need no store. */
export interface InspectorContextInput {
  readonly editingMaster: boolean;
  readonly selectedCount: number;
  readonly hasTextEdit: boolean;
  readonly primaryType: PageObject["type"] | null;
}

/** Which tab set applies. A selection always wins over a background text edit. */
export function inspectorContextFor(input: InspectorContextInput): InspectorContext {
  if (input.editingMaster) return "master";
  if (input.selectedCount > 1) return "multi";
  if (input.selectedCount === 1) {
    if (input.primaryType === "text") return "text";
    if (input.primaryType === "table") return "table";
    return "style";
  }
  return input.hasTextEdit ? "text" : "empty";
}

/** The tabs for `context`; Arrange is dropped when it would act on an empty selection. */
export function inspectorTabsFor(
  context: InspectorContext,
  options: { readonly hasSelection: boolean },
): readonly InspectorTabDefinition[] {
  const tabs = TAB_SETS[context];
  if (context === "text" && !options.hasSelection) {
    return tabs.filter((tab) => tab.id !== ARRANGE_TAB.id);
  }
  return tabs;
}

/** The tab to render: `activeId` when this context still has it, otherwise the first tab. */
export function resolveInspectorTab(
  tabs: readonly InspectorTabDefinition[],
  activeId: string | null,
): string {
  if (activeId !== null && tabs.some((tab) => tab.id === activeId)) return activeId;
  return tabs[0]?.id ?? "page";
}

/** What the friendly header at the top of the Inspector reads. */
export interface InspectorHeaderInput {
  readonly context: InspectorContext;
  readonly masterName?: string | undefined;
  readonly objectLabel?: string | null | undefined;
  readonly textEditLabel?: string | null | undefined;
  readonly selectedCount: number;
}

/**
 * The header text. It is never a raw id: it is the object's friendly label (issue #218's
 * `objectLabel`), the master's name, or a plain sentence — and while an inline text edit is open it
 * is that frame's label, never the "Select an object…" placeholder (issue #584).
 */
export function inspectorHeaderLabel(input: InspectorHeaderInput): string {
  switch (input.context) {
    case "master":
      return `Master: ${input.masterName ?? "Untitled"}`;
    case "text":
      return input.objectLabel ?? input.textEditLabel ?? "Text frame";
    case "table":
    case "style":
      return input.objectLabel ?? "Selected object";
    case "multi":
      return "Multiple selection";
    case "empty":
      return "Select an object to edit its properties.";
  }
}
