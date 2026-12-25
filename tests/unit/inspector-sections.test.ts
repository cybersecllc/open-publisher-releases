/**
 * Inspector section collapse state (issue #216).
 *
 * The open/closed state is UI state, so its contract lives in `inspectorSections.ts`: every section
 * defaults open, a toggle flips exactly one section, and a stored snapshot round-trips through a
 * `StorageLike`. The fake below is the same Map-backed shape the runtime uses, minus the browser, so
 * these are the assertions that can run without Chromium.
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  INSPECTOR_SECTION_IDS,
  INSPECTOR_SECTION_STORAGE_KEY,
  currentSectionState,
  decodeSectionState,
  defaultSectionState,
  encodeSectionState,
  readSectionState,
  setSectionOpen,
  toggleSection,
  toggleSectionState,
  writeSectionState,
} from "../../apps/web/src/components/inspectorSections.js";
import type { StorageLike } from "../../apps/web/src/components/inspectorSections.js";

class MapStorage implements StorageLike {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

describe("inspector section defaults", () => {
  it("opens every section, and only the declared ids", () => {
    const state = defaultSectionState();
    expect(Object.keys(state).sort()).toEqual([...INSPECTOR_SECTION_IDS].sort());
    for (const id of INSPECTOR_SECTION_IDS) expect(state[id]).toBe(true);
  });

  it("decodes nothing, broken JSON and unknown ids as open", () => {
    expect(decodeSectionState(null)).toEqual(defaultSectionState());
    expect(decodeSectionState("{ not json")).toEqual(defaultSectionState());
    expect(decodeSectionState('"closed"')).toEqual(defaultSectionState());
    expect(decodeSectionState('{"styles":false,"futurePanel":false}')).toEqual({
      ...defaultSectionState(),
      styles: false,
    });
  });

  it("ignores non-boolean values for a known section", () => {
    expect(decodeSectionState('{"styles":"false"}')).toEqual(defaultSectionState());
  });
});

describe("toggling", () => {
  it("flips only the requested section and leaves the input untouched", () => {
    const open = defaultSectionState();
    const closed = toggleSectionState(open, "styles");
    expect(closed.styles).toBe(false);
    expect(open.styles).toBe(true);
    for (const id of INSPECTOR_SECTION_IDS) {
      if (id !== "styles") expect(closed[id]).toBe(open[id]);
    }
    expect(toggleSectionState(closed, "styles")).toEqual(defaultSectionState());
  });
});

describe("persistence", () => {
  it("round-trips a snapshot through encode/decode", () => {
    const state = toggleSectionState(defaultSectionState(), "styles");
    expect(decodeSectionState(encodeSectionState(state))).toEqual(state);
  });

  it("writes to and reads back from a Map-backed StorageLike", () => {
    const storage = new MapStorage();
    const stored = { ...defaultSectionState(), styles: false, pageNumbers: false };

    writeSectionState(storage, stored);
    expect(storage.getItem(INSPECTOR_SECTION_STORAGE_KEY)).not.toBeNull();
    expect(readSectionState(storage)).toEqual(stored);
  });

  it("falls back to open when the key is absent or storage is denied", () => {
    expect(readSectionState(new MapStorage())).toEqual(defaultSectionState());
    expect(readSectionState(null)).toEqual(defaultSectionState());

    const throwing: StorageLike = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readSectionState(throwing)).toEqual(defaultSectionState());
    writeSectionState(throwing, toggleSectionState(defaultSectionState(), "styles"));
  });
});

describe("runtime snapshot", () => {
  beforeEach(() => {
    // The node test environment has no `localStorage`, so the snapshot starts from defaults.
    for (const id of INSPECTOR_SECTION_IDS) setSectionOpen(id, true);
  });

  it("starts open and toggles in place", () => {
    expect(currentSectionState()).toEqual(defaultSectionState());
    toggleSection("styles");
    expect(currentSectionState().styles).toBe(false);
    expect(currentSectionState()).not.toEqual(defaultSectionState());
  });

  it("reopening restores the default snapshot", () => {
    toggleSection("document");
    setSectionOpen("document", true);
    expect(currentSectionState()).toEqual(defaultSectionState());
  });
});
