import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

/**
 * `apps/desktop/frontend/bridge.js` runs inside the packaged webview, so nothing here can be
 * type-checked or imported as a module: it is a script that reads globals. These tests execute
 * it in a `vm` context with a stub Tauri IPC and assert the three things #146 says went wrong —
 * a remount replaying the last path as if it were a fresh open, one throwing listener killing
 * the rest, and document bytes going over IPC as a JSON number array.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridgePath = path.join(root, "apps", "desktop", "frontend", "bridge.js");

interface Recorded {
  command: string;
  args: unknown;
  options: unknown;
}

interface Harness {
  window: Record<string, unknown> & {
    opubDesktop: {
      open: () => Promise<string | null>;
      saveAs: (suggestedName?: string) => Promise<string | null>;
      savePdfAs: (suggestedName?: string) => Promise<string | null>;
      saveImageAs: (suggestedName?: string, format?: string) => Promise<string | null>;
      saveZipAs: (suggestedName?: string) => Promise<string | null>;
      saveTemplateAs: (suggestedName?: string) => Promise<string | null>;
      openTemplate: () => Promise<{ path: string; bytes: Uint8Array } | null>;
      writeDocument: (path: string, bytes: Uint8Array) => Promise<unknown>;
      readDocument: (path: string) => Promise<Uint8Array>;
      onOpen: (callback: (path: string) => void) => () => void;
      currentPath: string | null;
      isDesktop: boolean;
    };
  };
  invokes: Recorded[];
  dispatched: string[];
  titles: string[];
  deliver: (payload: unknown) => void;
}

/** Loads bridge.js in a fresh context, with `invoke` answering from `answers`. */
async function loadBridge(
  answers: Record<string, unknown> = {},
  { desktop = true } = {},
): Promise<Harness> {
  const source = await readFile(bridgePath, "utf8");
  const invokes: Recorded[] = [];
  const dispatched: string[] = [];
  const titles: string[] = [];
  // The bridge registers two listeners in boot() (open-path and close-requested). Keep them by
  // name: a single `listener` slot let the second registration overwrite the first, so `deliver`
  // stopped reaching the open-path handler.
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const documentStub = {
    createElement: () => ({ style: { cssText: "" }, textContent: "", remove: () => {} }),
    body: { appendChild: () => {} },
  };

  const windowStub: Record<string, unknown> = {
    setTimeout: () => 0,
    addEventListener: () => {},
    dispatchEvent: (event: { detail?: { path?: string } }) => {
      dispatched.push(event.detail?.path ?? "");
      return true;
    },
    CustomEvent: class {
      type: string;
      detail: unknown;

      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    document: documentStub,
  };

  if (desktop) {
    windowStub.__TAURI__ = {
      core: {
        invoke: async (command: string, args: unknown, options: unknown) => {
          invokes.push({ command, args, options });
          return answers[command];
        },
      },
      event: {
        listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
          listeners.set(name, callback);
          return () => {};
        },
      },
      // The real bundle's `window.getCurrentWindow().setTitle`; the bridge narrows the global to
      // this call, so a test can see the facade forward rather than lose the title sync.
      window: {
        getCurrentWindow: () => ({
          setTitle: (title: string) => {
            titles.push(title);
          },
        }),
      },
    };
  }

  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    console,
    Uint8Array,
    ArrayBuffer,
    Set,
  });
  vm.runInContext(source, context, { filename: "bridge.js" });
  // `boot()` is async: let its listener registration and cold-start drain settle.
  await new Promise((resolve) => setTimeout(resolve, 0));

  return {
    window: windowStub as Harness["window"],
    invokes,
    dispatched,
    titles,
    deliver: (payload) => listeners.get("opub://open-path")?.({ payload }),
  };
}

describe("bridge.js doesn't replay a stale path on a fresh open (#146)", () => {
  it("keeps currentPath unchanged when open() picks a document", async () => {
    const harness = await loadBridge({ pick_document: "/docs/second.opub" });

    // A previous open primed the replay slot.
    harness.deliver("/docs/first.opub");
    expect(harness.window.opubDesktop.currentPath).toBe("/docs/first.opub");

    const chosen = await harness.window.opubDesktop.open();
    expect(chosen).toBe("/docs/second.opub");
    // The app's own open handler reads the file; `open()` only returns the path. If it also
    // announced it, every remount would re-open whatever the user picked last.
    expect(harness.window.opubDesktop.currentPath).toBe("/docs/first.opub");
    expect(harness.dispatched).toEqual(["/docs/first.opub"]);
  });

  it("still forwards shell-initiated opens", async () => {
    const harness = await loadBridge();
    harness.deliver("/docs/flyer.opub");
    expect(harness.window.opubDesktop.currentPath).toBe("/docs/flyer.opub");
    expect(harness.dispatched).toEqual(["/docs/flyer.opub"]);
  });
});

describe("bridge.js listener failures are isolated (#146)", () => {
  it("delivers to the remaining listeners when one throws", async () => {
    const harness = await loadBridge();
    const seen: string[] = [];
    harness.window.opubDesktop.onOpen(() => {
      throw new Error("listener exploded");
    });
    harness.window.opubDesktop.onOpen((picked) => seen.push(picked));

    expect(() => harness.deliver("/docs/flyer.opub")).not.toThrow();
    expect(seen).toEqual(["/docs/flyer.opub"]);
    expect(harness.dispatched).toEqual(["/docs/flyer.opub"]);
  });
});

describe("bridge.js asks the shell for the right save dialog (#215)", () => {
  /** The single invocation of `command`, failing the test when it never happened. */
  function callFor(harness: Harness, command: string): Recorded {
    const call = harness.invokes.find((entry) => entry.command === command);
    expect(call, `${command} was never invoked`).toBeDefined();
    return call!;
  }

  it("forwards saveImageAs to pick_image_save_path with the format it was given", async () => {
    const harness = await loadBridge({ pick_image_save_path: "/docs/cover.png" });

    await expect(harness.window.opubDesktop.saveImageAs("cover.png", "png")).resolves.toBe(
      "/docs/cover.png",
    );

    // The format is what decides the dialog's filter and the extensions it may grant, so it has
    // to cross the boundary verbatim; Rust is what refuses anything but png/jpg/jpeg.
    expect(callFor(harness, "pick_image_save_path").args).toEqual({
      suggestedName: "cover.png",
      format: "png",
    });
  });

  it("defaults to a PNG name and format when the caller passes nothing", async () => {
    const harness = await loadBridge({ pick_image_save_path: null });

    await expect(harness.window.opubDesktop.saveImageAs()).resolves.toBeNull();

    expect(callFor(harness, "pick_image_save_path").args).toEqual({
      suggestedName: "image.png",
      format: "png",
    });
  });

  it("sends JPEG through the same command, leaving the spelling to Rust", async () => {
    const harness = await loadBridge({ pick_image_save_path: "/docs/cover.jpeg" });

    await harness.window.opubDesktop.saveImageAs("cover.jpeg", "jpeg");

    expect(callFor(harness, "pick_image_save_path").args).toEqual({
      suggestedName: "cover.jpeg",
      format: "jpeg",
    });
  });

  it("forwards saveZipAs to pick_zip_save_path (#463)", async () => {
    const harness = await loadBridge({ pick_zip_save_path: "/docs/merge.zip" });

    await expect(harness.window.opubDesktop.saveZipAs("merge.zip")).resolves.toBe(
      "/docs/merge.zip",
    );

    // The archive is serialized in the web layer; only the destination crosses the boundary.
    expect(callFor(harness, "pick_zip_save_path").args).toEqual({ suggestedName: "merge.zip" });
  });

  it("defaults to a ZIP name when the caller passes nothing", async () => {
    const harness = await loadBridge({ pick_zip_save_path: null });

    await expect(harness.window.opubDesktop.saveZipAs()).resolves.toBeNull();

    expect(callFor(harness, "pick_zip_save_path").args).toEqual({ suggestedName: "export.zip" });
  });

  it("keeps the document, PDF and image dialogs on their own commands", async () => {
    const harness = await loadBridge();
    await harness.window.opubDesktop.saveAs("flyer.opub");
    await harness.window.opubDesktop.savePdfAs("flyer.pdf");
    await harness.window.opubDesktop.saveImageAs("flyer.png", "png");

    // One dialog per question: a document save must never be pointable at a PDF or image path,
    // which is why these are three commands rather than one with a format argument.
    expect(callFor(harness, "pick_save_path").args).toEqual({ suggestedName: "flyer.opub" });
    expect(callFor(harness, "pick_pdf_save_path").args).toEqual({ suggestedName: "flyer.pdf" });
    expect(callFor(harness, "pick_image_save_path").args).toEqual({
      suggestedName: "flyer.png",
      format: "png",
    });
  });
});

describe("bridge.js asks the shell for the template dialogs (#463)", () => {
  /** The single invocation of `command`, failing the test when it never happened. */
  function callFor(harness: Harness, command: string): Recorded {
    const call = harness.invokes.find((entry) => entry.command === command);
    expect(call, `${command} was never invoked`).toBeDefined();
    return call!;
  }

  it("forwards saveTemplateAs to pick_template_save_path", async () => {
    const harness = await loadBridge({ pick_template_save_path: "/docs/letterhead.opub-template" });

    await expect(
      harness.window.opubDesktop.saveTemplateAs("letterhead.opub-template"),
    ).resolves.toBe("/docs/letterhead.opub-template");

    // The template is serialized in the web layer; only the destination crosses the boundary,
    // and it goes to the template command rather than the document one.
    expect(callFor(harness, "pick_template_save_path").args).toEqual({
      suggestedName: "letterhead.opub-template",
    });
    expect(harness.invokes.map((entry) => entry.command)).not.toContain("pick_save_path");
  });

  it("defaults to a template name when the caller passes nothing", async () => {
    const harness = await loadBridge({ pick_template_save_path: null });

    await expect(harness.window.opubDesktop.saveTemplateAs()).resolves.toBeNull();

    expect(callFor(harness, "pick_template_save_path").args).toEqual({
      suggestedName: "template.opub-template",
    });
  });

  it("openTemplate picks a template and then reads it", async () => {
    const harness = await loadBridge({
      pick_template_open: "/docs/letterhead.opub-template",
      read_template: new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
    });

    await expect(harness.window.opubDesktop.openTemplate()).resolves.toEqual({
      path: "/docs/letterhead.opub-template",
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    });

    // Two commands, and the read names the path the dialog returned — not a path of the page's
    // own choosing: Rust re-authorizes it against the template grant.
    expect(callFor(harness, "pick_template_open").args).toBeUndefined();
    expect(callFor(harness, "read_template").args).toEqual({
      path: "/docs/letterhead.opub-template",
    });
    // The document reader is not involved: a template is not a document.
    expect(harness.invokes.map((entry) => entry.command)).not.toContain("read_document");
  });

  it("openTemplate answers null on cancel and never reads a path", async () => {
    const harness = await loadBridge({ pick_template_open: null });

    await expect(harness.window.opubDesktop.openTemplate()).resolves.toBeNull();

    expect(harness.invokes.map((entry) => entry.command)).not.toContain("read_template");
  });
});

describe("bridge.js moves document bytes as binary (#146)", () => {
  it("passes a Uint8Array and the path to write_document without a JSON array", async () => {
    const harness = await loadBridge({ write_document: null });
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

    await harness.window.opubDesktop.writeDocument("/docs/flyer.opub", bytes);

    const call = harness.invokes.find((entry) => entry.command === "write_document");
    expect(call, "write_document was never invoked").toBeDefined();
    expect(call!.args, "bytes must cross as a Uint8Array, not Array.from(bytes)").toBeInstanceOf(
      Uint8Array,
    );
    expect(Array.isArray(call!.args), "a JSON number array defeats the point").toBe(false);
    // The path cannot ride in a raw body, so it travels in a request header (percent-encoded).
    const headers = (call!.options as { headers?: Record<string, string> } | undefined)?.headers;
    expect(headers?.["x-opub-path"]).toBe(encodeURIComponent("/docs/flyer.opub"));
  });

  it("normalises a read answer to a Uint8Array", async () => {
    const harness = await loadBridge({
      read_document: new Uint8Array([1, 2, 3]).buffer,
    });
    const bytes = await harness.window.opubDesktop.readDocument("/docs/flyer.opub");
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect([...bytes]).toEqual([1, 2, 3]);
  });
});

describe("window.opubDesktop is not replaceable (#146)", () => {
  it("is frozen: non-writable and non-configurable", async () => {
    const harness = await loadBridge();
    const descriptor = Object.getOwnPropertyDescriptor(harness.window, "opubDesktop");
    expect(descriptor).toBeDefined();
    expect(descriptor!.writable, "a later script must not swap the bridge").toBe(false);
    expect(descriptor!.configurable, "nor redefine it").toBe(false);
  });
});

describe("bridge.js narrows the Tauri global to what the page needs (#230)", () => {
  /** The narrowed global, read the way a script loading after the bridge would see it. */
  interface NarrowedGlobal {
    core?: unknown;
    event?: unknown;
    window?: { getCurrentWindow?: () => { setTitle?: (title: string) => void } | null };
  }

  it("replaces window.__TAURI__ with a title-only facade", async () => {
    const harness = await loadBridge();
    const global = harness.window.__TAURI__ as NarrowedGlobal;

    expect(
      global,
      "the global must still exist: the web layer reads it for the window title",
    ).toBeDefined();
    expect(global.core, "core.invoke must not be reachable from the page global").toBeUndefined();
    expect(global.event, "the event API must not be reachable either").toBeUndefined();

    const target = global.window?.getCurrentWindow?.();
    expect(typeof target?.setTitle, "the window title call must survive the narrowing").toBe(
      "function",
    );
    target!.setTitle!("Flyer — Open Publisher");
    expect(harness.titles).toEqual(["Flyer — Open Publisher"]);
  });

  it("keeps the narrowed global non-writable and non-configurable", async () => {
    const harness = await loadBridge();
    const descriptor = Object.getOwnPropertyDescriptor(harness.window, "__TAURI__");
    expect(descriptor).toBeDefined();
    expect(descriptor!.writable, "a later script must not restore the full API").toBe(false);
    expect(descriptor!.configurable, "nor redefine the narrowed global").toBe(false);
  });

  it("still drives the shell itself: the bridge keeps its captured API", async () => {
    // Narrowing the global must not narrow the bridge: boot's listener registration, the
    // cold-start drain and the update check all go through the captured object.
    const harness = await loadBridge({ take_pending_document: "/docs/cli.opub" });
    expect(harness.invokes.map((entry) => entry.command)).toContain("take_pending_document");
    harness.deliver("/docs/second.opub");
    expect(harness.window.opubDesktop.currentPath).toBe("/docs/second.opub");
    expect(harness.dispatched).toEqual(["/docs/cli.opub", "/docs/second.opub"]);
  });
});
