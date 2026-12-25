/**
 * Save in place vs. Save As (issue #214, `docs/SPEC.md` §3.7).
 *
 * The bug: `saveDocument()` always called `bridge.saveAs()`, so `Ctrl/Cmd+S` on a `.opub` that had
 * already been opened or saved reopened the native dialog instead of writing back to the file. The
 * fix is a tracked `currentFilePath` bound to the document id it was recorded for:
 *
 *   - a desktop open records the picked path, and `Ctrl/Cmd+S` writes straight to it — `saveAs`
 *     must not be called again;
 *   - the first `saveAs` (no path yet) records the chosen path, so the next save is in place;
 *   - `saveDocumentAs()` always prompts, then re-points the session at the new file;
 *   - a New / template load replaces the document with a fresh id, which must drop the path rather
 *     than let the next save overwrite the previous document's file.
 *
 * No DOM and no shell: the bridge is a fake and `writeDocument` is the only observable side effect.
 */
import { deserializeOpub, serializeOpub } from "@opub/core";
import { BUSINESS_CARDS_ID } from "@opub/templates";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../../apps/web/src/io/desktop.js";
import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import {
  getCurrentFilePath,
  openOpubFromDesktop,
  resetIoSessionForTests,
  saveDocument,
  saveDocumentAs,
  saveDocumentAsToDesktop,
  saveDocumentToDesktop,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";
import { executeTemplateCommand } from "../../apps/web/src/templates/commands.js";

const TITLE = "Q3 Newsletter";
const SAVED_NAME = "Q3 Newsletter.opub";
const OPENED_PATH = "/home/ada/docs/q3.opub";
const SAVED_AS_PATH = "/home/ada/docs/q3-copy.opub";

function documentBytes(): Uint8Array {
  return serializeOpub({
    document: createBlankDocument({ title: TITLE }),
    assets: {},
    appVersion: "0.0.0",
    now: () => new Date(0),
  });
}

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

/** Lets a detached save promise settle before the assertions read the stores. */
async function settled(): Promise<void> {
  await vi.waitFor(() => expect(useIoStore.getState().busy).toBe(false));
}

beforeEach(() => {
  resetIoSessionForTests();
  setDesktopBridgeForTests(null);
  useDocumentStore.getState().setDocument(createBlankDocument({ title: TITLE }));
  useAssetStore.getState().setAssets({});
});

describe("currentFilePath tracking", () => {
  it("starts null, so the first save on a blank session prompts", () => {
    expect(getCurrentFilePath()).toBeNull();
    expect(useIoStore.getState().currentFilePath).toBeNull();
  });

  it("records the path of a .opub opened through the desktop dialog", async () => {
    const bridge = fakeBridge({ open: vi.fn(async () => OPENED_PATH) });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);

    expect(getCurrentFilePath()).toBe(OPENED_PATH);
    expect(useIoStore.getState().currentFilePath).toBe(OPENED_PATH);
    // The document that was opened is the one the path belongs to.
    expect(useDocumentStore.getState().document.title).toBe(TITLE);
  });

  it("does not record a path for a rejected archive", async () => {
    const bridge = fakeBridge({
      open: vi.fn(async () => "/home/ada/docs/broken.opub"),
      readDocument: vi.fn(async () => {
        throw new Error("could not read /home/ada/docs/broken.opub: no such file");
      }),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(false);
    expect(getCurrentFilePath()).toBeNull();
  });

  it("records the path chosen by a Save As dialog, and cancelled dialogs record nothing", async () => {
    const bridge = fakeBridge({ saveAs: vi.fn(async () => SAVED_AS_PATH) });
    setDesktopBridgeForTests(bridge);

    await expect(saveDocumentToDesktop(bridge)).resolves.toBe(true);
    expect(getCurrentFilePath()).toBe(SAVED_AS_PATH);

    resetIoSessionForTests();
    const cancelled = fakeBridge({ saveAs: vi.fn(async () => null) });
    setDesktopBridgeForTests(cancelled);

    await expect(saveDocumentToDesktop(cancelled)).resolves.toBe(false);
    expect(getCurrentFilePath()).toBeNull();
  });
});

describe("Ctrl/Cmd+S saves in place", () => {
  it("writes to the opened path without reopening the Save As dialog", async () => {
    const bridge = fakeBridge({
      open: vi.fn(async () => OPENED_PATH),
      writeDocument: vi.fn(async () => undefined),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    expect(bridge.saveAs).not.toHaveBeenCalled();

    expect(saveDocument()).toBe(true);
    await settled();

    expect(bridge.saveAs).not.toHaveBeenCalled();
    expect(bridge.writeDocument).toHaveBeenCalledTimes(1);
    const written = vi.mocked(bridge.writeDocument).mock.calls[0];
    expect(written?.[0]).toBe(OPENED_PATH);
    // The bytes are still a real archive of the current document.
    expect(deserializeOpub(written?.[1] as Uint8Array).document.title).toBe(TITLE);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
    expect(getCurrentFilePath()).toBe(OPENED_PATH);
  });

  it("saves in place again on the second Ctrl/Cmd+S, after a first save that prompted", async () => {
    const bridge = fakeBridge({ saveAs: vi.fn(async () => SAVED_AS_PATH) });
    setDesktopBridgeForTests(bridge);

    // First save: no path yet, so the dialog is the only way to learn one.
    expect(saveDocument()).toBe(true);
    await settled();
    expect(bridge.saveAs).toHaveBeenCalledWith(SAVED_NAME);
    expect(getCurrentFilePath()).toBe(SAVED_AS_PATH);

    // Second save: in place.
    expect(saveDocument()).toBe(true);
    await settled();
    expect(bridge.saveAs).toHaveBeenCalledTimes(1);
    expect(bridge.writeDocument).toHaveBeenCalledTimes(2);
    expect(vi.mocked(bridge.writeDocument).mock.calls[1]?.[0]).toBe(SAVED_AS_PATH);
  });

  it("keeps the tracked path and reports in the dialog when the in-place write fails", async () => {
    const bridge = fakeBridge({
      open: vi.fn(async () => OPENED_PATH),
      writeDocument: vi.fn(async () => {
        throw new Error(`could not write ${OPENED_PATH}: permission denied`);
      }),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    const savedAtOpen = useIoStore.getState().lastSavedAtIso;
    expect(saveDocument()).toBe(true);
    await settled();

    expect(bridge.saveAs).not.toHaveBeenCalled();
    const dialog = useIoStore.getState().dialog;
    expect(dialog?.kind).toBe("error");
    expect(dialog?.kind === "error" ? dialog.message : "").toContain(SAVED_NAME);
    // The failed write did not stamp a save: the user still sees the document as unsaved, and the
    // next save retries the same path.
    expect(useIoStore.getState().lastSavedAtIso).toBe(savedAtOpen);
    expect(getCurrentFilePath()).toBe(OPENED_PATH);
  });
});

describe("File -> Save As", () => {
  it("always prompts, even when a path is already tracked, and re-points the session", async () => {
    const bridge = fakeBridge({
      open: vi.fn(async () => OPENED_PATH),
      saveAs: vi.fn(async () => SAVED_AS_PATH),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    expect(getCurrentFilePath()).toBe(OPENED_PATH);

    expect(saveDocumentAs()).toBe(true);
    await settled();

    expect(bridge.saveAs).toHaveBeenCalledTimes(1);
    expect(vi.mocked(bridge.writeDocument).mock.calls[0]?.[0]).toBe(SAVED_AS_PATH);
    expect(getCurrentFilePath()).toBe(SAVED_AS_PATH);

    // The next plain save follows the Save As target, not the original file.
    expect(saveDocument()).toBe(true);
    await settled();
    expect(bridge.saveAs).toHaveBeenCalledTimes(1);
    expect(vi.mocked(bridge.writeDocument).mock.calls[1]?.[0]).toBe(SAVED_AS_PATH);
  });

  it("leaves the tracked path alone when the Save As dialog is cancelled", async () => {
    const bridge = fakeBridge({
      open: vi.fn(async () => OPENED_PATH),
      saveAs: vi.fn(async () => null),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    await expect(saveDocumentAsToDesktop(bridge)).resolves.toBe(false);

    expect(bridge.writeDocument).not.toHaveBeenCalled();
    expect(getCurrentFilePath()).toBe(OPENED_PATH);
    expect(useIoStore.getState().dialog).toBeNull();
  });

  it("keeps the browser download path when there is no desktop shell", () => {
    // `downloadBytes` is a documented no-op outside a browser, so the save still stamps and the
    // dialog stays closed; nothing gets a desktop path.
    expect(saveDocumentAs()).toBe(false);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
    expect(getCurrentFilePath()).toBeNull();
  });
});

describe("New / template loads clear the tracked path", () => {
  it("drops the path when the document is replaced with a blank New document", async () => {
    const bridge = fakeBridge({ open: vi.fn(async () => OPENED_PATH) });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    expect(getCurrentFilePath()).toBe(OPENED_PATH);

    useDocumentStore.getState().setDocument(createBlankDocument({ title: "Untitled" }));

    expect(getCurrentFilePath()).toBeNull();
    // And the next save asks for a path instead of overwriting the file just closed.
    expect(saveDocument()).toBe(true);
    await settled();
    expect(bridge.writeDocument).not.toHaveBeenCalled();
  });

  it("drops the path when a template replaces the document, then the save prompts", async () => {
    const bridge = fakeBridge({
      open: vi.fn(async () => OPENED_PATH),
      saveAs: vi.fn(async () => SAVED_AS_PATH),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    expect(getCurrentFilePath()).toBe(OPENED_PATH);

    // The picker's own adopt path (`commands.ts`) is the real template load, not a stub.
    const outcome = await executeTemplateCommand({
      type: "NewDocumentFromTemplate",
      templateId: BUSINESS_CARDS_ID,
    });
    expect(outcome.kind).toBe("document-created");
    expect(getCurrentFilePath()).toBeNull();

    expect(saveDocument()).toBe(true);
    await settled();
    expect(bridge.saveAs).toHaveBeenCalledTimes(1);
    expect(getCurrentFilePath()).toBe(SAVED_AS_PATH);
  });

  it("keeps the path across an edit, which is the same document", async () => {
    const bridge = fakeBridge({ open: vi.fn(async () => OPENED_PATH) });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(true);
    const id = useDocumentStore.getState().document.id;

    // Any state change re-parses the document; the id is what decides whether the path survives.
    useDocumentStore.getState().setZoom(1.5);

    expect(useDocumentStore.getState().document.id).toBe(id);
    expect(getCurrentFilePath()).toBe(OPENED_PATH);
  });
});
