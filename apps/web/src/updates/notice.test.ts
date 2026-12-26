import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  availabilityMessage,
  INSTALL_BLOCKED_DIRTY,
  INSTALL_BLOCKED_INSTALLING,
  INSTALL_BLOCKED_UNSUPPORTED,
  installGuard,
  logUpdateErrorOnce,
  noticeFor,
  parseUpdate,
  releaseNotesUrl,
  resetUpdateErrorLogForTests,
} from "./notice";
import { desktopUpdates } from "./bridge";

/**
 * The notice decision (issue #505) — pure, so the four outcomes the UI promises are asserted
 * here instead of through a browser:
 *
 *   - no update → nothing
 *   - update    → the version (and notes when the manifest has them)
 *   - error     → nothing, and at most one log line per session
 *   - disabled  → nothing, even if a result somehow arrives
 */

const ANSWER = {
  version: "0.4.0",
  current_version: "0.3.0",
  notes: "Windows installer (.msi).",
};

describe("noticeFor", () => {
  it("stays silent when the check found nothing", () => {
    expect(noticeFor(true, { status: "ok", update: null })).toEqual({
      kind: "silent",
      reason: "no-update",
    });
  });

  it("reports the version and notes when a newer release exists", () => {
    expect(noticeFor(true, { status: "ok", update: ANSWER })).toEqual({
      kind: "available",
      version: "0.4.0",
      notes: "Windows installer (.msi).",
    });
  });

  it("stays silent on a failed check — never an error UI", () => {
    expect(noticeFor(true, { status: "error", error: new Error("offline") })).toEqual({
      kind: "silent",
      reason: "error",
    });
  });

  it("stays silent for a disabled feature even when an answer arrives", () => {
    expect(noticeFor(false, { status: "ok", update: ANSWER })).toEqual({
      kind: "silent",
      reason: "disabled",
    });
    expect(noticeFor(false, { status: "error", error: new Error("offline") })).toEqual({
      kind: "silent",
      reason: "disabled",
    });
  });

  it("treats a malformed answer as no update rather than rendering a blank version", () => {
    for (const update of [undefined, {}, { version: "" }, { version: 7 }, "0.4.0"]) {
      expect(noticeFor(true, { status: "ok", update })).toEqual({
        kind: "silent",
        reason: "no-update",
      });
    }
  });
});

describe("parseUpdate", () => {
  it("keeps a real version and drops blank notes", () => {
    expect(parseUpdate({ version: " 0.4.0 ", notes: "   " })).toEqual({
      version: "0.4.0",
      current_version: undefined,
      notes: undefined,
    });
  });

  it("trims notes that have content", () => {
    expect(parseUpdate({ version: "0.4.0", notes: " Changes \n" })?.notes).toBe("Changes");
  });
});

describe("notice copy and link", () => {
  it("names the product and the version", () => {
    expect(availabilityMessage("0.4.0")).toBe("Open Publisher 0.4.0 is available");
  });

  it("points at the public release page for the version", () => {
    expect(releaseNotesUrl("0.4.0")).toBe(
      "https://github.com/cybersecllc/open-publisher-releases/releases/tag/v0.4.0",
    );
    // The version comes from a remote manifest, so it must not be able to add path segments.
    expect(releaseNotesUrl("../../evil")).toContain("%2F");
  });
});

describe("logUpdateErrorOnce", () => {
  beforeEach(() => resetUpdateErrorLogForTests());

  it("logs the first failure and swallows the rest", () => {
    const warn = vi.fn();
    logUpdateErrorOnce(new Error("offline"), warn);
    logUpdateErrorOnce(new Error("offline"), warn);
    logUpdateErrorOnce(new Error("offline"), warn);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("installGuard", () => {
  const ALL_CLEAR = { dirty: false, installing: false, supported: true };

  it("allows the install when the document is saved and the shell can install", () => {
    expect(installGuard(ALL_CLEAR)).toEqual({ enabled: true, reason: null });
  });

  it("refuses while the document is unsaved, and says why", () => {
    // Installing on Windows exits the process: an unsaved edit must never be spent on it.
    expect(installGuard({ ...ALL_CLEAR, dirty: true })).toEqual({
      enabled: false,
      reason: INSTALL_BLOCKED_DIRTY,
    });
  });

  it("refuses while an install is already running — the button becomes a progress label", () => {
    expect(installGuard({ ...ALL_CLEAR, installing: true })).toEqual({
      enabled: false,
      reason: INSTALL_BLOCKED_INSTALLING,
    });
  });

  it("refuses in a shell that has no install command", () => {
    expect(installGuard({ ...ALL_CLEAR, supported: false })).toEqual({
      enabled: false,
      reason: INSTALL_BLOCKED_UNSUPPORTED,
    });
  });

  it("prefers the running install over every other reason", () => {
    expect(installGuard({ dirty: true, installing: true, supported: false })).toEqual({
      enabled: false,
      reason: INSTALL_BLOCKED_INSTALLING,
    });
  });

  it("prefers an unsupported shell over an unsaved document", () => {
    // A browser preview cannot install at all, so telling the user to save first would be a dead end.
    expect(installGuard({ dirty: true, installing: false, supported: false })).toEqual({
      enabled: false,
      reason: INSTALL_BLOCKED_UNSUPPORTED,
    });
  });
});

describe("desktopUpdates", () => {
  const withGlobal = (value: unknown) => {
    (globalThis as { opubDesktop?: unknown }).opubDesktop = value;
  };

  it("returns null outside the desktop shell", () => {
    withGlobal(undefined);
    expect(desktopUpdates()).toBeNull();
  });

  it("returns null for a half-injected bridge", () => {
    withGlobal({ updates: { isEnabled: () => true, check: async () => null } });
    expect(desktopUpdates()).toBeNull();
  });

  it("returns the update API when all three calls exist", () => {
    const updates = {
      isEnabled: () => true,
      setEnabled: () => false,
      check: async () => null,
    };
    withGlobal({ updates });
    expect(desktopUpdates()).toBe(updates);
  });
});
