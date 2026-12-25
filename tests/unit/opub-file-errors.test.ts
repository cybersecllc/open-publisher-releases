/**
 * Unit tests for the plain-language `.opub` error mapping and the download file name.
 *
 * The container layer (#48) rejects input with named `OpubError` codes; the dialog must never show
 * one raw. These tests pin every code to human copy, prove the technical message survives in the
 * details block, and prove the fallback covers errors that are not `OpubError`s. No DOM.
 */
import { OpubError, type OpubErrorCode } from "@opub/core";
import { describe, expect, it } from "vitest";

import { describeOpubError, opubErrorCopy } from "../../apps/web/src/io/errors.js";
import { opubFileName } from "../../apps/web/src/io/files.js";

/** Every code the container layer can throw — kept literally so a new code fails this test. */
const ALL_CODES: OpubErrorCode[] = [
  "missing-asset-bytes",
  "undeclared-asset-bytes",
  "unreadable-zip",
  "missing-manifest",
  "invalid-json",
  "malformed-manifest",
  "unsupported-format-version",
  "missing-document",
  "invalid-document",
  "invariant-violation",
  "missing-asset-entry",
  "unknown-asset-extension",
  "asset-sha256-mismatch",
  "unsafe-entry-path",
  "unsafe-template-asset",
];

describe("describeOpubError", () => {
  it("names the file and gives every code its own plain-language headline and sentence", () => {
    const titles = new Set<string>();
    for (const code of ALL_CODES) {
      const summary = describeOpubError(new OpubError(code, `technical ${code}`), {
        fileName: "newsletter.opub",
      });
      expect(summary.code).toBe(code);
      expect(summary.message).toContain("“newsletter.opub”");
      expect(summary.message).not.toContain("technical");
      expect(summary.message).not.toContain("schema");
      expect(summary.title.length).toBeGreaterThan(0);
      titles.add(summary.title);
    }
    // At least the 13 read-path codes are distinct headlines; the two save-path codes share one.
    expect(titles.size).toBeGreaterThanOrEqual(13);
  });

  it("puts the stable code and the raw technical message in the details block", () => {
    const summary = describeOpubError(
      new OpubError("unsupported-format-version", "manifest.json has formatVersion 2 — expected 1"),
      { fileName: "future.opub" },
    );
    expect(summary.details).toContain("File: future.opub");
    expect(summary.details).toContain("Code: unsupported-format-version");
    expect(summary.details).toContain("manifest.json has formatVersion 2 — expected 1");
  });

  it("does not repeat a file name when none was provided", () => {
    const summary = describeOpubError(new OpubError("unreadable-zip", "bad zip"));
    expect(summary.message).toContain("This file");
    expect(summary.details.startsWith("Code: unreadable-zip")).toBe(true);
  });

  it("frames unknown errors as a file problem without losing the message", () => {
    const open = describeOpubError(new RangeError("boom"), { fileName: "x.opub" });
    expect(open.code).toBeUndefined();
    expect(open.message).toContain("“x.opub”");
    expect(open.details).toContain("Code: unknown");
    expect(open.details).toContain("RangeError: boom");

    const save = describeOpubError("disk full", { fileName: "x.opub", operation: "save" });
    expect(save.title).toBe("This document couldn’t be saved");
    expect(save.details).toContain("Details: disk full");
  });

  it("returns copy for code lookup without throwing", () => {
    for (const code of ALL_CODES) {
      expect(opubErrorCopy(code).explain("f.opub")).toContain("f.opub");
    }
  });
});

describe("opubFileName", () => {
  it("appends .opub to the document title", () => {
    expect(opubFileName("Quarterly Report")).toBe("Quarterly Report.opub");
  });

  it("does not double the extension (case-insensitive)", () => {
    expect(opubFileName("report.opub")).toBe("report.opub");
    expect(opubFileName("report.OPUB")).toBe("report.OPUB");
  });

  it("replaces path separators and reserved characters so a title cannot escape Downloads", () => {
    expect(opubFileName("../../etc/passwd")).toBe("etc-passwd.opub");
    expect(opubFileName('a:b*c?"d"<e>|f')).toBe("a-b-c-d-e-f.opub");
    expect(opubFileName("C:\\Users\\me\\doc")).toBe("C-Users-me-doc.opub");
  });

  it("trims dots, spaces and control characters, and falls back to Untitled", () => {
    expect(opubFileName("  ...  ")).toBe("Untitled.opub");
    expect(opubFileName("")).toBe("Untitled.opub");
    expect(opubFileName("Tab\there")).toBe("Tab here.opub");
    expect(opubFileName("line\nbreak")).toBe("line break.opub");
  });

  it("caps the stem length", () => {
    const name = opubFileName("x".repeat(500));
    expect(name.length).toBeLessThanOrEqual(120 + ".opub".length);
    expect(name.endsWith(".opub")).toBe(true);
  });
});
