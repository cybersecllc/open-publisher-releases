/**
 * Window title contract (#185).
 *
 * The title is derived, not hand-built at each call site: one function decides the string, and the
 * sync helper applies it to the browser tab and — when the desktop shell exposes Tauri's window API
 * — the native window. No DOM here; the desktop path is exercised through a stub global.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  APP_TITLE,
  documentWindowTitle,
  syncWindowTitle,
} from "../apps/web/src/shell/windowTitle.js";

afterEach(() => {
  delete (globalThis as { __TAURI__?: unknown }).__TAURI__;
  delete (globalThis as { document?: unknown }).document;
});

describe("document window title", () => {
  it("names the document before the product", () => {
    expect(documentWindowTitle("Spring flyer")).toBe("Spring flyer — Open Publisher");
    expect(documentWindowTitle("  Spring flyer  ")).toBe("Spring flyer — Open Publisher");
  });

  it("falls back to the product name for a blank document title", () => {
    expect(documentWindowTitle("")).toBe(APP_TITLE);
    expect(documentWindowTitle("   ")).toBe(APP_TITLE);
  });

  it("marks unsaved changes inside the name, before the product suffix (#203)", () => {
    expect(documentWindowTitle("Spring flyer", { dirty: true })).toBe(
      "Spring flyer * — Open Publisher",
    );
    expect(documentWindowTitle("Spring flyer", { dirty: false })).toBe(
      "Spring flyer — Open Publisher",
    );
  });

  it("marks a blank document as unsaved without inventing a name (#203)", () => {
    expect(documentWindowTitle("", { dirty: true })).toBe(`${APP_TITLE} *`);
  });
});

describe("syncWindowTitle", () => {
  it("names the open document in the browser tab (#185)", () => {
    // Node has no `document`; the helper writes `document.title` only when it exists, so the
    // browser half is exercised with the one field it touches.
    const tab = { title: APP_TITLE };
    (globalThis as { document?: unknown }).document = tab;

    const applied = syncWindowTitle("Spring flyer");

    expect(applied).toBe("Spring flyer — Open Publisher");
    expect(tab.title).toBe("Spring flyer — Open Publisher");
  });

  it("mirrors the title to the desktop shell's native window", () => {
    const titles: string[] = [];
    (globalThis as { __TAURI__?: unknown }).__TAURI__ = {
      window: {
        getCurrentWindow: () => ({ setTitle: (title: string) => titles.push(title) }),
      },
    };

    const applied = syncWindowTitle("Spring flyer");

    expect(applied).toBe("Spring flyer — Open Publisher");
    expect(titles).toEqual(["Spring flyer — Open Publisher"]);
  });

  it("keeps working when the shell has no usable window API", () => {
    (globalThis as { __TAURI__?: unknown }).__TAURI__ = {
      window: { getCurrentWindow: () => ({}) },
    };

    expect(syncWindowTitle("Spring flyer")).toBe("Spring flyer — Open Publisher");
  });

  it("mirrors the unsaved marker to the browser tab and the shell (#203)", () => {
    const titles: string[] = [];
    (globalThis as { __TAURI__?: unknown }).__TAURI__ = {
      window: {
        getCurrentWindow: () => ({ setTitle: (title: string) => titles.push(title) }),
      },
    };

    const applied = syncWindowTitle("Spring flyer", { dirty: true });

    expect(applied).toBe("Spring flyer * — Open Publisher");
    expect(titles).toEqual(["Spring flyer * — Open Publisher"]);
  });
});
