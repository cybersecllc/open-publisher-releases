/**
 * Restore-prompt dismissal (issue #151, item 2): Escape must not delete the autosave.
 *
 * `discardAutosave` (the "No, start fresh" button) clears the stored snapshot on purpose.
 * `dismissRestorePrompt` (Escape / backdrop) must leave it on disk for a later launch. These tests
 * pin that distinction at the session layer, where the store is observable — the focus-order part of
 * the item is a component concern covered by the E2E suite in CI.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAutosaveRecord } from "../../apps/web/src/io/autosave.js";
import {
  discardAutosave,
  dismissRestorePrompt,
  probeAutosaveForRestore,
  resetIoSessionForTests,
  setAutosaveStore,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const FIXED_TIME = new Date("2026-12-21T12:00:00.000Z");

function seededStore() {
  let current: unknown = createAutosaveRecord(
    createStarterDocument({ title: "Recovered Draft" }),
    {},
    { now: () => FIXED_TIME },
  );
  const clears: number[] = [];
  const store = {
    load: () => Promise.resolve(current),
    save: (record: unknown) => {
      current = record;
      return Promise.resolve();
    },
    clear: () => {
      clears.push(1);
      current = undefined;
      return Promise.resolve();
    },
  };
  return { store, clears, snapshot: () => current };
}

beforeEach(() => {
  resetIoSessionForTests();
});

afterEach(() => {
  resetIoSessionForTests();
});

describe("restore-prompt dismissal vs discard", () => {
  it("dismiss (Escape) keeps the stored snapshot and closes the prompt", async () => {
    const { store, clears, snapshot } = seededStore();
    setAutosaveStore(store);
    await probeAutosaveForRestore();
    expect(useIoStore.getState().dialog?.kind).toBe("restore");

    const before = snapshot();
    dismissRestorePrompt();

    expect(useIoStore.getState().dialog).toBeNull();
    expect(clears).toHaveLength(0);
    expect(snapshot()).toBe(before);
  });

  it("discard (No, start fresh) clears the stored snapshot", async () => {
    const { store, clears, snapshot } = seededStore();
    setAutosaveStore(store);
    await probeAutosaveForRestore();

    discardAutosave();
    await Promise.resolve();

    expect(useIoStore.getState().dialog).toBeNull();
    expect(clears.length).toBeGreaterThan(0);
    expect(snapshot()).toBeUndefined();
  });
});
