/**
 * Autosave lifecycle: clean launches, clean saves and real crash recovery (issue #238).
 *
 * Three false prompts are pinned here:
 *   - `startAutosave` used to schedule a snapshot at mount, so an untouched starter document was
 *     written to `opub-autosave/current` on every launch. Now the first snapshot follows an edit
 *     (a document change that keeps the id, i.e. a command/undo/redo), and a programmatic
 *     replacement (open, template, New, restore) is not an edit either.
 *   - A successful save used to leave the snapshot behind, so a cleanly saved document came back as
 *     "crash recovery". Every save path now drops the slot.
 *   - The restore probe offered any stored record, including an empty or starter-identical one.
 *     Only real interrupted work raises the prompt.
 *
 * No browser: `startAutosave` touches `window`/`document`, so the test installs minimal stubs. The
 * store is a recording fake, so "did autosave write?" is a plain array check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createAutosaveRecord,
  type AutosaveRecord,
  type AutosaveStore,
} from "../../apps/web/src/io/autosave.js";
import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../../apps/web/src/io/desktop.js";
import {
  getCurrentFilePath,
  probeAutosaveForRestore,
  resetIoSessionForTests,
  restoreAutosave,
  saveDocument,
  saveDocumentToDesktop,
  setAutosaveStore,
  setCurrentFilePath,
  startAutosaveAfterRestore,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const FIXED_TIME = new Date("2026-12-21T12:00:00.000Z");
const SAVED_AS_PATH = "/home/ada/docs/q3-copy.opub";

/** A store that records every `save` call, and can be pre-seeded with a snapshot to restore. */
function recordingStore(
  initial?: AutosaveRecord,
): AutosaveStore & { saves: AutosaveRecord[]; peek: () => unknown } {
  const saves: AutosaveRecord[] = [];
  let current: unknown = initial;
  return {
    saves,
    load: () => Promise.resolve(current),
    save: (record) => {
      saves.push(record);
      current = record;
      return Promise.resolve();
    },
    clear: () => {
      current = undefined;
      return Promise.resolve();
    },
    peek: () => current,
  };
}

function fakeBridge(overrides: Partial<OpubDesktopBridge> = {}): OpubDesktopBridge {
  return {
    isDesktop: true,
    currentPath: null,
    open: vi.fn(async () => null),
    saveAs: vi.fn(async () => null),
    readDocument: vi.fn(async () => new Uint8Array()),
    writeDocument: vi.fn(async () => undefined),
    ...overrides,
  };
}

/** One real edit through the command engine: the id stays, the document is replaced. */
function editDocument(): void {
  useDocumentStore.getState().executeCommand({
    type: "SetPageSetup",
    pageSetup: { facingPages: true },
  });
}

let stopAutosave: (() => void) | undefined;

beforeEach(() => {
  // Minimal browser surface for `startAutosave`: it only adds/removes listeners and reads
  // `visibilityState`. Nothing dispatches, so the effect never fires.
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    visibilityState: "visible",
  });
  resetIoSessionForTests();
  setDesktopBridgeForTests(null);
  useDocumentStore.getState().setDocument(createStarterDocument());
});

afterEach(() => {
  stopAutosave?.();
  stopAutosave = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetIoSessionForTests();
});

describe("clean launch writes no snapshot", () => {
  it("starts autosave after a clean probe without touching the slot", async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(store.saves).toHaveLength(0);
    expect(store.peek()).toBeUndefined();
  });

  it("snapshots the document once it is edited, through the quiet period", async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(0);

    editDocument();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(store.saves).toHaveLength(1);
    expect(store.saves[0]?.document.pageSetup.facingPages).toBe(true);
    expect(useIoStore.getState().autosavedAtIso).not.toBeNull();
  });

  it("does not snapshot a programmatic document replacement", async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    useDocumentStore.getState().setDocument(createStarterDocument({ title: "Opened File" }));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(store.saves).toHaveLength(0);
    expect(store.peek()).toBeUndefined();
  });
});

describe("a successful save clears the recovery slot", () => {
  it("clears after an in-place desktop write", async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(0);

    editDocument();
    expect(useDocumentStore.getState().document.pageSetup.facingPages).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(1);

    setCurrentFilePath(SAVED_AS_PATH);
    const bridge = fakeBridge();
    setDesktopBridgeForTests(bridge);

    await expect(saveDocumentToDesktop(bridge)).resolves.toBe(true);
    expect(bridge.saveAs).not.toHaveBeenCalled();
    expect(bridge.writeDocument).toHaveBeenCalledWith(SAVED_AS_PATH, expect.any(Uint8Array));
    expect(getCurrentFilePath()).toBe(SAVED_AS_PATH);
    await vi.waitFor(() => expect(store.peek()).toBeUndefined());
    expect(useIoStore.getState().autosavedAtIso).toBeNull();
  });

  it("clears after a prompt-then-write desktop save", async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(0);

    editDocument();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(1);

    const bridge = fakeBridge({ saveAs: vi.fn(async () => SAVED_AS_PATH) });
    setDesktopBridgeForTests(bridge);

    await expect(saveDocumentToDesktop(bridge)).resolves.toBe(true);
    expect(bridge.saveAs).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(store.peek()).toBeUndefined());
    expect(useIoStore.getState().autosavedAtIso).toBeNull();
  });

  it("clears after the browser download save", async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(0);

    editDocument();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(1);

    // `downloadBytes` needs a real DOM; with `document` gone it is the documented no-op and the save
    // still records itself through the same store.
    stopAutosave?.();
    stopAutosave = undefined;
    vi.stubGlobal("document", undefined);

    saveDocument();
    await vi.waitFor(() => expect(store.peek()).toBeUndefined());
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().autosavedAtIso).toBeNull();
  });
});

describe("restore is offered only for real interrupted work", () => {
  it("ignores and clears a starter-identical snapshot", async () => {
    const store = recordingStore(
      createAutosaveRecord(createStarterDocument(), {}, { now: () => FIXED_TIME }),
    );
    setAutosaveStore(store);

    await probeAutosaveForRestore();

    expect(useIoStore.getState().dialog).toBeNull();
    expect(store.peek()).toBeUndefined();
  });

  it("ignores and clears an empty snapshot", async () => {
    const store = recordingStore(
      createAutosaveRecord(createBlankDocument(), {}, { now: () => FIXED_TIME }),
    );
    setAutosaveStore(store);

    await probeAutosaveForRestore();

    expect(useIoStore.getState().dialog).toBeNull();
    expect(store.peek()).toBeUndefined();
  });

  it("offers a snapshot that differs from the launched document", async () => {
    const saved = createAutosaveRecord(
      createStarterDocument({ title: "Recovered Draft" }),
      {},
      { now: () => FIXED_TIME },
    );
    const store = recordingStore(saved);
    setAutosaveStore(store);

    await probeAutosaveForRestore();

    const dialog = useIoStore.getState().dialog;
    expect(dialog?.kind).toBe("restore");
    expect(dialog?.kind === "restore" ? dialog.documentTitle : "").toBe("Recovered Draft");
    expect(store.peek()).toBe(saved);

    expect(restoreAutosave()).toBe(true);
    expect(useDocumentStore.getState().document.title).toBe("Recovered Draft");
    expect(useIoStore.getState().dialog).toBeNull();
  });

  it("offers a snapshot whose only work is an added page, not objects", async () => {
    // A page is real work on an objectless document: the predicate must not treat it as empty.
    const launched = createStarterDocument();
    useDocumentStore.getState().setDocument(launched);
    const withPage = structuredClone(launched);
    withPage.pages.push({ ...withPage.pages[0], id: "page_2" } as (typeof withPage.pages)[0]);
    withPage.title = "Recovered Draft";
    const saved = createAutosaveRecord(withPage, {}, { now: () => FIXED_TIME });
    const store = recordingStore(saved);
    setAutosaveStore(store);

    await probeAutosaveForRestore();

    expect(useIoStore.getState().dialog?.kind).toBe("restore");
    expect(store.peek()).toBe(saved);
  });

  it("does not hold autosave open behind a prompt that was never raised", async () => {
    vi.useFakeTimers();
    const store = recordingStore(
      createAutosaveRecord(createStarterDocument(), {}, { now: () => FIXED_TIME }),
    );
    setAutosaveStore(store);

    stopAutosave = startAutosaveAfterRestore({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useIoStore.getState().dialog).toBeNull();

    editDocument();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.saves).toHaveLength(1);
  });
});
