/**
 * Cancellable all-records export (#240).
 *
 * A merge export renders one PDF per CSV record before it combines or zips them. Cancel must stop
 * that loop between records — not after the whole file has been built — and the dialog must keep
 * the button reachable while it runs and stay silent after it unmounts.
 *
 * The loop contract is proved against real PDFs: the signal is aborted from `onProgress` while
 * record 1 renders, and no later record may be reported. The dialog's cleanup is a source contract
 * because the component needs a DOM to click; the Playwright suite covers the click path.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { CsvTable } from "@opub/core";

import { runMergeExport } from "../apps/web/src/mailmerge/mergeExport.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";
import { readFontBinary } from "../packages/pdf/test/helpers.js";

const registry = await loadTestRegistry();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const table: CsvTable = {
  headers: ["FirstName"],
  rows: [
    { FirstName: "Ada" },
    { FirstName: "Grace" },
    { FirstName: "Katherine" },
    { FirstName: "Dorothy" },
  ],
};

function options(signal: AbortSignal, messages: string[]) {
  return {
    document: createStarterDocument({ pageCount: 1, title: "Cancel Test" }),
    table,
    registry,
    kind: "pdf" as const,
    loadFont: readFontBinary,
    signal,
    onProgress: (progress: { message: string }) => {
      messages.push(progress.message);
    },
  };
}

describe("runMergeExport cancellation", () => {
  it("stops before rendering the next record when the signal aborts mid-run", async () => {
    const controller = new AbortController();
    const messages: string[] = [];
    const exportOptions = options(controller.signal, messages);
    exportOptions.onProgress = (progress) => {
      messages.push(progress.message);
      if (progress.message.includes("Rendering record 1")) controller.abort();
    };

    await expect(runMergeExport(exportOptions)).rejects.toMatchObject({ name: "AbortError" });

    expect(messages.filter((message) => message.startsWith("Rendering record"))).toEqual([
      "Rendering record 1 of 4…",
    ]);
  });

  it("does no work when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const messages: string[] = [];

    await expect(runMergeExport(options(controller.signal, messages))).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(messages).toEqual([]);
  });
});

describe("ExportDialog cancel and unmount wiring", () => {
  function source(): string {
    return readFileSync(
      path.join(root, "apps", "web", "src", "components", "ExportDialog.tsx"),
      "utf8",
    );
  }

  /** The opening tag of the element carrying a `data-testid`, across the line breaks JSX uses. */
  function tagWithTestId(text: string, testId: string): string {
    const start = text.indexOf(`data-testid="${testId}"`);
    expect(start).toBeGreaterThanOrEqual(0);
    const open = text.lastIndexOf("<", start);
    const close = text.indexOf(">", start);
    return text.slice(open, close + 1);
  }

  it("keeps Cancel enabled during a run and labels it 'Cancel export'", () => {
    const text = source();
    const cancel = tagWithTestId(text, "export-cancel");

    expect(text).toContain("Cancel export");
    expect(cancel).not.toMatch(/\sdisabled=/);
  });

  it("aborts on unmount and passes the signal into every export run", () => {
    const text = source();

    expect(text).toMatch(/new AbortController\(\)/);
    expect(text).toMatch(/signal: controller\.signal/);
    expect(text).toMatch(/mountedRef\.current = false/);
    expect(text).toMatch(/controller\.abort\(\)/);
  });
});
