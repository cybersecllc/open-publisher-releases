/**
 * Collapse state for the Inspector sections (issue #216).
 *
 * Whether a panel is open is UI state, not document state: it never enters the `.opub` schema and
 * never travels through the command engine. It is remembered across re-renders and page switches
 * because there is one module-level snapshot, mirrored into `localStorage` under
 * `INSPECTOR_SECTION_STORAGE_KEY` so even a reload restores the layout the user left.
 *
 * The storage half is pure and takes a `StorageLike`, which lets the unit tests drive it with a
 * Map-backed fake. The runtime half wraps the same snapshot in `useSyncExternalStore`, so every
 * mounted section re-renders from that one value rather than from its own copy.
 */
import { useSyncExternalStore } from "react";

export type InspectorSectionId =
  "selection" | "textFrames" | "pageNumbers" | "styles" | "arrange" | "document";

export type InspectorSectionState = Readonly<Record<InspectorSectionId, boolean>>;

/** Panel order, outermost first. */
export const INSPECTOR_SECTION_IDS: readonly InspectorSectionId[] = [
  "selection",
  "textFrames",
  "pageNumbers",
  "styles",
  "arrange",
  "document",
];

export const INSPECTOR_SECTION_STORAGE_KEY = "opub.inspector.sections.open";

/** The slice of `localStorage` this module needs; the tests pass a Map-backed fake. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Every section starts open, so a fresh editor looks exactly as it did before #216. */
export function defaultSectionState(): InspectorSectionState {
  return {
    selection: true,
    textFrames: true,
    pageNumbers: true,
    styles: true,
    arrange: true,
    document: true,
  };
}

export function encodeSectionState(state: InspectorSectionState): string {
  const encoded: Record<string, boolean> = {};
  for (const id of INSPECTOR_SECTION_IDS) encoded[id] = state[id];
  return JSON.stringify(encoded);
}

/**
 * Reads a stored snapshot defensively: anything unreadable, unknown or non-boolean falls back to
 * the default for that section, so a hand-edited or stale key can never hide a whole panel.
 */
export function decodeSectionState(raw: string | null): InspectorSectionState {
  if (raw === null) return defaultSectionState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultSectionState();
  }
  if (typeof parsed !== "object" || parsed === null) return defaultSectionState();
  const state: Record<InspectorSectionId, boolean> = { ...defaultSectionState() };
  const record = parsed as Record<string, unknown>;
  for (const id of INSPECTOR_SECTION_IDS) {
    const value = record[id];
    if (typeof value === "boolean") state[id] = value;
  }
  return state;
}

export function readSectionState(storage: StorageLike | null): InspectorSectionState {
  if (storage === null) return defaultSectionState();
  try {
    return decodeSectionState(storage.getItem(INSPECTOR_SECTION_STORAGE_KEY));
  } catch {
    return defaultSectionState();
  }
}

export function writeSectionState(storage: StorageLike | null, state: InspectorSectionState): void {
  if (storage === null) return;
  try {
    storage.setItem(INSPECTOR_SECTION_STORAGE_KEY, encodeSectionState(state));
  } catch {
    // Storage can be denied (private windows, quota); the in-memory snapshot still tracks it.
  }
}

export function toggleSectionState(
  state: InspectorSectionState,
  id: InspectorSectionId,
): InspectorSectionState {
  return { ...state, [id]: !state[id] };
}

/** `localStorage` can throw on access; treat that as "no persistence", not a crash. */
function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

let snapshot: InspectorSectionState | null = null;
const listeners = new Set<() => void>();

export function currentSectionState(): InspectorSectionState {
  if (snapshot === null) snapshot = readSectionState(browserStorage());
  return snapshot;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function setSectionOpen(id: InspectorSectionId, open: boolean): void {
  const current = currentSectionState();
  if (current[id] === open) return;
  snapshot = { ...current, [id]: open };
  writeSectionState(browserStorage(), snapshot);
  emit();
}

export function toggleSection(id: InspectorSectionId): void {
  setSectionOpen(id, !currentSectionState()[id]);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The open/closed snapshot every `InspectorSection` renders from. */
export function useInspectorSections(): InspectorSectionState {
  return useSyncExternalStore(subscribe, currentSectionState, currentSectionState);
}
