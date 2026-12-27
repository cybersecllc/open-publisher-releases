/**
 * Print status copy (#589).
 *
 * Printing through the platform dialog ends silently: on Windows WebView2 the preview spinner
 * covers the window and leaves nothing behind, so a user has no way to tell "that worked" from
 * "that did nothing" — and no hint that bleed, crop marks and booklets are not something this route
 * can produce. Every attempt now ends in one toast: `info` (announced through `role="status"`, so
 * politely) when the dialog closed, `error` (`role="alert"`) when the request could not run, and
 * both point at `Export…` for print-shop output.
 *
 * The copy and the tone are pure values, so they are asserted here rather than through a browser;
 * `printDocument` is checked for *emitting* them, including on the failure path it rethrows.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../../apps/web/src/io/desktop.js";
import { printDocument, PrintUnavailableError } from "../../apps/web/src/print/printDocument.js";
import {
  announcePrint,
  PRINT_EXPORT_HINT,
  printFailedAnnouncement,
  printFinishedAnnouncement,
} from "../../apps/web/src/print/printFeedback.js";

/** Collects what would have been toasted. */
function recorder() {
  const calls: Array<{ message: string; tone: string | undefined }> = [];
  const notify = (message: string, tone?: string): string => {
    calls.push({ message, tone });
    return `captured-${calls.length}`;
  };
  return { calls, notify };
}

function bridge(overrides: Partial<OpubDesktopBridge> = {}): OpubDesktopBridge {
  return {
    isDesktop: true,
    open: async () => null,
    saveAs: async () => null,
    readDocument: async () => new Uint8Array(),
    writeDocument: async () => {},
    ...overrides,
  };
}

beforeEach(() => {
  setDesktopBridgeForTests(null);
});

describe("print status copy", () => {
  it("points at Export for bleed and booklet work, in one shared hint", () => {
    expect(PRINT_EXPORT_HINT).toContain("Export…");
    expect(PRINT_EXPORT_HINT).toContain("bleed");
    expect(PRINT_EXPORT_HINT.toLowerCase()).toContain("booklet");
    for (const announcement of [
      printFinishedAnnouncement("native"),
      printFinishedAnnouncement("browser"),
      printFailedAnnouncement(new Error("boom")),
    ]) {
      expect(announcement.message).toContain(PRINT_EXPORT_HINT);
    }
  });

  it("reports a finished print politely — info, not an alert", () => {
    for (const route of ["native", "browser"] as const) {
      const finished = printFinishedAnnouncement(route);
      expect(finished.tone).toBe("info");
      expect(finished.message.toLowerCase()).toContain("print dialog closed");
      // A success message never claims a sheet was produced: the platform owns that.
      expect(finished.message).not.toMatch(/failed|error/i);
    }
    // The two routes read differently — one dialog belonged to the shell, one to the browser.
    expect(printFinishedAnnouncement("native").message).not.toBe(
      printFinishedAnnouncement("browser").message,
    );
  });

  it("names the reason a print could not start, and keeps the export hint", () => {
    const failed = printFailedAnnouncement(new Error("printer offline"));
    expect(failed.tone).toBe("error");
    expect(failed.message).toContain("printer offline");
    expect(failed.message).toContain(PRINT_EXPORT_HINT);

    // The shell-less case gets plain language rather than the internal error string.
    const unavailable = printFailedAnnouncement(new PrintUnavailableError());
    expect(unavailable.tone).toBe("error");
    expect(unavailable.message).toContain("no print surface");
    expect(unavailable.message).not.toContain("desktop bridge");
  });

  it("paints through the caller's notifier so a test never touches the toast store", () => {
    const { calls, notify } = recorder();
    announcePrint(printFinishedAnnouncement("native"), notify);
    expect(calls).toEqual([{ message: printFinishedAnnouncement("native").message, tone: "info" }]);
  });
});

describe("printDocument announces every outcome", () => {
  it("toasts once when the native shell prints", async () => {
    setDesktopBridgeForTests(bridge({ print: vi.fn(async () => {}) }));
    const { calls, notify } = recorder();

    await printDocument({ print: vi.fn() }, undefined, notify);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.tone).toBe("info");
    expect(calls[0]?.message).toContain(PRINT_EXPORT_HINT);
  });

  it("toasts once when the browser prints", async () => {
    const browser = { print: vi.fn() };
    const { calls, notify } = recorder();

    await printDocument(browser, null, notify);

    expect(browser.print).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tone).toBe("info");
  });

  it("toasts the failure and still rethrows, so a caller cannot mistake it for a print", async () => {
    setDesktopBridgeForTests(
      bridge({
        print: async () => {
          throw new Error("native print command refused");
        },
      }),
    );
    const { calls, notify } = recorder();

    await expect(printDocument(undefined, undefined, notify)).rejects.toThrow(
      "native print command refused",
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.tone).toBe("error");
    expect(calls[0]?.message).toContain("native print command refused");
    expect(calls[0]?.message).toContain(PRINT_EXPORT_HINT);
  });

  it("toasts when there is no print surface at all", async () => {
    const { calls, notify } = recorder();

    await expect(printDocument(undefined, null, notify)).rejects.toBeInstanceOf(
      PrintUnavailableError,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.tone).toBe("error");
    expect(calls[0]?.message).toContain("no print surface");
  });
});
