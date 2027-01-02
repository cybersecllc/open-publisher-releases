/**
 * The file-association half of the desktop shell: a `.opub` the OS hands the app must open.
 *
 * the development repository's M6-GATE page row 6 recorded the gap this closes: `tauri.conf.json` associates `.opub`,
 * `lib.rs` parses the argv/`RunEvent::Opened` path into `take_pending_document`, and `bridge.js`
 * announces it on `opub://open-path` — but nothing in `apps/web` subscribed, so a double-click in
 * Explorer would launch a window showing the blank document. These tests pin both directions:
 *
 *   - the hand-off reaches `openOpubFromDesktopPath`, which reads the bytes the shell returns and
 *     runs the same validator as every other open, so the document is replaced only when the
 *     archive parses;
 *   - an unreadable file, a non-archive, a blank path and a request that arrives mid-open are all
 *     non-events for the working document, and the failure is the same error dialog the dialog
 *     path raises;
 *   - `watchDesktopOpenRequests` uses one channel — `bridge.onOpen` when the bridge is there,
 *     the `opub:open-document` DOM event when it is not — so the OS hand-off is delivered once.
 *
 * No DOM is available (Vitest runs `environment: "node"`), so the event channel is exercised with
 * a real `EventTarget`, which is the same interface `window` exposes.
 */
import { serializeOpub } from "@opub/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import {
  setDesktopBridgeForTests,
  watchDesktopOpenRequests,
  type OpubDesktopBridge,
} from "../../apps/web/src/io/desktop.js";
import {
  installDesktopOpenHandling,
  openOpubFromDesktopPath,
  resetIoSessionForTests,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";

const TITLE = "Q3 Newsletter";
const ASSOCIATED_PATH = "C:\\Users\\ada\\Documents\\Q3 Newsletter.opub";

function documentBytes(): Uint8Array {
  return serializeOpub({
    document: createBlankDocument({ title: TITLE }),
    assets: {},
    appVersion: "0.0.0",
    now: () => new Date(0),
  });
}

/** `bridge.js` with only the byte commands an open needs; dialogs are the cancelled default. */
function fakeBridge(overrides: Partial<OpubDesktopBridge> = {}): OpubDesktopBridge {
  return {
    isDesktop: true,
    currentPath: null,
    open: vi.fn(async () => null),
    saveAs: vi.fn(async () => null),
    readDocument: vi.fn(async () => documentBytes()),
    writeDocument: vi.fn(async () => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  resetIoSessionForTests();
  setDesktopBridgeForTests(null);
  useDocumentStore.getState().setDocument(createBlankDocument({ title: "Untitled" }));
  useAssetStore.getState().setAssets({});
});

describe("open the path the shell handed over", () => {
  it("reads the associated path and replaces the document through the normal validator", async () => {
    const bridge = fakeBridge();
    setDesktopBridgeForTests(bridge);
    const before = useDocumentStore.getState().document;

    await expect(openOpubFromDesktopPath(bridge, ASSOCIATED_PATH)).resolves.toBe(true);

    expect(bridge.readDocument).toHaveBeenCalledWith(ASSOCIATED_PATH);
    // No dialog was shown: the OS chose the file, the user chose nothing.
    expect(bridge.open).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().document).not.toBe(before);
    expect(useDocumentStore.getState().document.title).toBe(TITLE);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });

  it("reports an unreadable associated file and leaves the document alone", async () => {
    const before = useDocumentStore.getState().document;
    const bridge = fakeBridge({
      readDocument: vi.fn(async () => {
        throw new Error("no such file: C:\\Users\\ada\\Documents\\Q3 Newsletter.opub");
      }),
    });

    await expect(openOpubFromDesktopPath(bridge, ASSOCIATED_PATH)).resolves.toBe(false);

    const dialog = useIoStore.getState().dialog;
    expect(dialog?.kind).toBe("error");
    expect(dialog?.kind === "error" ? dialog.message : "").toContain("Q3 Newsletter.opub");
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useIoStore.getState().lastSavedAtIso).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });

  it("rejects a file that is not an .opub archive without touching the document", async () => {
    const before = useDocumentStore.getState().document;
    const bridge = fakeBridge({
      readDocument: vi.fn(async () => new TextEncoder().encode("not a zip archive")),
    });

    await expect(
      openOpubFromDesktopPath(bridge, "C:\\Users\\ada\\Desktop\\notes.txt"),
    ).resolves.toBe(false);

    expect(useIoStore.getState().dialog?.kind).toBe("error");
    expect(useDocumentStore.getState().document).toBe(before);
  });

  it("ignores a blank path instead of asking the shell to read it", async () => {
    const bridge = fakeBridge();

    await expect(openOpubFromDesktopPath(bridge, "   ")).resolves.toBe(false);

    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(useIoStore.getState().dialog).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });

  it("drops a hand-off that arrives while an open is already in flight", async () => {
    const before = useDocumentStore.getState().document;
    const bridge = fakeBridge();
    useIoStore.getState().setBusy(true);

    await expect(openOpubFromDesktopPath(bridge, ASSOCIATED_PATH)).resolves.toBe(false);

    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().document).toBe(before);
  });
});

describe("watchDesktopOpenRequests", () => {
  it("delivers the path through bridge.onOpen, which replays the last hand-off", () => {
    const handler = vi.fn();
    let listener: ((path: string) => void) | undefined;
    const bridge = fakeBridge({
      onOpen: vi.fn((callback: (path: string) => void) => {
        listener = callback;
        // bridge.js replays `lastPath` at registration; a cold-start association depends on it.
        callback("C:\\docs\\cold-start.opub");
        return () => {
          listener = undefined;
        };
      }),
    });
    setDesktopBridgeForTests(bridge);

    const stop = watchDesktopOpenRequests(handler, new EventTarget());

    expect(handler).toHaveBeenCalledWith("C:\\docs\\cold-start.opub");
    listener?.("C:\\docs\\second.opub");
    expect(handler).toHaveBeenLastCalledWith("C:\\docs\\second.opub");

    stop();
    expect(bridge.onOpen).toHaveBeenCalledTimes(1);
    // The unsubscribe returned by the bridge removed the callback.
    expect(listener).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("falls back to the opub:open-document event when the bridge has not loaded yet", () => {
    const handler = vi.fn();
    const bus = new EventTarget();

    const stop = watchDesktopOpenRequests(handler, bus);
    bus.dispatchEvent(
      new CustomEvent("opub:open-document", { detail: { path: "/home/ada/q3.opub" } }),
    );

    expect(handler).toHaveBeenCalledWith("/home/ada/q3.opub");

    stop();
    bus.dispatchEvent(
      new CustomEvent("opub:open-document", { detail: { path: "/home/ada/q4.opub" } }),
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("drops a malformed payload rather than handing it to the reader", () => {
    const handler = vi.fn();
    const bus = new EventTarget();
    watchDesktopOpenRequests(handler, bus);

    for (const detail of [{}, { path: "" }, { path: "  " }, { path: 42 }, undefined]) {
      bus.dispatchEvent(new CustomEvent("opub:open-document", { detail }));
    }

    expect(handler).not.toHaveBeenCalled();
  });

  it("uses the event channel when the bridge is present but has no onOpen", () => {
    const handler = vi.fn();
    const bus = new EventTarget();
    const bridge = fakeBridge();
    delete (bridge as { onOpen?: unknown }).onOpen;
    setDesktopBridgeForTests(bridge);

    watchDesktopOpenRequests(handler, bus);
    bus.dispatchEvent(new CustomEvent("opub:open-document", { detail: { path: "/tmp/a.opub" } }));

    expect(handler).toHaveBeenCalledWith("/tmp/a.opub");
  });

  it("does not subscribe twice to the same hand-off", () => {
    // bridge.js announces on both channels (`onOpen` callbacks *and* the DOM event); a watcher
    // that listened to both would open the file twice and flash two parse errors.
    const handler = vi.fn();
    const bus = new EventTarget();
    const bridge = fakeBridge({ onOpen: vi.fn(() => () => {}) });
    setDesktopBridgeForTests(bridge);

    watchDesktopOpenRequests(handler, bus);
    bus.dispatchEvent(new CustomEvent("opub:open-document", { detail: { path: "/tmp/a.opub" } }));

    expect(handler).not.toHaveBeenCalled();
  });
});
describe("installDesktopOpenHandling", () => {
  it("opens the document the shell announces on bridge.onOpen", async () => {
    // This is the exact function `OpubIo` mounts, so the subscription and the reader are covered
    // together: a path the OS handed over ends up as the working document.
    let announce: ((path: string) => void) | undefined;
    const bridge = fakeBridge({
      onOpen: vi.fn((callback: (path: string) => void) => {
        announce = callback;
        return () => undefined;
      }),
    });
    setDesktopBridgeForTests(bridge);

    const stop = installDesktopOpenHandling(new EventTarget());
    announce?.(ASSOCIATED_PATH);
    await vi.waitFor(() => expect(useDocumentStore.getState().document.title).toBe(TITLE));

    expect(bridge.readDocument).toHaveBeenCalledWith(ASSOCIATED_PATH);
    expect(useIoStore.getState().dialog).toBeNull();
    stop();
  });

  it("opens the document announced on the DOM event when the bridge loads late", async () => {
    const bus = new EventTarget();
    const stop = installDesktopOpenHandling(bus);

    // The app mounted first; the bridge (and with it the byte commands) appears only now.
    const bridge = fakeBridge();
    setDesktopBridgeForTests(bridge);
    bus.dispatchEvent(
      new CustomEvent("opub:open-document", { detail: { path: "/home/ada/handed.opub" } }),
    );

    await vi.waitFor(() => expect(useDocumentStore.getState().document.title).toBe(TITLE));
    expect(bridge.readDocument).toHaveBeenCalledWith("/home/ada/handed.opub");
    stop();
  });

  it("ignores a hand-off in a browser, where nothing can read the path", async () => {
    const bus = new EventTarget();
    const stop = installDesktopOpenHandling(bus);
    const before = useDocumentStore.getState().document;

    bus.dispatchEvent(new CustomEvent("opub:open-document", { detail: { path: "/tmp/a.opub" } }));

    expect(useDocumentStore.getState().document).toBe(before);
    expect(useIoStore.getState().dialog).toBeNull();
    stop();
  });
});
