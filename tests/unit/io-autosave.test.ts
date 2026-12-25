/**
 * Unit tests for the crash-recovery autosave: the schema-versioned record, restore validation and
 * the debounced writer. Everything runs against the in-memory store, so no browser and no
 * fake-indexeddb package are involved — which is the point of keeping IndexedDB behind
 * `AutosaveStore`.
 */
import { sha256Hex } from "@opub/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AUTOSAVE_DELAY_MS,
  AUTOSAVE_SCHEMA_VERSION,
  AutosaveError,
  createAutosaveRecord,
  createDebouncedAutosave,
  createMemoryAutosaveStore,
  isAutosaveRecord,
  reviveAutosave,
  type AutosaveRecord,
  type AutosaveStore,
} from "../../apps/web/src/io/autosave.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const FIXED_TIME = new Date("2026-12-21T12:00:00.000Z");

function documentWithAsset() {
  const document = createStarterDocument();
  const bytes = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
  return {
    document: {
      ...document,
      assets: {
        asset_logo: {
          id: "asset_logo",
          filename: "logo.svg",
          mimeType: "image/svg+xml" as const,
          sha256: sha256Hex(bytes),
        },
      },
    },
    assets: { asset_logo: bytes },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("autosave record", () => {
  it("stamps the envelope version, slot key and an ISO timestamp from the injected clock", () => {
    const document = createStarterDocument();
    const record = createAutosaveRecord(document, {}, { now: () => FIXED_TIME });

    expect(record.schemaVersion).toBe(AUTOSAVE_SCHEMA_VERSION);
    expect(record.key).toBe("current");
    expect(record.savedAtIso).toBe(FIXED_TIME.toISOString());
    expect(record.document).toBe(document);
    expect(record.assets).toEqual({});
  });

  it("takes a shallow copy of the assets map so later edits cannot mutate the snapshot", () => {
    const { assets } = documentWithAsset();
    const record = createAutosaveRecord(createStarterDocument(), assets, { now: () => FIXED_TIME });
    delete (assets as Partial<typeof assets>).asset_logo;
    expect(Object.keys(record.assets)).toEqual(["asset_logo"]);
  });

  it("accepts its own record and rejects other envelope versions or missing fields", () => {
    const record = createAutosaveRecord(createStarterDocument(), {}, { now: () => FIXED_TIME });
    expect(isAutosaveRecord(record)).toBe(true);
    expect(isAutosaveRecord({ ...record, schemaVersion: 2 })).toBe(false);
    expect(isAutosaveRecord({ ...record, savedAtIso: "not a date" })).toBe(false);
    expect(isAutosaveRecord({ ...record, document: undefined })).toBe(false);
    expect(isAutosaveRecord(null)).toBe(false);
    expect(isAutosaveRecord("nope")).toBe(false);
  });
});

describe("reviveAutosave", () => {
  it("returns the document (re-validated by the schema) and its asset bytes", () => {
    const { document, assets } = documentWithAsset();
    const record = createAutosaveRecord(document, assets, { now: () => FIXED_TIME });
    const revived = reviveAutosave(record);

    expect(revived.document.title).toBe(document.title);
    expect(revived.document.pages.length).toBe(document.pages.length);
    expect(revived.assets.asset_logo).toBe(assets.asset_logo);
  });

  it("rejects a record from another envelope version with a named code", () => {
    const record = { ...createAutosaveRecord(createStarterDocument(), {}), schemaVersion: 99 };
    expect(() => reviveAutosave(record)).toThrowError(AutosaveError);
    try {
      reviveAutosave(record);
    } catch (error) {
      expect((error as AutosaveError).code).toBe("unsupported-autosave-version");
    }
  });

  it("rejects a record whose document no longer validates", () => {
    const record = createAutosaveRecord(createStarterDocument(), {});
    const broken = {
      ...record,
      document: { ...record.document, pages: [] },
    };
    expect(() => reviveAutosave(broken)).toThrowError(AutosaveError);
    try {
      reviveAutosave(broken);
    } catch (error) {
      expect((error as AutosaveError).code).toBe("malformed-autosave");
    }
  });

  it("rejects asset entries that are not byte arrays", () => {
    const record = createAutosaveRecord(createStarterDocument(), {});
    const broken = { ...record, assets: { asset_logo: "not bytes" } };
    expect(() => reviveAutosave(broken)).toThrowError(/not a byte array/);
  });
});

describe("memory autosave store", () => {
  it("round-trips through structured clone and clears", async () => {
    const store = createMemoryAutosaveStore();
    const { document, assets } = documentWithAsset();
    const record = createAutosaveRecord(document, assets, { now: () => FIXED_TIME });

    expect(await store.load()).toBeUndefined();
    await store.save(record);
    const loaded = await store.load();
    expect(isAutosaveRecord(loaded)).toBe(true);
    expect((loaded as AutosaveRecord).savedAtIso).toBe(FIXED_TIME.toISOString());
    expect((loaded as AutosaveRecord).assets.asset_logo).toBeInstanceOf(Uint8Array);

    await store.clear();
    expect(await store.load()).toBeUndefined();
  });
});

describe("debounced autosave", () => {
  function recordingStore() {
    const saves: AutosaveRecord[] = [];
    const store: AutosaveStore = {
      load: () => Promise.resolve(undefined),
      save: (record) => {
        saves.push(record);
        return Promise.resolve();
      },
      clear: () => Promise.resolve(),
    };
    return { saves, store };
  }

  it("writes one snapshot per quiet period, keeping only the latest edit", async () => {
    vi.useFakeTimers();
    const { saves, store } = recordingStore();
    const debounced = createDebouncedAutosave(store, { now: () => FIXED_TIME });

    const first = createStarterDocument({ title: "First" });
    const second = createStarterDocument({ title: "Second" });
    debounced.schedule(first, {});
    vi.advanceTimersByTime(AUTOSAVE_DELAY_MS - 1);
    debounced.schedule(second, {});
    expect(debounced.pending).toBe(true);

    vi.advanceTimersByTime(AUTOSAVE_DELAY_MS - 1);
    expect(saves).toEqual([]);
    vi.advanceTimersByTime(1);
    await vi.runAllTimersAsync();

    expect(saves).toHaveLength(1);
    expect(saves[0]?.document.title).toBe("Second");
    expect(debounced.pending).toBe(false);
  });

  it("flush() writes immediately and resolves after the store has the snapshot", async () => {
    const { saves, store } = recordingStore();
    const debounced = createDebouncedAutosave(store, { now: () => FIXED_TIME });
    debounced.schedule(createStarterDocument({ title: "Unsaved" }), {});

    await debounced.flush();
    expect(saves.map((record) => record.document.title)).toEqual(["Unsaved"]);
    expect(debounced.pending).toBe(false);
  });

  it("cancel() drops the pending snapshot without writing", async () => {
    vi.useFakeTimers();
    const { saves, store } = recordingStore();
    const debounced = createDebouncedAutosave(store, { now: () => FIXED_TIME });
    debounced.schedule(createStarterDocument(), {});
    debounced.cancel();
    vi.advanceTimersByTime(AUTOSAVE_DELAY_MS * 2);
    expect(saves).toEqual([]);
    expect(debounced.pending).toBe(false);
  });

  it("serializes writes so a slow store cannot be overtaken by a newer snapshot", async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const store: AutosaveStore = {
      load: () => Promise.resolve(undefined),
      save: (record) =>
        new Promise<void>((resolve) => {
          order.push(`start:${record.document.title}`);
          if (order.length === 1) {
            releaseFirst = () => {
              order.push("end:first");
              resolve();
            };
          } else {
            order.push(`end:${record.document.title}`);
            resolve();
          }
        }),
      clear: () => Promise.resolve(),
    };
    const debounced = createDebouncedAutosave(store, { now: () => FIXED_TIME });

    debounced.schedule(createStarterDocument({ title: "first" }), {});
    const firstFlush = debounced.flush();
    debounced.schedule(createStarterDocument({ title: "second" }), {});
    const secondFlush = debounced.flush();

    // Let the first queued write start; the second must still be parked behind it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["start:first"]);
    releaseFirst?.();
    await Promise.all([firstFlush, secondFlush]);
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
  });

  it("reports write failures through onError instead of rejecting", async () => {
    const errors: unknown[] = [];
    const store: AutosaveStore = {
      load: () => Promise.resolve(undefined),
      save: () => Promise.reject(new Error("quota exceeded")),
      clear: () => Promise.resolve(),
    };
    const debounced = createDebouncedAutosave(store, {
      now: () => FIXED_TIME,
      onError: (error) => errors.push(error),
    });
    debounced.schedule(createStarterDocument(), {});
    await debounced.flush();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("quota exceeded");
  });
});
