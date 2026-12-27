/**
 * QuickFormatBar, document mode (#589).
 *
 * With nothing selected the bar used to be a full-width strip holding one `Page size` chip, so the
 * three page-design actions a blank document actually needs — colour theme, page border, a template
 * to start from — were a menu hunt away. This pins the acceptance criteria that can be checked
 * without a browser:
 *
 *   - the four controls render, in that order, inside one `Page design` group;
 *   - each new button is a real button with an accessible name (its visible label), says it opens a
 *     dialog, and carries the focusable default the shell's `:focus-visible` ring styles;
 *   - the bar opens the *existing* dialogs — `PageSetupDialog`, `PageBorderDialog`,
 *     `TemplatePickerDialog`, `ColorThemeDialog` — and grows no dialog markup or form state of its
 *     own, which is what "never duplicate their state" means here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";

import { QuickFormatBar } from "../../apps/web/src/components/QuickFormatBar.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function source(relative: string): string {
  return readFileSync(path.join(root, "apps", "web", "src", relative), "utf8");
}

beforeEach(() => {
  // Nothing selected: the bar's own document mode.
  useDocumentStore.getState().setDocument(createBlankDocument());
  useDocumentStore.getState().setSelection([]);
});

describe("QuickFormatBar — document mode offers page design (#589)", () => {
  const markup = () => renderToStaticMarkup(createElement(QuickFormatBar));
  const ORDER = [
    "quick-format-page-size",
    "quick-format-color-theme",
    "quick-format-page-border",
    "quick-format-templates",
  ];

  it("renders Page size, Color theme…, Page border… and Templates… in one group", () => {
    const html = markup();
    expect(html).toContain('data-mode="document"');
    expect(html).toContain('aria-label="Page design"');

    for (const testId of ORDER) {
      expect(html, `${testId} is missing from the bar`).toContain(`data-testid="${testId}"`);
    }

    // One line, in that order: the chip first, then the three compact actions beside it.
    const positions = ORDER.map((testId) => html.indexOf(`data-testid="${testId}"`));
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it("labels every new button and announces that it opens a dialog", () => {
    const html = markup();
    const labels: Array<[string, string]> = [
      ["quick-format-color-theme", "Color theme…"],
      ["quick-format-page-border", "Page border…"],
      ["quick-format-templates", "Templates…"],
    ];

    for (const [testId, label] of labels) {
      const tag = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";
      expect(tag, `${testId} does not render a <button>`).not.toBe("");
      expect(tag, `${testId} is not a type=button`).toContain('type="button"');
      expect(tag, `${testId} does not say it opens a dialog`).toContain('aria-haspopup="dialog"');
      expect(tag, `${testId} has no expanded state`).toMatch(/aria-expanded="(true|false)"/);
      // Not disabled: every one of the four works on a blank document.
      expect(tag, `${testId} is disabled on an empty document`).not.toContain("disabled");
      // The accessible name is the visible label, announced politely with no extra ARIA.
      expect(html).toContain(`>${label}</button>`);
    }
  });

  it("opens the dialogs the menus already mount instead of a second implementation", () => {
    const bar = source("components/QuickFormatBar.tsx");
    for (const imported of [
      "./PageSetupDialog.js",
      "./PageBorderDialog.js",
      "./TemplatePicker.js",
      "./ColorThemeLauncher.js",
    ]) {
      expect(bar, `the bar no longer imports ${imported}`).toContain(imported);
    }
    for (const element of [
      "<PageSetupDialog",
      "<PageBorderDialog",
      "<TemplatePickerDialog",
      "<ColorThemeDialog",
    ]) {
      expect(bar, `the bar no longer mounts ${element}`).toContain(element);
    }
    // No dialog markup of its own: the bar would otherwise own a second form to keep in sync.
    expect(bar, 'the bar renders its own role="dialog"').not.toContain('role="dialog"');
    expect(bar, "the bar renders its own aria-modal").not.toContain('aria-modal="true"');
  });

  it("leaves the theme swap on the existing typed command path", () => {
    // Acceptance: the Color theme action goes through the same `SwapPalette` command the Styles
    // panel issues, not an ad-hoc mutation. The dialog that owns it is shared, so the check is
    // that the quick bar hands it the store's `executeCommand` and no document writer of its own.
    const bar = source("components/QuickFormatBar.tsx");
    expect(bar).toMatch(/executeCommand=\{executeCommand\}/);
    expect(bar).not.toMatch(/SwapPalette|setDocument\(/);
    const dialog = source("components/ColorThemeLauncher.tsx");
    expect(dialog, "the theme dialog no longer dispatches one palette command").toContain(
      "executeCommand(swap.command)",
    );
  });
});
