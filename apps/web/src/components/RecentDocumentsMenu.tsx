import type { ReactNode } from "react";

import type { RecentDocumentEntry } from "../io/recentDocuments.js";

/**
 * "Open recent" (issue #478), in the two shapes the app needs.
 *
 *   - {@link recentDocumentMenuItems} builds the rows File → Open Recent renders *inside* the File
 *     menu. They are ordinary `role="menuitem"` buttons, not a submenu: the toolbar's roving focus
 *     is one flat list (`useMenuButton`, #436), and a nested menu would need a second keyboard
 *     implementation for the same pattern. The items come with their own index so the File menu's
 *     item count and the rendered order cannot drift.
 *   - {@link RecentDocumentsRow} is the "Recent documents" strip at the top of the startup template
 *     picker, where the same entries are buttons in a row rather than menu items. Its test ids are
 *     prefixed `template-picker-recent…` because the picker is its only mount point.
 *
 * Both are presentational: they render what they are given and call back. Opening goes through
 * `io/session.ts` (`openRecentDocument`), so the unsaved-changes guard and the `.opub` loader are
 * the same ones File → Open uses.
 */

/** How many `role="menuitem"` buttons the recent block contributes to the File menu. */
export function recentDocumentMenuCount(entries: readonly RecentDocumentEntry[]): number {
  // One per entry, plus "Clear recent documents" — or a single disabled placeholder when the list
  // is empty, so the menu never silently loses a section.
  return entries.length === 0 ? 1 : entries.length + 1;
}

/** One row of File → Open Recent, ready for the File menu's `MenuItemButton`. */
export interface RecentDocumentMenuItem {
  /** Item index in the File menu, assigned by the caller's running count. */
  readonly index: number;
  readonly testId: string;
  /** Absolute path for the row, so an E2E spec can click a known file. Absent on the extra rows. */
  readonly path?: string;
  readonly label: ReactNode;
  readonly disabled: boolean;
  readonly action: () => void;
}

/**
 * The recent block's menu items, in DOM order, starting at `startIndex`.
 *
 * `busy` (an open or save in flight) disables every row including "Clear": the File menu's other
 * items are disabled for the same reason, and a clear that landed mid-open would drop the entry
 * the in-flight open is about to update.
 */
export function recentDocumentMenuItems({
  entries,
  startIndex,
  busy,
  onOpen,
  onClear,
}: {
  readonly entries: readonly RecentDocumentEntry[];
  readonly startIndex: number;
  readonly busy: boolean;
  readonly onOpen: (entry: RecentDocumentEntry) => void;
  readonly onClear: () => void;
}): RecentDocumentMenuItem[] {
  let index = startIndex;
  const items: RecentDocumentMenuItem[] = [];

  if (entries.length === 0) {
    items.push({
      index,
      testId: "recent-document-empty",
      label: "No recent documents",
      disabled: true,
      action: () => undefined,
    });
    return items;
  }

  // One row per document, opening it — no per-row verb clutter inside a menu. A file that no
  // longer opens removes itself on the failed open (see `openRecentDocument`), and the picker's
  // row carries the explicit Forget for a drive that is simply not mounted right now.
  for (const entry of entries) {
    items.push({
      index,
      testId: "recent-document-item",
      path: entry.path,
      label: entry.title,
      disabled: busy,
      action: () => onOpen(entry),
    });
    index += 1;
  }

  items.push({
    index,
    testId: "recent-document-clear",
    label: "Clear recent documents",
    disabled: busy,
    action: onClear,
  });

  return items;
}

/**
 * The picker's "Recent documents" strip: one button per entry, with a Forget affordance beside it.
 *
 * Rendered only when there is something to show — an empty picker is already busy offering the
 * nine starter designs, and a "no recent documents" heading would be the first thing a new user
 * reads. The heading carries the count so the row is understandable without counting buttons.
 */
export function RecentDocumentsRow({
  entries,
  busy = false,
  onOpen,
  onForget,
  onClear,
}: {
  readonly entries: readonly RecentDocumentEntry[];
  readonly busy?: boolean;
  readonly onOpen?: (entry: RecentDocumentEntry) => void;
  readonly onForget?: (entry: RecentDocumentEntry) => void;
  readonly onClear?: () => void;
}) {
  if (entries.length === 0) return null;

  return (
    <section data-testid="template-picker-recent" aria-label="Recent documents" className="mb-5">
      <div className="mb-2 flex items-baseline justify-between">
        <h3 className="text-xs font-semibold tracking-wide text-neutral-400 uppercase">
          Recent documents
        </h3>
        {onClear === undefined ? null : (
          <button
            type="button"
            data-testid="template-picker-recent-clear"
            disabled={busy}
            className="text-[11px] text-neutral-400 hover:text-neutral-200 disabled:cursor-not-allowed disabled:opacity-50"
            onClick={onClear}
          >
            Clear list
          </button>
        )}
      </div>
      <ul className="flex flex-col gap-1">
        {entries.map((entry) => (
          <li key={entry.path} className="flex items-center gap-1">
            <button
              type="button"
              data-testid="template-picker-recent-item"
              data-recent-path={entry.path}
              disabled={busy}
              title={entry.path}
              className="min-w-0 flex-1 truncate rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-left text-xs text-neutral-100 hover:border-neutral-500 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500"
              onClick={() => onOpen?.(entry)}
            >
              {entry.title}
            </button>
            {onForget === undefined ? null : (
              <button
                type="button"
                data-testid="template-picker-recent-forget"
                aria-label={`Forget ${entry.title}`}
                disabled={busy}
                className="rounded border border-neutral-700 px-2 py-1 text-[11px] text-neutral-400 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => onForget(entry)}
              >
                Forget
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
