/**
 * Modal focus contract (#40, acceptance: "keyboard-only run"; audit item A10).
 *
 * `docs/ACCESSIBILITY.md` §3 recorded that every dialog in the shell declared
 * `role="dialog" aria-modal="true"` and implemented none of what that promises: no focus moved in,
 * `Tab` walked out into the toolbar behind the backdrop, and closing left focus on `document.body`.
 * A keyboard-only run of new document → add text frame → type → link → export passes through the
 * template picker and the export dialog, so those two promises are the ones the acceptance needs.
 *
 * The wrap arithmetic is pure and is tested directly. The wiring — that each modal renders the
 * shared hook and carries `aria-modal="true"` — is a source read, because Vitest runs in a Node
 * environment with no DOM; the Playwright journey (the development repository's keyboard-journey.spec) is what
 * proves the rendered behaviour, on CI.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { FOCUSABLE_SELECTOR, nextFocusIndex } from "../apps/web/src/a11y/dialogFocus.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps", "web", "src");

function read(relative: string): string {
  return readFileSync(path.join(webSrc, relative), "utf8");
}

describe("modal focus: tab wrapping", () => {
  it("advances and wraps forward", () => {
    expect(nextFocusIndex(3, 0, false)).toBe(1);
    expect(nextFocusIndex(3, 1, false)).toBe(2);
    expect(nextFocusIndex(3, 2, false)).toBe(0);
  });

  it("steps back and wraps backward", () => {
    expect(nextFocusIndex(3, 2, true)).toBe(1);
    expect(nextFocusIndex(3, 1, true)).toBe(0);
    expect(nextFocusIndex(3, 0, true)).toBe(2);
  });

  it("enters at the first element for Tab and the last for Shift+Tab when focus is outside", () => {
    expect(nextFocusIndex(4, null, false)).toBe(0);
    expect(nextFocusIndex(4, null, true)).toBe(3);
  });

  it("recovers from an out-of-range index instead of trapping the user", () => {
    expect(nextFocusIndex(2, 9, false)).toBe(0);
    expect(nextFocusIndex(2, -3, true)).toBe(1);
  });

  it("returns null for an empty dialog, so the caller leaves Tab alone", () => {
    expect(nextFocusIndex(0, null, false)).toBeNull();
    expect(nextFocusIndex(0, 0, true)).toBeNull();
  });
});

describe("modal focus: what the selector considers tabbable", () => {
  it("lists the interactive elements and excludes disabled ones", () => {
    expect(FOCUSABLE_SELECTOR).toMatch(/button:not\(\[disabled\]\)/);
    expect(FOCUSABLE_SELECTOR).toMatch(/select:not\(\[disabled\]\)/);
    expect(FOCUSABLE_SELECTOR).toMatch(/textarea:not\(\[disabled\]\)/);
    expect(FOCUSABLE_SELECTOR).toMatch(/a\[href\]/);
  });

  it("never includes programmatic-only tab stops", () => {
    // `<main id="opub-main" tabIndex={-1}>` is focused by the skip link, not by Tab.
    expect(FOCUSABLE_SELECTOR).toContain("[tabindex]:not([tabindex='-1'])");
  });
});

describe("modal focus: every shell modal uses the shared contract", () => {
  it.each([
    ["components/ExportDialog.tsx", "export-dialog"],
    ["components/TemplatePicker.tsx", "template-picker"],
    ["components/TemplatePicker.tsx", "save-template-dialog"],
  ])("%s wires useModalFocus for %s", (file, testId) => {
    const source = read(file);
    expect(source).toMatch(/useModalFocus\(open, dialogRef\)/);
    expect(source).toMatch(new RegExp(`data-testid="${testId}"`));
    expect(source).toMatch(/aria-modal="true"/);
    expect(source).toMatch(/ref=\{dialogRef\}/);
  });

  it("moves focus to the selected template card instead of the header's Close button", () => {
    const source = read("components/TemplatePicker.tsx");
    expect(source).toMatch(/data-autofocus=\{autofocus === true \? true : undefined\}/);
    expect(source).toMatch(/autofocus=\{row\.key === selected\?\.row\.key\}/);
  });

  it("puts initial focus on the export dialog's first meaningful control, not the backdrop", () => {
    const source = read("components/ExportDialog.tsx");
    // The preset selector is the first control in the form; marking it `data-autofocus` means the
    // hook focuses it rather than whatever happens to be first in the DOM.
    expect(source).toMatch(/data-testid="export-preset"\s+data-autofocus/);
  });
});

describe("modal focus: the alert dialogs", () => {
  it("wires the trap and restore into every alertdialog", () => {
    const source = read("components/ErrorDialog.tsx");
    expect(source).toMatch(/useModalFocus\(true, containerRef\)/);
    expect(source).toMatch(/role="alertdialog"/);
    expect(source).toMatch(/aria-modal="true"/);
    expect(source).toMatch(/ref=\{containerRef\}/);
  });

  it("marks the action each alert dialog wants focused on mount", () => {
    const source = read("components/ErrorDialog.tsx");
    for (const testId of ["error-dialog-close", "restore-accept", "unsaved-save"]) {
      const marker = source.indexOf(`data-testid="${testId}"`);
      expect(marker, `ErrorDialog.tsx renders no ${testId}`).toBeGreaterThan(-1);
      const start = source.lastIndexOf("<button", marker);
      const end = source.indexOf("</button>", marker);
      expect(source.slice(start, end)).toMatch(/data-autofocus/);
    }
    // The old mount effect focused the first <button> regardless of intent; nothing should still
    // rely on that ordering.
    expect(source).not.toMatch(/initialFocusTestId/);
    expect(source).not.toMatch(/querySelector<HTMLButtonElement>/);
  });

  it("restores focus to the element that opened the dialog once it unmounts", () => {
    const source = readFileSync(path.join(webSrc, "a11y", "dialogFocus.ts"), "utf8");
    // The trigger is captured before focus moves into the dialog, because it still holds focus then.
    const capture = source.indexOf("const returnTo");
    expect(capture).toBeGreaterThan(-1);
    expect(source).toMatch(
      /const returnTo = document\.activeElement instanceof HTMLElement \? document\.activeElement : null;/,
    );
    expect(capture).toBeLessThan(source.indexOf("first?.focus()"));
    // The restore is deferred one task: the dialog is already out of the document in cleanup.
    const cleanup = source.slice(source.indexOf("return () => {"));
    expect(cleanup).toMatch(/setTimeout\(\(\) => \{/);
    expect(cleanup).toMatch(/returnTo\.isConnected\) returnTo\.focus\(\)/);
  });

  it("records A10 as fixed and no longer open in the audit", () => {
    const audit = readFileSync(path.join(root, "docs", "ACCESSIBILITY.md"), "utf8");
    const open = audit.slice(audit.indexOf("## Open items"));
    expect(open).not.toMatch(/^\| A10 \|/m);

    const fixed = audit.slice(audit.indexOf("## Fixes landed"));
    expect(fixed).toMatch(/^\| A10 \|/m);
  });
});
