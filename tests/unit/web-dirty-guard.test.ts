/**
 * Unsaved-changes dirty flag and discard guard (issue #203, `docs/SPEC.md` §3.7).
 *
 * The state that decides whether the user is warned lives in exactly two places, and this suite
 * pins both boundaries:
 *
 *   - `documentStore.dirty` is set by an executed, undone or redone command — the only three ways a
 *     document edits itself — and cleared by `setDocument` (a replacement) and by a completed
 *     `.opub` write. Nothing else may clear it: an undo back to the saved revision still leaves
 *     the session unsaved, and an autosave snapshot is not a file the user asked for.
 *   - `replaceDocumentWhenClean` is the one gate every destructive path shares. Cancel must be a
 *     true no-op (same document object, same id, still dirty) and Discard must run the armed
 *     replacement — proven here with the template command, which is what the picker dispatches.
 *
 * No DOM and no browser: the desktop path uses a fake bridge, the picker is a registry callback.
 */
import { DocumentSchema, type Document } from "@opub/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../../apps/web/src/io/desktop.js";
import {
  hasPendingReplacement,
  installUnsavedChangesCloseGuard,
  registerFilePicker,
  replaceDocumentWhenClean,
  requestOpenFilePicker,
  resetIoSessionForTests,
  resolveUnsavedChanges,
  saveDocument,
  saveDocumentToDesktop,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { executeTemplateCommand } from "../../apps/web/src/templates/commands.js";

/** A two-page document, so an `AddPage` / `SetPageSetup` edit has room to happen. */
function buildDocument(): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "dirty-guard-doc",
    title: "Q3 newsletter",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    masterPages: {},
    pages: [
      { id: "pg-0", objects: [] },
      { id: "pg-1", objects: [] },
    ],
  });
}

/** One real edit through the command engine (the same path every UI action takes). */
function edit(): void {
  useDocumentStore
    .getState()
    .executeCommand({ type: "SetPageSetup", pageSetup: { facingPages: true } });
}

function fakeBridge(overrides: Partial<OpubDesktopBridge> = {}): OpubDesktopBridge {
  return {
    isDesktop: true,
    currentPath: null,
    open: vi.fn(async () => null),
    saveAs: vi.fn(async () => "/home/ada/docs/q3.opub"),
    readDocument: vi.fn(async () => new Uint8Array()),
    writeDocument: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function settled(): Promise<void> {
  await vi.waitFor(() => expect(useIoStore.getState().busy).toBe(false));
}

beforeEach(() => {
  resetIoSessionForTests();
  setDesktopBridgeForTests(null);
  useDocumentStore.getState().setDocument(buildDocument());
  useAssetStore.getState().setAssets({});
});

describe("dirty flag tracking", () => {
  it("starts clean and stays clean on a replacement", () => {
    expect(useDocumentStore.getState().dirty).toBe(false);
    useDocumentStore.getState().setDocument(buildDocument());
    expect(useDocumentStore.getState().dirty).toBe(false);
  });

  it("an executed command sets the flag", () => {
    edit();
    expect(useDocumentStore.getState().dirty).toBe(true);
    expect(useDocumentStore.getState().document.pageSetup.facingPages).toBe(true);
  });

  it("undo and redo are departures from the saved copy, so they stay dirty", () => {
    edit();
    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().dirty).toBe(true);
    useDocumentStore.getState().redo();
    expect(useDocumentStore.getState().dirty).toBe(true);
  });

  it("a refused command leaves the flag alone", () => {
    // `DeletePage` refuses to empty a document; nothing was applied, so nothing became unsaved.
    useDocumentStore.getState().executeCommand({ type: "DeletePage", pageId: "pg-0" });
    useDocumentStore.getState().executeCommand({ type: "DeletePage", pageId: "pg-1" });
    expect(useDocumentStore.getState().document.pages).toHaveLength(1);
    expect(useDocumentStore.getState().dirty).toBe(true);
  });

  it("adopting another document clears the flag", () => {
    edit();
    useDocumentStore.getState().setDocument({ ...buildDocument(), id: "replacement-doc" });
    expect(useDocumentStore.getState().dirty).toBe(false);
  });

  it("a completed desktop save clears the flag", async () => {
    edit();
    const bridge = fakeBridge();
    await saveDocumentToDesktop(bridge);
    await settled();
    expect(bridge.writeDocument).toHaveBeenCalledTimes(1);
    expect(useDocumentStore.getState().dirty).toBe(false);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
  });

  it("a failed desktop save leaves the document dirty", async () => {
    edit();
    const bridge = fakeBridge({
      writeDocument: vi.fn(async () => {
        throw new Error("disk is full");
      }),
    });
    await saveDocumentToDesktop(bridge);
    await settled();
    expect(useDocumentStore.getState().dirty).toBe(true);
    expect(useIoStore.getState().dialog?.kind).toBe("error");
  });

  it("a browser save clears the flag when it starts", () => {
    edit();
    // No DOM in this suite: `downloadBytes` reports that the download could not start, which is
    // exactly the browser save path's own return value. The dirty flag follows the same call, so
    // the two can never disagree about whether the session is unsaved.
    saveDocument();
    expect(useDocumentStore.getState().dirty).toBe(false);
  });
});

describe("unsaved-changes guard", () => {
  it("does not prompt on a clean document", () => {
    const proceed = vi.fn();
    expect(replaceDocumentWhenClean("another .opub file", proceed)).toBe(true);
    expect(proceed).toHaveBeenCalledTimes(1);
    expect(useIoStore.getState().dialog).toBeNull();
    expect(hasPendingReplacement()).toBe(false);
  });

  it("cancelling a destructive template replacement keeps the current document", async () => {
    edit();
    const before = useDocumentStore.getState().document;

    const proceeded = replaceDocumentWhenClean("the “Newsletter” template", () => {
      void executeTemplateCommand({ type: "NewDocumentFromTemplate", templateId: "newsletter" });
    });
    expect(proceeded).toBe(false);
    expect(hasPendingReplacement()).toBe(true);
    expect(useIoStore.getState().dialog).toEqual({
      kind: "unsaved",
      target: "the “Newsletter” template",
    });

    resolveUnsavedChanges("cancel");

    expect(useIoStore.getState().dialog).toBeNull();
    expect(hasPendingReplacement()).toBe(false);
    // The working document is untouched: same object, same id, same pages, and still unsaved.
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useDocumentStore.getState().document.id).toBe("dirty-guard-doc");
    expect(useDocumentStore.getState().dirty).toBe(true);
  });

  it("discarding a destructive template replacement replaces the document", async () => {
    edit();
    const before = useDocumentStore.getState().document;
    replaceDocumentWhenClean("the “Newsletter” template", () => {
      void executeTemplateCommand({ type: "NewDocumentFromTemplate", templateId: "newsletter" });
    });
    resolveUnsavedChanges("discard");
    await vi.waitFor(() => {
      expect(useDocumentStore.getState().document.id).not.toBe(before.id);
    });
    // A replacement is not an edit: the template opens clean, ready to be saved.
    expect(useDocumentStore.getState().dirty).toBe(false);
    expect(useIoStore.getState().dialog).toBeNull();
  });

  it("File → Open prompts before it reaches the picker while dirty", () => {
    edit();
    const picker = vi.fn();
    const unregister = registerFilePicker(picker);

    requestOpenFilePicker();
    expect(picker).not.toHaveBeenCalled();
    expect(useIoStore.getState().dialog).toEqual({ kind: "unsaved", target: "another .opub file" });

    resolveUnsavedChanges("discard");
    expect(picker).toHaveBeenCalledTimes(1);
    expect(useIoStore.getState().dialog).toBeNull();
    // Discarding only means "stop protecting this document": the picker may still be cancelled,
    // and then the edits are still here and still unsaved.
    expect(useDocumentStore.getState().dirty).toBe(true);

    unregister();
  });

  it("File → Open reaches the picker immediately on a clean document", () => {
    const picker = vi.fn();
    const unregister = registerFilePicker(picker);
    requestOpenFilePicker();
    expect(picker).toHaveBeenCalledTimes(1);
    expect(useIoStore.getState().dialog).toBeNull();
    unregister();
  });
});

/**
 * The native window close (issue #464).
 *
 * In the desktop shell the platform's `CloseRequested` cannot ask a question, so Rust refuses the
 * close and keeps the answer: the page must report `dirty` to the shell, turn a refused close into
 * the Save / Discard / Cancel prompt, and only ever let the window go on an answer that says so.
 * These cases pin the whole loop — including that Cancel and a failed save leave the window open.
 */
describe("window close guard", () => {
  let bridge: OpubDesktopBridge;
  let closeRequested: () => void;
  let stop: () => void;

  beforeEach(() => {
    // `installUnsavedChangesCloseGuard` is inert without a window; the node test environment has
    // none, so a bare `EventTarget` stands in for the `beforeunload` listener's home.
    vi.stubGlobal("window", new EventTarget());
    let notify: (() => void) | null = null;
    bridge = fakeBridge({
      setDocumentDirty: vi.fn(async () => undefined),
      resolveClose: vi.fn(async () => undefined),
      onCloseRequest: vi.fn((callback: () => void) => {
        notify = callback;
        return () => {
          notify = null;
        };
      }),
    });
    setDesktopBridgeForTests(bridge);
    closeRequested = () => {
      if (notify === null) throw new Error("the app never subscribed to close requests");
      notify();
    };
    stop = installUnsavedChangesCloseGuard();
  });

  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
  });

  it("reports the dirty flag to the shell as it flips", async () => {
    // Installed on a clean document: the shell starts out knowing there is nothing to save.
    await vi.waitFor(() => expect(bridge.setDocumentDirty).toHaveBeenLastCalledWith(false));

    edit();
    await vi.waitFor(() => expect(bridge.setDocumentDirty).toHaveBeenLastCalledWith(true));

    saveDocument();
    await vi.waitFor(() => expect(bridge.setDocumentDirty).toHaveBeenLastCalledWith(false));
  });

  it("turns a refused close into the close variant of the prompt", () => {
    edit();
    closeRequested();
    expect(useIoStore.getState().dialog).toEqual({
      kind: "unsaved",
      target: "this window",
      close: true,
    });
  });

  it("Cancel keeps the window open and re-arms the shell's guard", async () => {
    edit();
    const before = useDocumentStore.getState().document;
    closeRequested();

    await resolveUnsavedChanges("cancel");

    expect(bridge.resolveClose).toHaveBeenCalledWith("cancel");
    expect(bridge.resolveClose).not.toHaveBeenCalledWith("close");
    expect(useIoStore.getState().dialog).toBeNull();
    // Nothing was written and nothing replaced: same document object, still unsaved, so a later
    // click on × asks again.
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useDocumentStore.getState().dirty).toBe(true);
  });

  it("Save closes the window once the write completed", async () => {
    edit();
    closeRequested();

    await resolveUnsavedChanges("save");

    expect(bridge.writeDocument).toHaveBeenCalledTimes(1);
    expect(useDocumentStore.getState().dirty).toBe(false);
    expect(bridge.resolveClose).toHaveBeenCalledWith("close");
    // The prompt is gone and no replacement was armed: the close was the only pending action.
    expect(useIoStore.getState().dialog).toBeNull();
    expect(hasPendingReplacement()).toBe(false);
  });

  it("a failed save keeps the window open with the edits intact", async () => {
    edit();
    bridge = fakeBridge({
      setDocumentDirty: vi.fn(async () => undefined),
      resolveClose: vi.fn(async () => undefined),
      writeDocument: vi.fn(async () => {
        throw new Error("disk is full");
      }),
    });
    setDesktopBridgeForTests(bridge);
    closeRequested();

    await resolveUnsavedChanges("save");

    expect(bridge.resolveClose).toHaveBeenCalledWith("cancel");
    expect(bridge.resolveClose).not.toHaveBeenCalledWith("close");
    expect(useDocumentStore.getState().dirty).toBe(true);
    expect(useIoStore.getState().dialog?.kind).toBe("error");
  });
});
