/**
 * Recently opened `.opub` documents (issue #478, `docs/SPEC.md` §3.7).
 *
 * The list exists so a user who closes the editor can get back to yesterday's work without the
 * native dialog. Two surfaces read it: File → Open Recent in the toolbar, and the *Recent
 * documents* row at the top of the startup template picker.
 *
 * The rules this module enforces:
 *
 *   - **Bounded and ordered.** At most {@link RECENT_DOCUMENTS_LIMIT} entries, newest first.
 *     Re-opening a file moves it back to the front instead of adding a second row.
 *   - **Total reads.** A stored value that is not the shape written here — truncated JSON, a
 *     number, an object from a future schema, an entry with no path — resolves to the entries that
 *     *are* valid, never to an exception. `localStorage` can throw outright (Safari's private
 *     mode), which is the same thing: no persistence, no crash.
 *   - **Paths only, and only real ones.** An entry names a file on disk, which is why a browser
 *     session records nothing (there is no path to re-open). On the desktop shell the *shell* is
 *     the authority on which paths may be re-opened at all: the web layer's list is a display
 *     cache, and {@link refreshRecentDocumentsFromShell} drops every entry the shell no longer
 *     reports, so a deleted or moved file leaves the menu on the next launch.
 *
 * The module is storage-only: opening an entry goes through `io/session.ts` like every other open,
 * so the unsaved-changes guard and the `.opub` loader cannot be bypassed by a recent row.
 */
import { create } from "zustand";

import { desktopRecentBridge, fileNameFromPath } from "./desktop.js";

/** Where the list is stored; `opub.theme` and `opub.showTemplatesOnStartup` are sibling keys. */
export const RECENT_DOCUMENTS_STORAGE_KEY = "opub.recentDocuments";

/** How many entries the list keeps. The cap is part of the contract, not a taste decision. */
export const RECENT_DOCUMENTS_LIMIT = 10;

/** One re-openable document. `path` is absolute and desktop-only; the title is for display. */
export interface RecentDocumentEntry {
  /** Absolute path of the `.opub` file. */
  readonly path: string;
  /** Document title at the time it was opened, for the menu row. */
  readonly title: string;
  /** When it was last opened or saved, ISO 8601 UTC — the sort key. */
  readonly lastOpenedIso: string;
}

/** The slice of `localStorage` this module needs; the tests pass a Map-backed fake. */
export interface RecentDocumentsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * `localStorage`, or `null` where there is no DOM (SSR, a Node test) — or where merely touching it
 * throws, which a blocked storage API does.
 */
export function recentDocumentsStorage(): RecentDocumentsStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Comparison key for a path: trimmed, and case-folded because Windows and macOS are. */
function pathKey(path: string): string {
  return path.trim().toLowerCase();
}

/** A valid ISO 8601 timestamp, or `null` for anything else (a corrupt or hand-edited value). */
function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return Number.isNaN(Date.parse(trimmed)) ? null : trimmed;
}

/**
 * One stored value as an entry, or `null` when it cannot name a document.
 *
 * A missing title is not fatal — the file name is a better label than nothing — but a missing or
 * blank path is: an entry nobody can open is exactly the stale row this list must not show. An
 * unparseable date is fatal too, because it would sort unpredictably against real entries.
 */
export function sanitizeRecentEntry(value: unknown): RecentDocumentEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { path?: unknown; title?: unknown; lastOpenedIso?: unknown };
  if (typeof candidate.path !== "string") return null;
  const path = candidate.path.trim();
  if (path.length === 0) return null;
  const lastOpenedIso = isoOrNull(candidate.lastOpenedIso);
  if (lastOpenedIso === null) return null;
  const title =
    typeof candidate.title === "string" && candidate.title.trim().length > 0
      ? candidate.title.trim()
      : fileNameFromPath(path);
  return { path, title, lastOpenedIso };
}

/**
 * Order, deduplicate and cap a set of entries: one row per path (the newest wins), newest first.
 *
 * Kept separate from storage so the ordering rules are exercised without a `localStorage` and so
 * every writer (`record`, `refresh`, `prune`) lands on the same shape.
 */
export function orderRecentDocuments(
  entries: Iterable<RecentDocumentEntry>,
  limit: number = RECENT_DOCUMENTS_LIMIT,
): RecentDocumentEntry[] {
  const byPath = new Map<string, RecentDocumentEntry>();
  for (const entry of entries) {
    const key = pathKey(entry.path);
    const existing = byPath.get(key);
    if (
      existing === undefined ||
      Date.parse(entry.lastOpenedIso) > Date.parse(existing.lastOpenedIso)
    ) {
      byPath.set(key, entry);
    }
  }
  // ISO 8601 UTC sorts lexicographically, and every entry passed the `Date.parse` gate above.
  return [...byPath.values()]
    .sort((left, right) => right.lastOpenedIso.localeCompare(left.lastOpenedIso))
    .slice(0, Math.max(0, limit));
}

/**
 * Parses a stored value. Anything that is not the JSON array this module writes is an empty list,
 * and a single malformed entry is skipped rather than discarding its readable neighbours.
 */
export function parseRecentDocuments(raw: string | null): RecentDocumentEntry[] {
  if (raw === null || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: RecentDocumentEntry[] = [];
  for (const item of parsed) {
    const entry = sanitizeRecentEntry(item);
    if (entry !== null) entries.push(entry);
  }
  return orderRecentDocuments(entries);
}

/** The persisted list, or an empty one. Never throws. */
export function readRecentDocuments(
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
): RecentDocumentEntry[] {
  if (storage === null) return [];
  try {
    return parseRecentDocuments(storage.getItem(RECENT_DOCUMENTS_STORAGE_KEY));
  } catch {
    return [];
  }
}

/** Persists the list. A storage that throws is a convenience lost, never a crashed menu. */
export function writeRecentDocuments(
  entries: readonly RecentDocumentEntry[],
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
): void {
  if (storage === null) return;
  try {
    storage.setItem(RECENT_DOCUMENTS_STORAGE_KEY, JSON.stringify(orderRecentDocuments(entries)));
  } catch {
    // Persistence is a convenience; a blocked or full storage API must not break opening a file.
  }
}

/**
 * Records (or moves to the front) one document and persists the result.
 *
 * `lastOpenedIso` defaults to now; tests pass their own clock so an ordering claim is about the
 * code and not about how fast two calls ran.
 */
export function recordRecentDocument(
  entry: { path: string; title: string; lastOpenedIso?: string },
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
  now: () => Date = () => new Date(),
): RecentDocumentEntry[] {
  const candidate = sanitizeRecentEntry({
    path: entry.path,
    title: entry.title,
    lastOpenedIso: entry.lastOpenedIso ?? now().toISOString(),
  });
  if (candidate === null) return readRecentDocuments(storage);
  const next = orderRecentDocuments([candidate, ...readRecentDocuments(storage)]);
  writeRecentDocuments(next, storage);
  return next;
}

/** Drops one path (a file the user deleted, or one that no longer opens). */
export function forgetRecentDocument(
  path: string,
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
): RecentDocumentEntry[] {
  const key = pathKey(path);
  const next = readRecentDocuments(storage).filter((entry) => pathKey(entry.path) !== key);
  writeRecentDocuments(next, storage);
  return next;
}

/** Empties the list — File → Open Recent carries this as "Clear recent documents". */
export function clearRecentDocuments(
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
): RecentDocumentEntry[] {
  writeRecentDocuments([], storage);
  return [];
}

/**
 * Keeps only the entries `canOpen` accepts, and persists the result.
 *
 * `canOpen` is asked once per entry and may answer asynchronously (a desktop stat, a byte read).
 * A probe that *throws* is a file that does not open: the entry is dropped, never propagated, so
 * one unreachable path cannot stop the list from being pruned.
 */
export async function pruneRecentDocuments(
  canOpen: (entry: RecentDocumentEntry) => boolean | Promise<boolean>,
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
): Promise<RecentDocumentEntry[]> {
  const entries = readRecentDocuments(storage);
  const kept: RecentDocumentEntry[] = [];
  for (const entry of entries) {
    try {
      if (await canOpen(entry)) kept.push(entry);
    } catch {
      // Unreadable is the same answer as missing: drop the row.
    }
  }
  writeRecentDocuments(kept, storage);
  return kept;
}

// ---------------------------------------------------------------------------------------------
// The live list, as the UI reads it
// ---------------------------------------------------------------------------------------------

/** What the toolbar and the template picker bind to. */
export interface RecentDocumentsState {
  /** Current list, newest first, already ordered and capped. */
  entries: RecentDocumentEntry[];
  /** Replaces the list (a shell refresh, or a test). */
  setEntries: (entries: readonly RecentDocumentEntry[]) => void;
  /** Records one document and persists it. */
  record: (entry: { path: string; title: string; lastOpenedIso?: string }) => void;
  /** Drops one path and persists the removal. */
  forget: (path: string) => void;
  /** Empties the list and persists the empty value. */
  clear: () => void;
}

/**
 * The list, hydrated once at module load so a reload paints yesterday's documents before any
 * effect runs. Every action writes through to `localStorage`, so the menu and the picker cannot
 * disagree with what the next launch will show.
 */
export const useRecentDocuments = create<RecentDocumentsState>()((set) => ({
  entries: readRecentDocuments(),

  setEntries: (entries) => {
    writeRecentDocuments(entries);
    set({ entries: readRecentDocuments() });
  },

  record: (entry) => set({ entries: recordRecentDocument(entry) }),

  forget: (path) => set({ entries: forgetRecentDocument(path) }),

  clear: () => set({ entries: clearRecentDocuments() }),
}));

/** The list outside React (session code touches it between renders). */
export function currentRecentDocuments(): RecentDocumentEntry[] {
  return useRecentDocuments.getState().entries;
}

/** Replaces the live list without going through a component, and persists it. */
export function setRecentDocuments(entries: readonly RecentDocumentEntry[]): void {
  useRecentDocuments.getState().setEntries(entries);
}

/** Test-only reset: empties the list in the live store *and* in the injected storage. */
export function resetRecentDocumentsForTests(
  storage: RecentDocumentsStorage | null = recentDocumentsStorage(),
): void {
  clearRecentDocuments(storage);
  useRecentDocuments.setState({ entries: [] });
}

// ---------------------------------------------------------------------------------------------
// The shell's list is the authority on desktop
// ---------------------------------------------------------------------------------------------

/**
 * Re-reads the shell's bounded recent list and makes it the live one (issue #478).
 *
 * The shell is the only component allowed to decide which paths a recent row may name, so this is
 * a *sync*, not a merge: a path the shell no longer reports — deleted, moved, or never granted —
 * leaves the menu here even if this browser profile still has it stored. Entries this device
 * already knew keep their title and timestamp; a path the web layer has not seen before (a session
 * before this change, or another profile) is dated now, which puts it at the top rather than
 * silently last.
 *
 * In a browser, or against a shell that predates the protocol, the stored list is returned
 * untouched. Never throws: a failed refresh must not break a launch.
 */
export async function refreshRecentDocumentsFromShell(): Promise<RecentDocumentEntry[]> {
  const bridge = desktopRecentBridge();
  if (bridge === null) return currentRecentDocuments();

  let listed: string[] | null;
  try {
    listed = await bridge.listRecent();
  } catch (error) {
    console.warn("Could not read the shell's recent documents:", error);
    return currentRecentDocuments();
  }
  if (!Array.isArray(listed)) return currentRecentDocuments();

  const known = new Map(readRecentDocuments().map((entry) => [entry.path.toLowerCase(), entry]));
  const nowIso = new Date().toISOString();
  const next: RecentDocumentEntry[] = [];
  for (const path of listed) {
    if (typeof path !== "string" || path.trim().length === 0) continue;
    const existing = known.get(path.trim().toLowerCase());
    next.push({
      path: path.trim(),
      title: existing?.title ?? fileNameFromPath(path),
      lastOpenedIso: existing?.lastOpenedIso ?? nowIso,
    });
  }
  writeRecentDocuments(next);
  useRecentDocuments.setState({ entries: readRecentDocuments() });
  return currentRecentDocuments();
}

/**
 * Forgets a path in both lists: the web layer's display cache and the shell's persisted one.
 *
 * Both are dropped because either one alone would resurrect the row: a shell entry with no web
 * entry reappears on the next refresh, and a web entry the shell does not know is dropped by it.
 * Returns the remaining list immediately and never rejects — this runs on the failure path of an
 * open, where a second error would replace the message the user needs to read.
 */
export async function forgetRecentDocumentEverywhere(path: string): Promise<RecentDocumentEntry[]> {
  const remaining = forgetRecentDocument(path);
  useRecentDocuments.setState({ entries: remaining });
  const bridge = desktopRecentBridge();
  if (bridge !== null) {
    try {
      await bridge.forgetRecent(path);
    } catch (error) {
      console.warn("Could not forget a recent document in the shell:", error);
    }
  }
  return remaining;
}

/** Empties both lists (File → Open Recent → Clear recent documents). */
export async function clearRecentDocumentsEverywhere(): Promise<void> {
  useRecentDocuments.getState().clear();
  const bridge = desktopRecentBridge();
  if (bridge === null) return;
  try {
    await bridge.clearRecent();
  } catch (error) {
    console.warn("Could not clear the shell's recent documents:", error);
  }
}
