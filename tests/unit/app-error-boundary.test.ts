/**
 * Root error boundary + crash recovery (issue #236).
 *
 * The editor had no `ErrorBoundary` at the React root, so any render/layout exception white-screened
 * the desktop app with no way back. These tests pin the two halves that can be exercised without a
 * browser:
 *   - the fallback screen itself (`role="alert"`, the three actions, the collapsible technical
 *     detail) rendered through `react-dom/server`, which needs no DOM;
 *   - the state transitions around it: an error produces the fallback, a clean state renders the
 *     editor, and "reset to blank" restores a usable store.
 *
 * The boundary's `componentDidCatch` cannot be driven from SSR (the server renderer has no error
 * boundaries), so the fallback is rendered from the same state the boundary would hold after
 * catching — `boundaryStateForError` — rather than by throwing inside a tree.
 */
import { deserializeOpub } from "@opub/core";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  AppErrorBoundary,
  boundaryStateForError,
  initialErrorBoundaryState,
  type AppErrorBoundaryState,
} from "../../apps/web/src/components/AppErrorBoundary.js";
import {
  buildEmergencyBackup,
  downloadEmergencyBackup,
  emergencyBackupFileName,
  recoverFromCrash,
} from "../../apps/web/src/io/emergencyBackup.js";
import {
  resetIoSessionForTests,
  setAutosaveStore,
  startAutosave,
} from "../../apps/web/src/io/session.js";
import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** Renders what the class would render for `state`, without mounting it (see file header). */
function renderBoundary(state: AppErrorBoundaryState, children: ReactNode = null): string {
  const instance = { props: { children }, state } as unknown as AppErrorBoundary;
  const element = AppErrorBoundary.prototype.render.call(instance) as ReactElement;
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  resetIoSessionForTests();
  useDocumentStore.setState({ document: createStarterDocument({ title: "Starter" }) });
  useAssetStore.getState().setAssets({});
});

describe("AppErrorBoundary fallback", () => {
  it("renders an alert recovery screen instead of the editor when a render error is caught", () => {
    const html = renderBoundary(boundaryStateForError(new Error("layoutFor exploded")));

    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="crash-recovery"');
    expect(html).toContain("The editor hit an unexpected error");
    expect(html).toContain('data-testid="crash-download-backup"');
    expect(html).toContain("Download emergency .opub backup");
    expect(html).toContain('data-testid="crash-reset"');
    expect(html).toContain("Reset to blank document");
    expect(html).toContain('data-testid="crash-reload"');
    expect(html).toContain("Reload editor");
    // The cause stays behind a collapsed section, not in the headline.
    expect(html).toContain("<details");
    expect(html).toContain("Technical details");
    expect(html).toContain("layoutFor exploded");
    expect(html).not.toContain('data-testid="app-shell"');
  });

  it("renders the editor untouched while no error has been captured", () => {
    const html = renderBoundary(initialErrorBoundaryState, createElement("div", null, "editor"));

    expect(html).toContain("editor");
    expect(html).not.toContain('role="alert"');
  });

  it("normalises a thrown non-Error value into a message", () => {
    const html = renderBoundary(boundaryStateForError("a string was thrown"));

    expect(html).toContain("a string was thrown");
  });
});

describe("emergency .opub backup", () => {
  it("serialises the live document and its assets into a valid .opub", () => {
    const document = createStarterDocument({ title: "Crash Draft" });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    useDocumentStore.setState({
      document: {
        ...document,
        assets: {
          img_one: {
            id: "img_one",
            filename: "one.png",
            mimeType: "image/png",
            sha256: "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a",
          },
        },
      },
    });
    useAssetStore.getState().setAssets({ img_one: bytes });

    const backup = buildEmergencyBackup();
    expect(backup.fileName).toBe("Crash Draft-recovered.opub");

    const reopened = deserializeOpub(backup.bytes);
    expect(reopened.document.title).toBe("Crash Draft");
    expect(reopened.assets["img_one"]).toEqual(bytes);
  });

  it("derives a distinct file name from the document title", () => {
    expect(emergencyBackupFileName("Quarterly Report")).toBe("Quarterly Report-recovered.opub");
    expect(emergencyBackupFileName("   ")).toBe("Untitled-recovered.opub");
  });

  it("throws instead of producing a broken archive when an asset's bytes are missing", () => {
    useDocumentStore.setState({
      document: {
        ...createStarterDocument({ title: "Broken Asset" }),
        assets: {
          img_gone: {
            id: "img_gone",
            filename: "gone.png",
            mimeType: "image/png",
            sha256: "0".repeat(64),
          },
        },
      },
    });
    useAssetStore.getState().setAssets({});

    expect(() => buildEmergencyBackup()).toThrow(/img_gone|missing-asset-bytes/);
  });

  it("reports that the download could not start outside a browser", () => {
    // Node has no `document`/`URL`, which is exactly the SSR/test path `downloadBytes` guards.
    expect(downloadEmergencyBackup()).toBe(false);
  });
});

describe("reset after a crash", () => {
  it("puts the stores back into a blank, editable state", () => {
    const crashed = createStarterDocument({ title: "Crashed Doc" });
    useDocumentStore.setState({
      document: crashed,
      selectedObjectIds: ["obj_1"],
      textEdit: null,
    });
    useAssetStore.getState().setAssets({ img_one: new Uint8Array([9]) });

    recoverFromCrash();

    const state = useDocumentStore.getState();
    expect(state.document.title).toBe("Untitled");
    expect(state.document.pages).toHaveLength(1);
    expect(state.selectedObjectIds).toEqual([]);
    expect(useAssetStore.getState().assets).toEqual({});
    // A blank document is not a crash: autosave must not immediately flag it for recovery.
    expect(state.canUndo).toBe(false);
  });

  it("flushes the pre-crash edit and keeps it as the stored snapshot", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("document", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visibilityState: "visible",
    });

    const records: { document: { title: string } }[] = [];
    let current: unknown;
    setAutosaveStore({
      load: () => Promise.resolve(current),
      save: (record: unknown) => {
        records.push(record as unknown as { document: { title: string } });
        current = record;
        return Promise.resolve();
      },
      clear: () => {
        current = undefined;
        return Promise.resolve();
      },
    });

    const stop = startAutosave({ delayMs: 50 });
    useDocumentStore.getState().setDocument(createStarterDocument({ title: "Pre-crash edit" }));
    // An autosave snapshot now follows a real *edit*, not a mount: `setDocument` above is a
    // replacement (which deliberately snapshots nothing), so this command is what schedules the
    // debounced write the crash then has to flush.
    useDocumentStore.getState().executeCommand({
      type: "SetPageSetup",
      pageSetup: { facingPages: true },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(records).toHaveLength(1);

    recoverFromCrash();
    await vi.advanceTimersByTimeAsync(100);

    // The reset must not replace the crash snapshot with a blank document...
    expect(records).toHaveLength(1);
    expect(records[0]?.document.title).toBe("Pre-crash edit");

    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
});
