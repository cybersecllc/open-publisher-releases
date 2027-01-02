/**
 * Portable `.opub-template` transfer through the native desktop dialogs (#463, web half).
 *
 * `portableTransfer.ts` is the `.opub-template` twin of `export/download.ts`: it decides *where*
 * bytes that already exist land — the browser download or, inside the desktop shell, the native
 * Save dialog — and it is the single entry point an import comes back through. These tests drive
 * both halves with a mocked `OpubDesktopBridge` (the injectable `window.opubDesktop` global that
 * `apps/desktop/frontend/bridge.js` defines) and a stubbed DOM, so every branch is proved without a
 * Tauri window:
 *
 *   - export: `saveTemplateAs` is asked for a path and `writeDocument` writes the exported bytes
 *     there; a cancelled dialog writes nothing and shows no success toast;
 *   - import: `openTemplate` bytes are normalized and fed through `importTemplateFile`, so a good
 *     file is stored under a fresh id and a corrupt one is refused with dialog copy and nothing
 *     stored; a cancelled dialog leaves the stored list untouched;
 *   - fallback: a browser, a preview that merely loaded `bridge.js` (`isDesktop === false`), and a
 *     shell that predates #463 all keep the download / file-input path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../apps/web/src/io/desktop.js";
import { useToastStore } from "../apps/web/src/state/toastStore.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import {
  createCustomTemplateRecord,
  createMemoryCustomTemplateStore,
  getCustomTemplateStore,
  setCustomTemplateStore,
  type CustomTemplateRecord,
} from "../apps/web/src/templates/customTemplates.js";
import { exportTemplateFile } from "../apps/web/src/templates/portableTemplates.js";
import {
  importTemplateFromBytes,
  importTemplateFromDesktop,
  importTemplateFromPicker,
  saveTemplateFile,
  templateBytesToUint8Array,
  templateOpenBridge,
  templateSaveBridge,
  type TemplateSaveOutcome,
} from "../apps/web/src/templates/portableTransfer.js";

const TEMPLATE_NAME = "Quarterly letterhead";
const RECORD_ID = "tpl_native_dialogs";
const CHOSEN_TEMPLATE_PATH = "/templates/quarterly-letterhead.opub-template";

/** A saved template whose export is a real, valid `.opub-template` container. */
function fixtureRecord(overrides: Partial<CustomTemplateRecord> = {}): CustomTemplateRecord {
  const document = createStarterDocument({ title: "Quarterly letter" });
  const record = createCustomTemplateRecord(
    document,
    {},
    {
      id: RECORD_ID,
      name: TEMPLATE_NAME,
      description: "Masthead and footer",
      now: () => new Date("2026-12-21T12:00:00.000Z"),
    },
  );
  return { ...record, ...overrides };
}

/** The bytes and file name exporting the fixture produces — what a desktop save must write. */
function exportedFixture() {
  return exportTemplateFile(fixtureRecord());
}

/**
 * A bridge with the shape `desktopBridge()` hands back, recording the suggested names it was asked
 * for and every write that crossed it.
 */
function mockedBridge(overrides: Partial<OpubDesktopBridge> = {}) {
  const written: { path: string; bytes: Uint8Array }[] = [];
  const suggestedSaves: (string | undefined)[] = [];
  let opened = 0;

  const bridge = {
    isDesktop: true,
    currentPath: null,
    open: async () => null,
    saveAs: async () => null,
    readDocument: async () => new Uint8Array(),
    saveTemplateAs: async (name?: string) => {
      suggestedSaves.push(name);
      return CHOSEN_TEMPLATE_PATH;
    },
    openTemplate: async () => {
      opened += 1;
      return { path: CHOSEN_TEMPLATE_PATH, bytes: exportedFixture().bytes };
    },
    writeDocument: async (path: string, bytes: Uint8Array) => {
      written.push({ path, bytes });
    },
    ...overrides,
  } as OpubDesktopBridge & {
    saveTemplateAs: (suggestedName?: string) => Promise<string | null>;
    openTemplate: () => Promise<{ path: string; bytes: Uint8Array } | null>;
  };

  return {
    bridge,
    written,
    suggestedSaves,
    opened: () => opened,
  };
}

/**
 * Replaces the DOM pieces `downloadBytes` touches, so the browser fallback can be observed in Node.
 * Returns the downloads that were clicked.
 */
function stubBrowserDownload(): { href: string; download: string }[] {
  const clicks: { href: string; download: string }[] = [];
  vi.stubGlobal("document", {
    createElement: () => {
      const link: Record<string, unknown> = {
        href: "",
        download: "",
        rel: "",
        style: { display: "" },
        click: () => clicks.push({ href: String(link.href), download: String(link.download) }),
        remove: () => {},
      };
      return link;
    },
    body: { append: () => {} },
  });
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:opub-template-download",
    revokeObjectURL: () => {},
  });
  return clicks;
}

/** The messages currently on screen; a cancel must leave this list empty. */
function toastMessages(): string[] {
  return useToastStore.getState().toasts.map((toast) => toast.message);
}

beforeEach(() => {
  setCustomTemplateStore(createMemoryCustomTemplateStore());
  useToastStore.getState().clear();
});

afterEach(() => {
  setDesktopBridgeForTests(null);
  vi.unstubAllGlobals();
  useToastStore.getState().clear();
});

describe("saveTemplateFile — the native Save dialog", () => {
  it("writes the exported bytes to the path the dialog returned", async () => {
    const mock = mockedBridge();
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();
    const record = fixtureRecord();
    const file = exportTemplateFile(record);

    const result = await saveTemplateFile(record);

    expect(result.outcome).toBe<TemplateSaveOutcome>("saved");
    expect(result.fileName).toBe(file.fileName);
    // One prompt, pre-filled with the name the export computed.
    expect(mock.suggestedSaves).toEqual([file.fileName]);
    expect(mock.written).toEqual([{ path: CHOSEN_TEMPLATE_PATH, bytes: file.bytes }]);
    // The desktop path is the whole save: no browser download is started alongside it.
    expect(clicks).toEqual([]);
    expect(toastMessages()).toEqual([`Exported ${file.fileName}`]);
  });

  it("writes nothing and shows no success toast when the dialog is dismissed", async () => {
    const mock = mockedBridge({ saveTemplateAs: async () => null });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();

    const result = await saveTemplateFile(fixtureRecord());

    // A cancel is an answer, not a failure: it resolves, it does not throw, and nothing lands.
    expect(result.outcome).toBe<TemplateSaveOutcome>("cancelled");
    expect(mock.written).toEqual([]);
    expect(clicks).toEqual([]);
    expect(toastMessages()).toEqual([]);
  });

  it("rejects when the shell cannot write the file, leaving the error for the picker", async () => {
    const mock = mockedBridge({
      writeDocument: async () => {
        throw new Error("could not write /templates/x.opub-template: permission denied");
      },
    });
    setDesktopBridgeForTests(mock.bridge);

    await expect(saveTemplateFile(fixtureRecord())).rejects.toThrow(/permission denied/);
    expect(toastMessages()).toEqual([]);
  });
});

describe("saveTemplateFile — choosing the browser path", () => {
  it("keeps the download on the web build (no desktop global)", async () => {
    const clicks = stubBrowserDownload();
    const file = exportedFixture();

    const result = await saveTemplateFile(fixtureRecord());

    expect(result.outcome).toBe<TemplateSaveOutcome>("saved");
    expect(clicks).toEqual([{ href: "blob:opub-template-download", download: file.fileName }]);
    expect(toastMessages()).toEqual([`Exported ${file.fileName}`]);
  });

  it("keeps the download for a bridge that is not the Tauri window", async () => {
    const mock = mockedBridge({ isDesktop: false });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();

    const result = await saveTemplateFile(fixtureRecord());

    // A browser preview that merely loaded `bridge.js` must not be mistaken for the shell.
    expect(templateSaveBridge()).toBeNull();
    expect(result.outcome).toBe<TemplateSaveOutcome>("saved");
    expect(mock.suggestedSaves).toEqual([]);
    expect(clicks).toHaveLength(1);
  });

  it("falls back to the download when the shell predates the template dialog", async () => {
    const mock = mockedBridge({ saveTemplateAs: undefined });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();
    const file = exportedFixture();

    const result = await saveTemplateFile(fixtureRecord());

    expect(templateSaveBridge()).toBeNull();
    expect(result.outcome).toBe<TemplateSaveOutcome>("saved");
    expect(mock.written).toEqual([]);
    expect(clicks).toEqual([{ href: "blob:opub-template-download", download: file.fileName }]);
  });
});

describe("importTemplateFromDesktop — the native Open dialog", () => {
  it("validates the picked bytes through importTemplateFile and stores the record", async () => {
    const mock = mockedBridge();
    setDesktopBridgeForTests(mock.bridge);

    const result = await importTemplateFromDesktop(mock.bridge);

    expect(mock.opened()).toBe(1);
    expect(result.cancelled).toBe(false);
    // The record is the container's own content, revived under a fresh id — not a copy of the
    // fixture's id, which is what proves the bytes went through `importTemplateFile`.
    expect(result.record?.name).toBe(TEMPLATE_NAME);
    expect(result.record?.id).not.toBe(RECORD_ID);
    expect(result.record?.document.title).toBe(TEMPLATE_NAME);
    const stored = await getCustomTemplateStore().list();
    expect(stored).toHaveLength(1);
    expect((stored[0] as CustomTemplateRecord).id).toBe(result.record?.id);
    expect(toastMessages()).toEqual([`Imported “${TEMPLATE_NAME}”`]);
  });

  it("leaves the list untouched when the dialog is dismissed", async () => {
    const mock = mockedBridge({ openTemplate: async () => null });
    setDesktopBridgeForTests(mock.bridge);

    const result = await importTemplateFromDesktop(mock.bridge);

    expect(result).toEqual({ cancelled: true });
    expect(await getCustomTemplateStore().list()).toEqual([]);
    expect(toastMessages()).toEqual([]);
  });

  it("refuses a corrupt file with dialog copy and stores nothing", async () => {
    const mock = mockedBridge({
      openTemplate: async () => ({
        path: "/templates/broken.opub-template",
        bytes: Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00]),
      }),
    });
    setDesktopBridgeForTests(mock.bridge);

    const result = await importTemplateFromDesktop(mock.bridge);

    expect(result.cancelled).toBe(false);
    expect(result.record).toBeUndefined();
    expect(result.error?.title.length).toBeGreaterThan(0);
    expect(result.error?.message).toBeTruthy();
    expect(await getCustomTemplateStore().list()).toEqual([]);
    expect(toastMessages()).toEqual([]);
  });

  it("accepts the array shapes the shell's IPC can return", async () => {
    const bytes = exportedFixture().bytes;
    const asArrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;

    expect(templateBytesToUint8Array(bytes)).toBe(bytes);
    expect(Array.from(templateBytesToUint8Array(asArrayBuffer))).toEqual(Array.from(bytes));
    expect(Array.from(templateBytesToUint8Array(Array.from(bytes)))).toEqual(Array.from(bytes));

    // An ArrayBuffer picked off the bridge still imports, so the conversion is wired in.
    const mock = mockedBridge({
      openTemplate: async () => ({ path: CHOSEN_TEMPLATE_PATH, bytes: asArrayBuffer }),
    });
    setDesktopBridgeForTests(mock.bridge);

    const result = await importTemplateFromDesktop(mock.bridge);

    expect(result.record?.name).toBe(TEMPLATE_NAME);
    expect(await getCustomTemplateStore().list()).toHaveLength(1);
  });
});

describe("import — choosing the browser path", () => {
  it("has no native open bridge on the web build or a browser preview", () => {
    expect(templateOpenBridge()).toBeNull();

    const preview = mockedBridge({ isDesktop: false });
    setDesktopBridgeForTests(preview.bridge);
    expect(templateOpenBridge()).toBeNull();
  });

  it("has no native open bridge on a shell that predates the template dialog", () => {
    const mock = mockedBridge({ openTemplate: undefined });
    setDesktopBridgeForTests(mock.bridge);

    // The picker's Import button falls through to the hidden `<input type="file">` in this case.
    expect(templateOpenBridge()).toBeNull();
  });

  it("still stores a template read from the file input", async () => {
    // The browser half calls the same entry point with the bytes `readFileBytes` returned.
    const result = await importTemplateFromBytes(
      exportedFixture().bytes,
      "quarterly.opub-template",
    );

    expect(result.cancelled).toBe(false);
    expect(result.record?.name).toBe(TEMPLATE_NAME);
    expect(await getCustomTemplateStore().list()).toHaveLength(1);
    expect(toastMessages()).toEqual([`Imported “${TEMPLATE_NAME}”`]);
  });

  it("turns a failed read into dialog copy instead of an unhandled rejection", async () => {
    // The hidden file input can fail to read the picked file (the handle went away). That is the
    // picker's transfer-error copy, not an exception escaping a component (#463 review).
    const result = await importTemplateFromPicker(
      () => Promise.reject(new Error("The file could not be read.")),
      "quarterly.opub-template",
    );

    expect(result.cancelled).toBe(false);
    expect(result.record).toBeUndefined();
    expect(result.error?.message).toBeTruthy();
    // The copy must be describeOpubError's framing, not the raw reader message: the claim is
    // that the failure is mapped before it leaves the module (GUARDS row 71).
    expect(result.error?.message).toContain(
      "Open Publisher hit an unexpected problem while reading",
    );
    expect(await getCustomTemplateStore().list()).toHaveLength(0);
    expect(toastMessages()).toEqual([]);
  });

  it("stores a template whose read succeeds, so the read is not a second import path", async () => {
    const result = await importTemplateFromPicker(
      async () => exportedFixture().bytes,
      "quarterly.opub-template",
    );

    expect(result.cancelled).toBe(false);
    expect(result.record?.name).toBe(TEMPLATE_NAME);
    expect(await getCustomTemplateStore().list()).toHaveLength(1);
  });
});
