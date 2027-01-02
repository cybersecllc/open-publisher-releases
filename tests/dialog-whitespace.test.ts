import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Dialog text contract: every dialog root resets `whitespace-nowrap`.
 *
 * Dialogs are rendered inside the toolbar `<header>`, whose `w-full whitespace-nowrap` is
 * intentional for the toolbar row (`apps/web/src/components/Toolbar.tsx`). A dialog inherits
 * text properties from where it sits in the DOM, so without an explicit reset every description
 * inside a dialog is uncuttable and uncroppable: `white-space: nowrap` plus the default
 * `text-overflow: clip` cuts the sentence mid-word at the panel edge, with no ellipsis to say so.
 *
 * That is not theoretical. Measured in a real browser at 1366x768 on `main` (2026-12-27), the
 * Export dialog rendered "One page per sheet, trim size only — prints on a home printe" and
 * "Photos placed smaller than the preset allows are re-encoded " (scrollWidth 793 vs clientWidth
 * 366), and the Spell-check panel lost "Every word in this document is in " and its
 * "Offline check · SCOWL/ESDB size 60" line. #607 fixed the same inheritance bug in the template
 * picker one card at a time; this test is the class-level guard that keeps the next dialog from
 * reintroducing it.
 *
 * jsdom cannot answer this: computed style needs a layout engine, and a component test that
 * asserts a class string only proves the class was typed. So the guard is structural — the same
 * shape as the development repository's ci-contract test — and it fails naming `file:line`, which is where the
 * author has to add the class.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const componentsDir = path.join(root, "apps", "web", "src", "components");

const DIALOG_ROLE = /role="(?:dialog|alertdialog)"/;
const RESET = /\bwhitespace-normal\b/;

/**
 * Blank out comments while keeping every newline, so a doc comment that *describes* a dialog
 * (`role="dialog"` in prose, which ErrorDialog and ShortcutsDialog both carry) is not mistaken for
 * an element, and the reported line numbers still match the file.
 */
export function stripComments(source: string): string {
  const noBlocks = source.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "));
  return noBlocks
    .split("\n")
    .map((line) => (/^\s*(\/\/|\*)/.test(line) ? line.replace(/[^\n]/g, " ") : line))
    .join("\n");
}

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsxFiles(full));
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

interface Violation {
  where: string;
  reason: string;
}

/**
 * Walk forward from the element declaring `role="dialog"` to the first `className` in that same
 * JSX opening tag and report whether it carries the reset. The search stops at the tag's `>`, so a
 * className belonging to a child element cannot satisfy the check by accident.
 */
export function dialogResetViolations(file: string, source: string): Violation[] {
  const violations: Violation[] = [];
  const lines = stripComments(source).split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (!DIALOG_ROLE.test(lines[i] ?? "")) continue;
    const where = `${file}:${i + 1}`;

    // The opening tag may start on this line or above it (attributes are written one per line).
    let start = i;
    while (start > 0 && !/^\s*<[A-Za-z]/.test(lines[start] ?? "")) start -= 1;

    let className: string | null = null;
    for (let j = start; j < lines.length; j += 1) {
      const line = lines[j] ?? "";
      const match = /className=(?:"([^"]*)"|\{`([^`]*)`\})/.exec(line);
      if (match) {
        className = match[1] ?? match[2] ?? "";
        break;
      }
      // Stop at the end of the opening tag: anything past it belongs to a child or a sibling.
      if (j > start && /^\s*>/.test(line)) break;
      if (j > start && /\/>\s*$/.test(line)) break;
    }

    if (className === null) {
      violations.push({ where, reason: "dialog root has no className to carry the reset" });
    } else if (!RESET.test(className)) {
      violations.push({
        where,
        reason:
          "dialog root is missing `whitespace-normal`; it inherits the toolbar's `whitespace-nowrap` and clips its text mid-word",
      });
    }
  }
  return violations;
}

describe("dialog text wrapping", () => {
  it("every dialog root resets the toolbar's whitespace-nowrap", () => {
    const violations = tsxFiles(componentsDir).flatMap((abs) =>
      dialogResetViolations(path.relative(root, abs), readFileSync(abs, "utf8")),
    );
    expect(violations, violations.map((v) => `${v.where}: ${v.reason}`).join("\n")).toEqual([]);
  });

  it("the guard catches a dialog that drops the reset", () => {
    // Negative control: a lane that has only ever passed is an archive, not a gate.
    const stripped = [
      "    <div",
      '      data-testid="probe-dialog"',
      '      role="dialog"',
      '      className="w-full max-w-md rounded-lg p-5 text-sm text-neutral-200"',
      "    >",
    ].join("\n");
    const restored = stripped.replace("p-5 text-sm", "p-5 text-sm whitespace-normal");
    expect(dialogResetViolations("probe.tsx", stripped)).toHaveLength(1);
    expect(dialogResetViolations("probe.tsx", restored)).toEqual([]);
  });

  it("the guard reads a template-literal className", () => {
    const tmpl = [
      "    <aside",
      '      role="dialog"',
      "      className={`fixed right-0 flex w-96 flex-col ${INSET}`}",
      "    >",
    ].join("\n");
    expect(dialogResetViolations("probe.tsx", tmpl)).toHaveLength(1);
    expect(
      dialogResetViolations("probe.tsx", tmpl.replace("flex w-96", "flex w-96 whitespace-normal")),
    ).toEqual([]);
  });
});
