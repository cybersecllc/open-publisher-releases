/**
 * The Inspector's context tab bar (issue #584).
 *
 * A real ARIA tablist: one `role="tab"` button per context tab, `aria-selected` on the current one,
 * roving `tabIndex` so the group is one Tab stop, and Left/Right/Home/End move between tabs. The
 * panel itself is rendered by `Inspector`, which owns the active tab and marks it
 * `role="tabpanel"` with the matching id/label pair.
 *
 * Ids are derived from the tab id (`inspector-tab-text`, `inspector-tabpanel-text`) so the e2e
 * specs can address a tab without every call site repeating a testid.
 */

import type { KeyboardEvent } from "react";

import type { InspectorTabDefinition } from "./inspectorTabs.js";

export function InspectorTabs({
  tabs,
  activeId,
  onSelect,
}: {
  tabs: readonly InspectorTabDefinition[];
  activeId: string;
  onSelect: (id: string) => void;
}) {
  const move = (event: KeyboardEvent<HTMLButtonElement>, delta: number) => {
    const index = tabs.findIndex((tab) => tab.id === activeId);
    if (index < 0) return;
    event.preventDefault();
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    if (next !== undefined) onSelect(next.id);
  };

  return (
    <div
      role="tablist"
      aria-label="Inspector sections"
      data-testid="inspector-tabs"
      className="flex flex-wrap gap-1 rounded bg-neutral-900/60 p-1"
    >
      {tabs.map((tab) => {
        const selected = tab.id === activeId;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`inspector-tab-${tab.id}`}
            data-testid={`inspector-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`inspector-tabpanel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") move(event, 1);
              else if (event.key === "ArrowLeft") move(event, -1);
              else if (event.key === "Home") move(event, -tabs.length);
              else if (event.key === "End") move(event, tabs.length);
            }}
            className={`flex-auto whitespace-nowrap rounded px-2 py-1 text-[11px] font-medium ${
              selected
                ? "bg-neutral-700 text-neutral-100"
                : "text-neutral-300 hover:bg-neutral-700/60 hover:text-neutral-100"
            }`}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
