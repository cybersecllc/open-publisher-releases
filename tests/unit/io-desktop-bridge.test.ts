/**
 * Native open/save through `window.opubDesktop`, with the browser path as the fallback.
 *
 * the development repository's M6-GATE page row 5 recorded the gap this closes: the shell exposed `pick_document`,
 * `pick_save_path` and `pick_pdf_save_path` and `bridge.js` forwarded them, but nothing in
 * `apps/web` ever called `window.opubDesktop`, so the editor's File menu stayed on the hidden
 * `<input type="file">` and the browser download. These tests pin the branch in both directions:
 *
 *   - a bridge that reports `isDesktop` takes the dialog + `read_document` / `write_document` path,
 *     and the bytes still go through the same parse/serialize the browser path uses;
 *   - no bridge, a bridge loaded in a browser preview (`isDesktop: false`) — including the
 *     "present but incomplete" case — and a cancelled dialog all leave the browser behaviour, the
 *     working document and `lastSavedAtIso` exactly as they were.
 *
 * No DOM: `downloadBytes` is the documented no-op outside a browser, so "the browser path ran" is
 * observed as `saveDocument()` returning its `downloadBytes` result and `opubDesktop` never being
 * touched.
 */
import { readFile } from "node:fs/promises";

import { deserializeOpub, serializeOpub } from "@opub/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  desktopBridge,
  fileNameFromPath,
  setDesktopBridgeForTests,
  type OpubDesktopBridge,
} from "../../apps/web/src/io/desktop.js";
import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import {
  openOpubFromDesktop,
  registerFilePicker,
  requestOpenFilePicker,
  resetIoSessionForTests,
  saveDocument,
  saveDocumentToDesktop,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";

const TITLE = "Q3 Newsletter";
const SAVED_NAME = "Q3 Newsletter.opub";

/** A real `.opub` archive, so the desktop read is parsed by the real validator. */
function documentBytes(): Uint8Array {
  return serializeOpub({
    document: createBlankDocument({ title: TITLE }),
    assets: {},
    appVersion: "0.0.0",
    now: () => new Date(0),
  });
}

/**
 * A stand-in for `bridge.js`. Defaults are the cancelled/no-op answers, so a test that only cares
 * about one call does not have to spell out the rest.
 */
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
  useDocumentStore.getState().setDocument(createBlankDocument({ title: TITLE }));
  useAssetStore.getState().setAssets({});
});

describe("desktopBridge", () => {
  it("is null in a plain browser, where window.opubDesktop does not exist", () => {
    expect(desktopBridge()).toBeNull();
  });

  it("is null for the bridge loaded in a browser preview, which reports isDesktop: false", () => {
    // bridge.js is injected into every desktop document, but a browser preview loads it too and
    // its `isDesktop` is false; taking the native path there would throw on the first invoke.
    setDesktopBridgeForTests(fakeBridge({ isDesktop: false }));
    expect(desktopBridge()).toBeNull();
  });

  it("is null when the bridge cannot move bytes, so open/save keep the browser path", () => {
    const partial = fakeBridge();
    delete (partial as { readDocument?: unknown }).readDocument;
    setDesktopBridgeForTests(partial);
    expect(desktopBridge()).toBeNull();
  });

  it("returns the bridge when it is desktop and exposes the byte commands", () => {
    const bridge = fakeBridge();
    setDesktopBridgeForTests(bridge);
    expect(desktopBridge()).toBe(bridge);
  });
});

describe("fileNameFromPath", () => {
  it("takes the last segment of a POSIX or Windows path", () => {
    expect(fileNameFromPath("/home/ada/docs/Q3 Newsletter.opub")).toBe("Q3 Newsletter.opub");
    expect(fileNameFromPath("C:\\Users\\ada\\Documents\\Q3 Newsletter.opub")).toBe(
      "Q3 Newsletter.opub",
    );
  });

  it("keeps the whole string when the path has no separators", () => {
    expect(fileNameFromPath("Q3.opub")).toBe("Q3.opub");
  });
});

describe("open with the desktop bridge", () => {
  it("opens through the native dialog and parses the bytes the shell returned", async () => {
    const bridge = fakeBridge({ open: vi.fn(async () => "/home/ada/docs/q3.opub") });
    setDesktopBridgeForTests(bridge);
    const picker = vi.fn();
    registerFilePicker(picker);

    requestOpenFilePicker();
    await vi.waitFor(() => expect(useIoStore.getState().busy).toBe(false));

    // The hidden <input type="file"> is not clicked when the shell owns the dialog.
    expect(picker).not.toHaveBeenCalled();
    expect(bridge.open).toHaveBeenCalledTimes(1);
    expect(bridge.readDocument).toHaveBeenCalledWith("/home/ada/docs/q3.opub");
    // Same validation and the same store writes as the browser path.
    expect(useDocumentStore.getState().document.pages.length).toBeGreaterThan(0);
    expect(useDocumentStore.getState().document.title).toBe(TITLE);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
  });

  it("falls back to the file input when there is no bridge", () => {
    const picker = vi.fn();
    registerFilePicker(picker);

    requestOpenFilePicker();

    expect(picker).toHaveBeenCalledTimes(1);
  });

  it("keeps the browser path for a bridge that is present but not desktop", () => {
    setDesktopBridgeForTests(fakeBridge({ isDesktop: false }));
    const picker = vi.fn();
    registerFilePicker(picker);

    requestOpenFilePicker();

    expect(picker).toHaveBeenCalledTimes(1);
  });

  it("treats a cancelled dialog as a no-op, not an error", async () => {
    const before = useDocumentStore.getState().document;
    const bridge = fakeBridge({ open: vi.fn(async () => null) });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(false);

    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useIoStore.getState().dialog).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });

  it("reports an unreadable file in the error dialog and leaves the document alone", async () => {
    const before = useDocumentStore.getState().document;
    const bridge = fakeBridge({
      open: vi.fn(async () => "/home/ada/docs/broken.opub"),
      readDocument: vi.fn(async () => {
        throw new Error("could not read /home/ada/docs/broken.opub: no such file");
      }),
    });
    setDesktopBridgeForTests(bridge);

    await expect(openOpubFromDesktop(bridge)).resolves.toBe(false);

    const dialog = useIoStore.getState().dialog;
    expect(dialog?.kind).toBe("error");
    expect(dialog?.kind === "error" ? dialog.message : "").toContain("broken.opub");
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useIoStore.getState().lastSavedAtIso).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });
});

describe("save with the desktop bridge", () => {
  it("writes the serialized document to the path the native dialog returned", async () => {
    const bridge = fakeBridge({ saveAs: vi.fn(async () => "/home/ada/docs/q3.opub") });
    setDesktopBridgeForTests(bridge);

    expect(saveDocument()).toBe(true);
    await vi.waitFor(() => expect(useIoStore.getState().busy).toBe(false));

    expect(bridge.saveAs).toHaveBeenCalledWith(SAVED_NAME);
    const written = vi.mocked(bridge.writeDocument).mock.calls[0];
    expect(written?.[0]).toBe("/home/ada/docs/q3.opub");
    // What landed on disk is a real archive that re-opens with this title.
    const opened = deserializeOpub(written?.[1] as Uint8Array);
    expect(opened.document.title).toBe(TITLE);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
  });

  it("writes nothing and does not stamp the save when the dialog is cancelled", async () => {
    const bridge = fakeBridge({ saveAs: vi.fn(async () => null) });
    setDesktopBridgeForTests(bridge);

    await expect(saveDocumentToDesktop(bridge)).resolves.toBe(false);

    expect(bridge.writeDocument).not.toHaveBeenCalled();
    expect(useIoStore.getState().lastSavedAtIso).toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });

  it("keeps the download path when there is no bridge", () => {
    // No DOM in this environment, so `downloadBytes` reports "nothing offered" — which is exactly
    // how the browser path is observed here: the save still stamps and no dialog is raised.
    expect(saveDocument()).toBe(false);
    expect(useIoStore.getState().lastSavedAtIso).not.toBeNull();
    expect(useIoStore.getState().dialog).toBeNull();
  });
});

describe("bridge contract", () => {
  it("forwards read_document and write_document from bridge.js", async () => {
    const bridge = await readFile("apps/desktop/frontend/bridge.js", "utf8");
    expect(bridge).toContain('"read_document"');
    expect(bridge).toContain('"write_document"');
    expect(bridge).toContain("async readDocument(");
    expect(bridge).toContain("async writeDocument(");
  });

  it("registers both byte commands in the Tauri invoke handler", async () => {
    const lib = await readFile("apps/desktop/src-tauri/src/lib.rs", "utf8");
    for (const command of ["read_document", "write_document"]) {
      expect(lib).toMatch(new RegExp(`generate_handler!\\[[^\\]]*\\b${command}\\b`));
    }
  });
});
