/**
 * Recent documents row in the startup template picker (issue #478, scope bullet 2).
 *
 * Two things can break here, and a browser is not needed to see either:
 *
 *   - the row's own contract: one button per entry, in list order, hidden entirely when the list
 *     is empty (a new user must still meet the starter designs first), and every button wired to
 *     the callback the picker passes in. `RecentDocumentsRow` is presentational, so it is called
 *     directly and the element tree is inspected — no DOM, no renderer.
 *   - the wiring: the picker must read the *same* store (`useRecentDocuments`) and open through the
 *     *same* `openRecentDocument` as File → Open Recent. A second read path or a second open path
 *     would let the two surfaces drift, which is exactly what this slice exists to prevent. That
 *     half is a source contract, the convention `tests/web-startup-templates.test.ts` already uses.
 *
 * The rendered behaviour (the row appears at launch, a click reopens the file through the shell)
 * is a Playwright assertion and belongs to the E2E suite.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { RecentDocumentsRow } from "../../apps/web/src/components/RecentDocumentsMenu.js";
import type { RecentDocumentEntry } from "../../apps/web/src/io/recentDocuments.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pickerSource = readFileSync(
  path.join(root, "apps", "web", "src", "components", "TemplatePicker.tsx"),
  "utf8",
);

function entry(title: string, iso: string): RecentDocumentEntry {
  return {
    path: `/docs/${title.toLowerCase().replace(/\s+/g, "-")}.opub`,
    title,
    lastOpenedIso: iso,
  };
}

/** Two entries, already newest-first, as the store hands them over. */
const ENTRIES: RecentDocumentEntry[] = [
  entry("Quarterly Report", "2026-12-03T09:00:00.000Z"),
  entry("Conference Poster", "2026-12-02T09:00:00.000Z"),
];

interface TestIdProps {
  readonly "data-testid"?: string;
  readonly children?: ReactNode;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly title?: string;
}

/** Element props, narrowed to the handful this file reads. */
function propsOf(element: ReactElement): TestIdProps {
  return element.props as TestIdProps;
}

/** Every element in the tree carrying one of `testIds`, in render order. */
function byTestId(node: ReactNode, testIds: readonly string[]): ReactElement[] {
  const found: ReactElement[] = [];
  const visit = (current: ReactNode): void => {
    if (Array.isArray(current)) {
      for (const child of current) visit(child as ReactNode);
      return;
    }
    if (!isValidElement(current)) return;
    const element = current as ReactElement;
    const testId = propsOf(element)["data-testid"];
    if (typeof testId === "string" && testIds.includes(testId)) found.push(element);
    visit(propsOf(element).children);
  };
  visit(node);
  return found;
}

describe("Recent documents row — rendering", () => {
  it("renders nothing at all when the list is empty", () => {
    // Not an empty section: the picker's first screen is the starter designs.
    expect(RecentDocumentsRow({ entries: [] })).toBeNull();
  });

  it("renders one item per entry, in the order the store gave them", () => {
    const tree = RecentDocumentsRow({ entries: ENTRIES });
    const items = byTestId(tree, ["template-picker-recent-item"]);
    expect(items).toHaveLength(ENTRIES.length);
    expect(items.map((item) => propsOf(item).children)).toEqual([
      "Quarterly Report",
      "Conference Poster",
    ]);
    // The absolute path rides on the element so an E2E spec can click a known file by data attr.
    interface PathProps {
      readonly "data-recent-path": string;
    }
    expect(
      items.map((item) => (propsOf(item) as unknown as PathProps)["data-recent-path"]),
    ).toEqual(ENTRIES.map((item) => item.path));
  });

  it("lights up the section and the optional affordances only when it is asked for them", () => {
    const plain = byTestId(RecentDocumentsRow({ entries: ENTRIES }), [
      "template-picker-recent",
      "template-picker-recent-clear",
      "template-picker-recent-forget",
    ]);
    expect(plain.map((element) => propsOf(element)["data-testid"])).toEqual([
      "template-picker-recent",
    ]);

    const full = byTestId(
      RecentDocumentsRow({ entries: ENTRIES, onClear: () => undefined, onForget: () => undefined }),
      ["template-picker-recent-clear", "template-picker-recent-forget"],
    );
    expect(full).toHaveLength(1 + ENTRIES.length);
  });
});

describe("Recent documents row — interaction", () => {
  it("opens the entry the user clicked, not the first one", () => {
    const onOpen = vi.fn();
    const tree = RecentDocumentsRow({ entries: ENTRIES, onOpen });
    const items = byTestId(tree, ["template-picker-recent-item"]);
    propsOf(items[1] as ReactElement).onClick?.();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(ENTRIES[1]);
  });

  it("forgets and clears through the callbacks it was given", () => {
    const onForget = vi.fn();
    const onClear = vi.fn();
    const tree = RecentDocumentsRow({ entries: ENTRIES, onForget, onClear });
    propsOf(byTestId(tree, ["template-picker-recent-forget"])[0] as ReactElement).onClick?.();
    expect(onForget).toHaveBeenCalledWith(ENTRIES[0]);
    propsOf(byTestId(tree, ["template-picker-recent-clear"])[0] as ReactElement).onClick?.();
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("disables every button while an open or save is in flight", () => {
    const tree = RecentDocumentsRow({ entries: ENTRIES, busy: true, onOpen: () => undefined });
    const buttons = byTestId(tree, ["template-picker-recent-item", "template-picker-recent-clear"]);
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(propsOf(button).disabled).toBe(true);
  });
});

describe("template picker wiring", () => {
  it("renders the row", () => {
    expect(pickerSource).toContain("<RecentDocumentsRow");
  });

  it("reads the recent list from the shared store, not from a second read path", () => {
    expect(pickerSource).toContain("useRecentDocuments((state) => state.entries)");
    // A direct `readRecentDocuments()` in the component would be a second hydration path and would
    // not re-render after a shell refresh.
    expect(pickerSource).not.toContain("readRecentDocuments");
  });

  it("opens through the File → Open Recent path, so the guard is the same one", () => {
    expect(pickerSource).toContain("openRecentDocument(entry.path)");
  });

  it("routes Forget and Clear through the both-list helpers", () => {
    expect(pickerSource).toContain("forgetRecentDocumentEverywhere(entry.path)");
    expect(pickerSource).toContain("clearRecentDocumentsEverywhere()");
  });
});
