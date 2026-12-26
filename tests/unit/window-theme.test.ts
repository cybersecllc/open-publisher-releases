/**
 * Native window theme sync (#465).
 *
 * The editor's theme is a *web* preference: `App.tsx` owns it and paints `data-theme`. The title
 * bar of the desktop window is painted by Windows from the window's own theme, so before this
 * module a dark editor sat under a bright white caption. `windowTheme.ts` is the only carrier of
 * that decision across the boundary, and two of its promises are silent when they break:
 *
 *   - the mapping must agree with `App.tsx`'s stored-theme read, so a corrupt value can never make
 *     the caption disagree with the chrome around it;
 *   - every call is total. A plain browser has no bridge, an older shell has no `setWindowTheme`,
 *     and a bridge that throws must all leave the editor working — a failed title-bar repaint is
 *     cosmetic and must never surface as a failed theme switch.
 *
 * The Rust half (`set_window_theme` → `WebviewWindow::set_theme`) and the visual result are not
 * provable here: this host has no GTK headers and the Windows lane owns that build.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { nativeWindowTheme, syncWindowTheme } from "../../apps/web/src/shell/windowTheme.js";

/** Installs a `window.opubDesktop` on the global object; `undefined` removes it. */
function withBridge(value: unknown): void {
  if (value === undefined) {
    delete (globalThis as { opubDesktop?: unknown }).opubDesktop;
    return;
  }
  (globalThis as { opubDesktop?: unknown }).opubDesktop = value;
}

afterEach(() => {
  withBridge(undefined);
  vi.restoreAllMocks();
});

describe("nativeWindowTheme", () => {
  it("passes the two editor themes through as the shell's spelling", () => {
    expect(nativeWindowTheme("light")).toBe("light");
    expect(nativeWindowTheme("dark")).toBe("dark");
  });

  it("treats anything that is not exactly `light` as dark, like App.tsx's stored read", () => {
    // A corrupt or missing preference must not leave the caption on the default light theme while
    // the editor renders dark: App.tsx falls back to dark, so this mapping must too.
    for (const value of ["Light", "", "system", "DARK", "true"]) {
      expect(nativeWindowTheme(value)).toBe("dark");
    }
  });
});

describe("syncWindowTheme with no bridge (a plain browser)", () => {
  it("returns the mapping and calls nothing", () => {
    expect(syncWindowTheme("light")).toBe("light");
    expect(syncWindowTheme("dark")).toBe("dark");
  });

  it("ignores a global that is not a bridge, or has no theme call", () => {
    for (const bridge of [null, "opub", 42, {}, { setWindowTheme: "nope" }]) {
      withBridge(bridge);
      expect(syncWindowTheme("light")).toBe("light");
    }
  });
});

describe("syncWindowTheme with a bridge present", () => {
  it("asks the shell for the mapped theme and returns what it asked for", () => {
    const setWindowTheme = vi.fn().mockResolvedValue(undefined);
    withBridge({ setWindowTheme });

    expect(syncWindowTheme("dark")).toBe("dark");
    expect(syncWindowTheme("light")).toBe("light");
    expect(setWindowTheme.mock.calls).toEqual([["dark"], ["light"]]);
  });

  it("normalises before it calls: an unknown theme reaches the shell as `dark`", () => {
    const setWindowTheme = vi.fn().mockResolvedValue(undefined);
    withBridge({ setWindowTheme });

    expect(syncWindowTheme("midnight")).toBe("dark");
    expect(setWindowTheme).toHaveBeenCalledWith("dark");
  });

  it("swallows a synchronous throw: the caption is cosmetic, the document is not", () => {
    const setWindowTheme = vi.fn(() => {
      throw new Error("no IPC");
    });
    withBridge({ setWindowTheme });

    expect(() => syncWindowTheme("light")).not.toThrow();
    expect(syncWindowTheme("light")).toBe("light");
  });

  it("swallows an asynchronous rejection instead of leaking an unhandled one", async () => {
    const setWindowTheme = vi.fn().mockRejectedValue(new Error("shell refused"));
    withBridge({ setWindowTheme });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(syncWindowTheme("dark")).toBe("dark");
    // Let the promise settle: an unhandled rejection would fail this run rather than this line.
    await Promise.resolve();
    await Promise.resolve();
    expect(setWindowTheme).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("degrades to none when reading the global itself throws", () => {
    Object.defineProperty(globalThis, "opubDesktop", {
      configurable: true,
      get() {
        throw new Error("locked down");
      },
    });
    try {
      expect(syncWindowTheme("dark")).toBe("dark");
    } finally {
      delete (globalThis as { opubDesktop?: unknown }).opubDesktop;
    }
  });
});
