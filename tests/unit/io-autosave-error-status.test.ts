/**
 * Autosave failure surfacing (issue #151, item 3): a write that fails must reach the status bar.
 *
 * Autosave never raises a dialog (losing the snapshot is not a reason to interrupt editing), but a
 * silent failure means the user finds out only when recovery does not work. `startAutosave` records
 * the failure in the IO store, and `StatusBar` renders it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AutosaveStore } from "../../apps/web/src/io/autosave.js";
import {
  resetIoSessionForTests,
  setAutosaveStore,
  startAutosave,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

function failingStore(message: string): AutosaveStore {
  return {
    load: () => Promise.resolve(undefined),
    save: () => Promise.reject(new Error(message)),
    clear: () => Promise.resolve(),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    visibilityState: "visible",
  });
  resetIoSessionForTests();
});

afterEach(() => {
  resetIoSessionForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("autosave failure reaches the status bar", () => {
  it("records the write error in the IO store", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setAutosaveStore(failingStore("QuotaExceededError"));
    const stop = startAutosave({ delayMs: 0 });
    try {
      // The first snapshot follows an edit, not the mount (issue #238), so make one.
      useDocumentStore.getState().executeCommand({
        type: "SetPageSetup",
        pageSetup: { facingPages: true },
      });
      await vi.waitFor(() => {
        expect(useIoStore.getState().autosaveError).toBe("QuotaExceededError");
      });
    } finally {
      stop();
    }
  });

  it("clears the error once a later snapshot is written", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    useIoStore.getState().setAutosaveError("QuotaExceededError");
    useIoStore.getState().markAutosaved("2026-12-22T09:00:00.000Z");
    expect(useIoStore.getState().autosaveError).toBeNull();
  });
});
